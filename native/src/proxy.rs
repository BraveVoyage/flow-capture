//! Proxy engine.
//!
//! Plain HTTP requests are proxied with full hyper parsing (correct handling of
//! chunked transfer-encoding, content-length, binary bodies, keep-alive). HTTPS
//! `CONNECT` requests are intercepted (MITM): the client is terminated with a
//! per-host leaf certificate, the plaintext is captured, and the request is
//! re-issued to the upstream server over a verified TLS connection.

use std::convert::Infallible;
use std::io::{Cursor, Read};
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock};
use std::task::{Context, Poll};
use std::time::Instant;

use hyper::body::HttpBody;
use hyper::header::{HeaderValue, CONTENT_LENGTH, HOST, TRANSFER_ENCODING};
use hyper::server::conn::Http;
use hyper::service::service_fn;
use hyper::{Body, HeaderMap, Request, Response, StatusCode, Uri};
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::fs::File;
use tokio::io::{
    copy_bidirectional, AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite,
    AsyncWriteExt, BufReader, ReadBuf,
};
use tokio::net::{lookup_host, TcpListener, TcpStream};
use tokio::sync::{oneshot, watch, OwnedSemaphorePermit, Semaphore};
use tokio::time::{timeout, timeout_at, Duration, Instant as TokioInstant};
use tokio_rustls::client::TlsStream;
use tokio_rustls::{TlsAcceptor, TlsConnector};

use crate::ca;
use crate::capture::{capture_packet, note_overloaded_connection};
use crate::events::{emit_ws_event, WsEvent};
use crate::media_capture::{self, CapturePolicy};
use crate::websocket::{frame_display, message_to_ws_frame, read_raw_frame, Inflater, OpCode};
use crate::{CapturedPacket, RequestTiming};
use std::collections::HashMap;

/// Scope selected from the accepted proxy connection's source address.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ClientScope {
    Local,
    Lan,
}

/// Runtime HTTPS MITM policy. Each scope has an independent generation so a
/// disable followed immediately by a re-enable still invalidates connections
/// established under the previous policy.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
struct HttpsInterceptPolicy {
    local_enabled: bool,
    lan_enabled: bool,
    local_generation: u64,
    lan_generation: u64,
}

impl HttpsInterceptPolicy {
    fn update(&mut self, local_enabled: bool, lan_enabled: bool) {
        if self.local_enabled != local_enabled {
            self.local_enabled = local_enabled;
            self.local_generation = self.local_generation.wrapping_add(1);
        }
        if self.lan_enabled != lan_enabled {
            self.lan_enabled = lan_enabled;
            self.lan_generation = self.lan_generation.wrapping_add(1);
        }
    }

    fn session_for(self, scope: ClientScope) -> Option<MitmSession> {
        let (enabled, generation) = match scope {
            ClientScope::Local => (self.local_enabled, self.local_generation),
            ClientScope::Lan => (self.lan_enabled, self.lan_generation),
        };
        enabled.then_some(MitmSession { scope, generation })
    }

    fn matches(self, session: MitmSession) -> bool {
        match session.scope {
            ClientScope::Local => self.local_enabled && self.local_generation == session.generation,
            ClientScope::Lan => self.lan_enabled && self.lan_generation == session.generation,
        }
    }
}

fn https_intercept_policy() -> &'static watch::Sender<HttpsInterceptPolicy> {
    static POLICY: OnceLock<watch::Sender<HttpsInterceptPolicy>> = OnceLock::new();
    POLICY.get_or_init(|| {
        let (sender, _receiver) = watch::channel(HttpsInterceptPolicy::default());
        sender
    })
}

fn https_intercept_policy_gate() -> &'static Mutex<()> {
    static GATE: OnceLock<Mutex<()>> = OnceLock::new();
    GATE.get_or_init(|| Mutex::new(()))
}

/// A connection-scoped capability proving that a CONNECT entered MITM under a
/// particular Local/LAN policy generation.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct MitmSession {
    scope: ClientScope,
    generation: u64,
}

impl MitmSession {
    pub(crate) fn is_valid(self) -> bool {
        https_intercept_policy().borrow().matches(self)
    }

    async fn invalidated(self) {
        let mut receiver = https_intercept_policy().subscribe();
        wait_for_mitm_invalidation(self, &mut receiver).await;
    }
}

async fn wait_for_mitm_invalidation(
    session: MitmSession,
    receiver: &mut watch::Receiver<HttpsInterceptPolicy>,
) {
    loop {
        if !receiver.borrow().matches(session) {
            return;
        }
        if receiver.changed().await.is_err() {
            return;
        }
    }
}

async fn wait_for_optional_mitm_invalidation(session: Option<MitmSession>) {
    match session {
        Some(session) => session.invalidated().await,
        None => std::future::pending::<()>().await,
    }
}

fn client_scope(client_ip: &str) -> Option<ClientScope> {
    match client_ip.parse::<IpAddr>() {
        // Canonicalize first so an IPv4-mapped IPv6 loopback (`::ffff:127.0.0.1`,
        // seen once the proxy binds a dual-stack address such as `::`) is
        // classified Local instead of Lan.
        Ok(ip) if ip.to_canonical().is_loopback() => Some(ClientScope::Local),
        Ok(_) => Some(ClientScope::Lan),
        Err(_) => None,
    }
}

fn https_intercept_session(client_ip: &str) -> Option<MitmSession> {
    client_scope(client_ip).and_then(|scope| https_intercept_policy().borrow().session_for(scope))
}

#[cfg(test)]
fn should_intercept_https_with_policy(
    client_ip: &str,
    local_enabled: bool,
    lan_enabled: bool,
) -> bool {
    match client_scope(client_ip) {
        Some(ClientScope::Local) => local_enabled,
        Some(ClientScope::Lan) => lan_enabled,
        None => false,
    }
}

/// When `false`, WebSocket upgrade requests are proxied as ordinary requests
/// instead of being intercepted/relayed frame-by-frame. Lets the JS feature flag
/// fully disable WebSocket interception (not just hide it from the UI).
static WEBSOCKET_INTERCEPT: AtomicBool = AtomicBool::new(true);

/// Set the scoped HTTPS interception policy at runtime. Thread-safe. Updating a
/// generation invalidates already-established MITM sessions for that scope.
pub fn set_https_intercept(local_enabled: bool, lan_enabled: bool) {
    let _gate = https_intercept_policy_gate()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    https_intercept_policy().send_modify(|policy| policy.update(local_enabled, lan_enabled));
}

fn capture_packet_for_session(packet: CapturedPacket, mitm_session: Option<MitmSession>) {
    let _gate = https_intercept_policy_gate()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if mitm_session.is_none_or(MitmSession::is_valid) {
        capture_packet(packet);
    }
}

/// Toggle WebSocket interception at runtime. Thread-safe.
pub fn set_websocket_intercept(enabled: bool) {
    WEBSOCKET_INTERCEPT.store(enabled, Ordering::Relaxed);
}

/// Maximum raw body bytes retained for text or media preview in a captured packet.
const MAX_CAPTURE_BODY: usize = 5 * 1024 * 1024; // 5 MB
/// Maximum size of a reassembled (pre-inflation) permessage-deflate message we
/// will buffer for display. Individual frames are already bounded, but a peer
/// can stream unboundedly-many non-final continuation frames; this caps the
/// accumulator so a malicious/buggy peer cannot OOM the proxy. The wire bytes
/// are always relayed verbatim regardless of this limit.
const MAX_WS_MESSAGE_BYTES: usize = 16 * 1024 * 1024; // 16 MB

const MAX_ACTIVE_CONNECTIONS: usize = 1_024;
const MAX_CONCURRENT_REQUESTS: usize = 256;
const INITIAL_READ_TIMEOUT: Duration = Duration::from_secs(10);
/// CONNECT clients normally send the tunneled protocol immediately after the
/// 200 response. Wait briefly for enough bytes to distinguish a plaintext HTTP
/// GET (used by some WebSocket clients, including CFNetwork) from TLS or an
/// arbitrary TCP tunnel. On timeout we preserve generic CONNECT semantics and
/// fall back to the existing tunnel/TLS path.
const CONNECT_PROTOCOL_SNIFF_TIMEOUT: Duration = Duration::from_secs(1);
const DNS_TIMEOUT: Duration = Duration::from_secs(10);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
const TTFB_TIMEOUT: Duration = Duration::from_secs(30);
const BODY_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
const HTTP_TOTAL_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const MAX_HTTP_HEAD_BYTES: usize = 64 * 1024;
const MAX_WS_HEADER_LINE_BYTES: usize = 8 * 1024;
const MAX_WS_HEADER_BYTES: usize = 64 * 1024;

fn request_semaphore() -> &'static Arc<Semaphore> {
    static SEMAPHORE: OnceLock<Arc<Semaphore>> = OnceLock::new();
    SEMAPHORE.get_or_init(|| Arc::new(Semaphore::new(MAX_CONCURRENT_REQUESTS)))
}

/// RFC 6455 §1.3 WebSocket handshake GUID. Appended to the client's
/// `Sec-WebSocket-Key` before SHA-1 + base64 to derive `Sec-WebSocket-Accept`.
/// This exact value is fixed by the spec — a single byte off makes the computed
/// accept disagree with every compliant peer, so it is defined once here and
/// shared by both the client-facing 101 and the upstream-accept validation.
const WS_GUID: &[u8] = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

#[derive(Clone, Copy)]
enum Scheme {
    Http,
    Https,
}

impl Scheme {
    fn as_str(self) -> &'static str {
        match self {
            Scheme::Http => "http",
            Scheme::Https => "https",
        }
    }
    fn default_port(self) -> u16 {
        match self {
            Scheme::Http => 80,
            Scheme::Https => 443,
        }
    }
}

/// Accept connections until a shutdown signal is received.
pub async fn run_accept_loop(listener: TcpListener, mut shutdown: watch::Receiver<bool>) {
    let connection_semaphore = Arc::new(Semaphore::new(MAX_ACTIVE_CONNECTIONS));
    loop {
        tokio::select! {
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    break;
                }
            }
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, addr)) => {
                        // Source IP identifies the originating device (one LAN IP
                        // per device on a typical network). Threaded through to the
                        // captured packet so the UI can group traffic by device.
                        let client_ip = addr.ip().to_string();
                        // Hand each connection a clone of the shutdown receiver so
                        // `stop_proxy` tears down in-flight tunnels instead of
                        // leaking the task + its client/upstream sockets.
                        match connection_semaphore.clone().try_acquire_owned() {
                            Ok(permit) => {
                                let child_shutdown = shutdown.clone();
                                tokio::spawn(async move {
                                    let _permit = permit;
                                    handle_connection(stream, client_ip, child_shutdown).await;
                                });
                            }
                            Err(_) => {
                                note_overloaded_connection();
                                drop(stream);
                            }
                        }
                    }
                    Err(e) => {
                        eprintln!("accept error: {e}");
                        // Transient errors (EMFILE, ENOBUFS, ECONNABORTED)
                        // must not kill the listener permanently — wait
                        // briefly and retry.
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            }
        }
    }
}

/// Decide whether the first peeked request-line bytes identify an HTTPS CONNECT
/// tunnel. `peek` is the scratch buffer passed to `TcpStream::peek`; `n` is how
/// many bytes it returned. With 3+ bytes the prefix match against "CONNECT" is
/// unambiguous ("COPY"/"CHECKOUT" diverge at the third byte), so WebDAV methods
/// are never misclassified as tunnels. With only 1-2 dribbled bytes a "COPY" is
/// still indistinguishable from a "CONNECT" in progress, so the prefix
/// optimistically counts as CONNECT — `handle_connect` reads the full
/// request line and rejects anything that is not a real tunnel.
fn is_connect_prefix(peek: &[u8], n: usize) -> bool {
    debug_assert!(n <= peek.len());
    b"CONNECT".starts_with(&peek[..n.min(7)])
}

async fn handle_connection(
    stream: TcpStream,
    client_ip: String,
    mut shutdown: watch::Receiver<bool>,
) {
    // Peek the first bytes to distinguish an HTTPS CONNECT tunnel from a plain
    // HTTP proxy request without consuming them. The first TCP segment may not
    // carry the whole method token, so decide on whatever prefix arrived.
    // `peek` resolves as soon as at least one byte is buffered, without consuming
    // it. With 3+ bytes the prefix match is unambiguous ("COPY"/"CHECKOUT"
    // diverge from "CONNECT" at the third byte); with only 1-2 dribbled bytes a
    // WebDAV method is still indistinguishable, so the prefix is treated as a
    // potential CONNECT and `handle_connect` (which reads the full,
    // still-unconsumed request line itself) rejects a non-CONNECT request.
    let mut peek = [0u8; 8];
    let decided_connect = match timeout(INITIAL_READ_TIMEOUT, stream.peek(&mut peek)).await {
        Ok(Ok(0)) => return, // EOF before any request
        Ok(Ok(n)) => is_connect_prefix(&peek, n),
        Ok(Err(_)) | Err(_) => return,
    };

    // Run the connection, but abandon it the moment a shutdown is signalled so a
    // long-lived (or idle) tunnel cannot outlive `stop_proxy`. Dropping the
    // dispatch future closes the client + upstream sockets.
    let dispatch_shutdown = shutdown.clone();
    let dispatch = async move {
        if decided_connect {
            if let Err(e) = handle_connect(stream, client_ip, dispatch_shutdown).await {
                eprintln!("CONNECT handling error: {e}");
            }
        } else {
            serve_plain(stream, client_ip, dispatch_shutdown).await;
        }
    };
    tokio::select! {
        _ = dispatch => {}
        _ = shutdown.changed() => {}
    }
}

async fn serve_plain(stream: TcpStream, client_ip: String, shutdown: watch::Receiver<bool>) {
    serve_http_connection(
        stream,
        Scheme::Http,
        None,
        client_ip,
        None,
        shutdown,
        "http",
    )
    .await;
}

async fn serve_http_connection<I>(
    stream: I,
    scheme: Scheme,
    authority: Option<Arc<(String, u16)>>,
    client_ip: String,
    mitm_session: Option<MitmSession>,
    shutdown: watch::Receiver<bool>,
    connection_label: &'static str,
) where
    I: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let service = service_fn(move |req| {
        let authority = authority.clone();
        let client_ip = client_ip.clone();
        let shutdown = shutdown.clone();
        async move {
            if is_websocket_upgrade(&req) {
                return handle_websocket_upgrade(
                    req,
                    scheme,
                    authority,
                    client_ip,
                    mitm_session,
                    shutdown,
                )
                .await;
            }
            proxy_request(req, scheme, authority, client_ip, mitm_session).await
        }
    });

    // `.with_upgrades()` is REQUIRED for `hyper::upgrade::on` (WebSocket) to work.
    let mut http = Http::new();
    http.http1_header_read_timeout(HEAD_READ_TIMEOUT)
        .max_buf_size(MAX_HTTP_HEAD_BYTES);
    if let Err(e) = http.serve_connection(stream, service).with_upgrades().await {
        // Connection-level errors are common (client closed early); log at debug.
        eprintln!("{connection_label} connection closed: {e}");
    }
}

enum PreparedConnect {
    Plaintext(TcpStream),
    Https(Box<tokio_rustls::server::TlsStream<TcpStream>>),
}

async fn handle_connect(
    mut stream: TcpStream,
    client_ip: String,
    shutdown: watch::Receiver<bool>,
) -> std::io::Result<()> {
    let head = read_request_head(&mut stream).await?;
    let target = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .unwrap_or("")
        .to_string();
    let (host, port) = split_host_port(&target, 443);
    let websocket_intercept = WEBSOCKET_INTERCEPT.load(Ordering::Relaxed);

    let Some(mitm_session) = https_intercept_session(&client_ip) else {
        // Bypass mode keeps an upstream connection ready before acknowledging the
        // tunnel, preserving the existing CONNECT failure semantics. Some clients
        // (notably CFNetwork) then send a plaintext WebSocket GET inside CONNECT,
        // including for ws:// URLs. Detect that shape before falling back to raw TCP.
        let mut upstream = connect_upstream(&host, port, &mut RequestTiming::default()).await?;
        stream
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await?;

        if websocket_intercept && tunnel_starts_with_http_get(&stream).await? {
            drop(upstream);
            let authority = Arc::new((host, port));
            serve_http_connection(
                stream,
                Scheme::Http,
                Some(authority),
                client_ip,
                None,
                shutdown,
                "CONNECT plaintext HTTP",
            )
            .await;
        } else {
            copy_bidirectional(&mut stream, &mut upstream).await?;
        }
        return Ok(());
    };

    // Policy invalidation races the entire TLS preparation path. If the switch is
    // turned off before MITM is established, dropping this future closes the
    // accepted socket without allowing the stale policy to take effect.
    let prepared = tokio::select! {
        result = prepare_mitm_connect(stream, &host) => result?,
        _ = mitm_session.invalidated() => return Ok(()),
    };
    let Some(prepared) = prepared else {
        return Ok(());
    };

    match prepared {
        PreparedConnect::Plaintext(mut stream) => {
            // Plaintext ws:// carried inside CONNECT is not HTTPS/WSS and remains
            // active when the scoped HTTPS interception policy changes.
            if websocket_intercept {
                serve_http_connection(
                    stream,
                    Scheme::Http,
                    Some(Arc::new((host, port))),
                    client_ip,
                    None,
                    shutdown,
                    "CONNECT plaintext HTTP",
                )
                .await;
            } else {
                let mut upstream =
                    connect_upstream(&host, port, &mut RequestTiming::default()).await?;
                copy_bidirectional(&mut stream, &mut upstream).await?;
            }
        }
        PreparedConnect::Https(tls_stream) => {
            // Keep-alive requests and WSS upgrades on an established MITM stream
            // stop immediately when this Local/LAN policy generation is invalidated.
            tokio::select! {
                _ = serve_http_connection(
                    tls_stream,
                    Scheme::Https,
                    Some(Arc::new((host, port))),
                    client_ip,
                    Some(mitm_session),
                    shutdown,
                    "https",
                ) => {}
                _ = mitm_session.invalidated() => {}
            }
        }
    }
    Ok(())
}

async fn prepare_mitm_connect(
    mut stream: TcpStream,
    host: &str,
) -> std::io::Result<Option<PreparedConnect>> {
    // Build the per-host leaf certificate BEFORE acknowledging the tunnel, so a
    // failure can still be reported to the (plain-HTTP) client as a 502 instead
    // of silently dropping the connection. Plaintext ws:// CONNECT traffic is
    // detected after the 200 and never uses this config.
    let server_config = match ca::server_config_for_host(host) {
        Ok(cfg) => cfg,
        Err(e) => {
            eprintln!("failed to build server config for {host}: {e}");
            let _ = stream
                .write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
                .await;
            return Ok(None);
        }
    };

    stream
        .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        .await?;

    if tunnel_starts_with_http_get(&stream).await? {
        return Ok(Some(PreparedConnect::Plaintext(stream)));
    }

    let acceptor = TlsAcceptor::from(server_config);
    let tls_stream = match timeout(HANDSHAKE_TIMEOUT, acceptor.accept(stream)).await {
        Ok(Ok(stream)) => stream,
        Ok(Err(e)) => {
            // The client already received "200 Connection Established" and is now
            // speaking TLS, so an HTTP error is no longer possible — close the
            // connection so the client fails fast.
            eprintln!("TLS accept failed for {host}: {e}");
            return Ok(None);
        }
        Err(_) => {
            eprintln!("TLS accept timed out for {host}");
            return Ok(None);
        }
    };

    Ok(Some(PreparedConnect::Https(Box::new(tls_stream))))
}

fn is_http_get_prefix(observed: &[u8]) -> bool {
    !observed.is_empty() && b"GET ".starts_with(observed)
}

/// Return true only when the first tunneled bytes form an HTTP GET request.
/// `peek` leaves the bytes available for hyper. Waiting for all four bytes avoids
/// misclassifying an arbitrary protocol whose first byte happens to be `G`.
async fn tunnel_starts_with_http_get(stream: &TcpStream) -> std::io::Result<bool> {
    let deadline = TokioInstant::now() + CONNECT_PROTOCOL_SNIFF_TIMEOUT;
    let mut prefix = [0u8; 4];

    loop {
        let n = match timeout_at(deadline, stream.peek(&mut prefix)).await {
            Ok(result) => result?,
            Err(_) => return Ok(false),
        };
        if n == 0 {
            return Ok(false);
        }

        let observed = &prefix[..n];
        if !is_http_get_prefix(observed) {
            return Ok(false);
        }
        if n == prefix.len() {
            return Ok(true);
        }

        if TokioInstant::now() >= deadline {
            return Ok(false);
        }
        // `peek` returns immediately while the same partial prefix remains in
        // the socket buffer, so yield briefly instead of spinning.
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
}

/// Service entry point: forwards the request and always returns a response
/// (errors are surfaced as a 502 so the connection stays well-behaved).
async fn proxy_request(
    req: Request<Body>,
    scheme: Scheme,
    authority: Option<Arc<(String, u16)>>,
    client_ip: String,
    mitm_session: Option<MitmSession>,
) -> Result<Response<Body>, Infallible> {
    let permit = match request_semaphore().clone().try_acquire_owned() {
        Ok(permit) => permit,
        Err(_) => {
            note_overloaded_connection();
            return Ok(status_error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "Proxy is overloaded; retry later",
            ));
        }
    };
    match timeout(
        HTTP_TOTAL_TIMEOUT,
        forward(req, scheme, authority, client_ip, mitm_session, permit),
    )
    .await
    {
        Ok(Ok(resp)) => Ok(resp),
        Ok(Err(e)) => Ok(error_response(&e)),
        Err(_) => Ok(status_error_response(
            StatusCode::GATEWAY_TIMEOUT,
            "HTTP transaction exceeded the 10 minute deadline",
        )),
    }
}

async fn forward(
    req: Request<Body>,
    scheme: Scheme,
    authority: Option<Arc<(String, u16)>>,
    client_ip: String,
    mitm_session: Option<MitmSession>,
    permit: OwnedSemaphorePermit,
) -> Result<Response<Body>, String> {
    let start = now_ms();
    // Durations use the monotonic clock: wall-clock adjustments (NTP sync) must
    // never produce a negative or jumping `duration`.
    let start_instant = Instant::now();
    let deadline = TokioInstant::now() + HTTP_TOTAL_TIMEOUT;
    let uri = req.uri().clone();

    let (host, port) = match authority {
        Some(a) => (a.0.clone(), a.1),
        None => {
            let auth = uri.authority().ok_or("request missing authority")?;
            (
                auth.host().to_string(),
                auth.port_u16().unwrap_or(scheme.default_port()),
            )
        }
    };

    let path_and_query = uri
        .path_and_query()
        .map(|p| p.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());

    let url = format!(
        "{}://{}{}",
        scheme.as_str(),
        authority_label(scheme, &host, port),
        path_and_query
    );

    let method = req.method().clone();
    let request_headers = headers_to_map(req.headers());
    let (parts, body) = req.into_parts();
    let req_content_type = content_type(&parts.headers);
    let (forward_body, request_capture) = tee_body(body, deadline, None);

    // Stream the request upstream while a bounded sidecar captures a preview.
    // Large uploads are never fully buffered by the proxy.
    let mut upstream = Request::new(forward_body);
    *upstream.method_mut() = parts.method.clone();
    *upstream.uri_mut() = path_and_query
        .parse::<Uri>()
        .map_err(|e| format!("invalid request target: {e}"))?;
    copy_request_headers(&parts.headers, upstream.headers_mut(), scheme, &host, port);

    let mut timing = RequestTiming::default();
    let response = send_upstream(scheme, &host, port, upstream, &mut timing).await?;

    let status = response.status().as_u16();
    let response_headers = headers_to_map(response.headers());
    let (resp_parts, resp_body) = response.into_parts();
    let download_start = Instant::now();
    let resp_content_type = content_type(&resp_parts.headers);
    let resp_content_encoding = content_encoding(&resp_parts.headers);
    let media_capture_policy = if is_previewable_audio_video(resp_content_type.as_deref(), &url)
        && has_identity_content_encoding(resp_content_encoding.as_deref())
    {
        Some(media_capture::policy())
    } else {
        None
    };
    let (forward_response_body, response_capture) =
        tee_body(resp_body, deadline, media_capture_policy);

    // Capture only after both streaming pumps finish. This task owns metadata,
    // never blocks the client-facing response path. Request previews and
    // non-media responses retain at most 5 MiB; audio/video responses use the
    // configured 5–50 MiB inline threshold and may spill to the private cache.
    tokio::spawn(async move {
        // Keep the request permit until both body streams have completed (or
        // timed out), not merely until the upstream response headers arrive.
        let _permit = permit;
        let request_body = request_capture.await.unwrap_or_default();
        let response_body = response_capture
            .await
            .unwrap_or_default()
            .decode_content_encoding(resp_content_encoding.as_deref());
        timing.download_ms = elapsed_ms(download_start);
        let request_storage = request_body.into_storage(req_content_type.as_deref(), false);
        let response_storage = response_body.into_storage(
            resp_content_type.as_deref(),
            is_previewable_media(resp_content_type.as_deref(), &url),
        );
        capture_packet_for_session(
            CapturedPacket {
                id: uuid::Uuid::new_v4().to_string(),
                timestamp: start,
                method: method.to_string(),
                url,
                status_code: Some(status),
                request_headers,
                response_headers: Some(response_headers),
                request_body: request_storage.body,
                response_body: response_storage.body,
                request_body_size: Some(request_storage.size),
                response_body_size: Some(response_storage.size),
                request_body_truncated: request_storage.truncated.then_some(true),
                response_body_truncated: response_storage.truncated.then_some(true),
                request_body_encoding: Some(request_storage.encoding),
                response_body_encoding: Some(response_storage.encoding),
                response_body_file_path: response_storage.file_path,
                response_body_file_error: response_storage.file_error,
                duration: elapsed_ms(start_instant),
                protocol_type: Some(match scheme {
                    Scheme::Http => "http".to_string(),
                    Scheme::Https => "https".to_string(),
                }),
                websocket_frames: None,
                client_ip: Some(client_ip),
                timing: Some(timing),
            },
            mitm_session,
        );
    });

    // Return the untouched response stream to the client.
    let mut out = Response::new(forward_response_body);
    *out.status_mut() = resp_parts.status;
    copy_response_headers(&resp_parts.headers, out.headers_mut());
    Ok(out)
}

/// Per-address connect timeout. Short enough to fall through a blackholed
/// address quickly (the OS default is ~75s), long enough for slow-but-reachable
/// upstreams.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);

/// Connect to `host:port`, trying every resolved address (IPv4 first) with a
/// short per-address timeout and falling through to the next on failure.
///
/// `tokio::net::TcpStream::connect((host, port))` tries addresses sequentially
/// with the OS's ~75s connect timeout, so a single unreachable address (often a
/// blackholed IPv6 record, or one IP of a multi-homed CDN) stalls the whole
/// request. This mimics the robustness `curl` gets from Happy Eyeballs.
async fn connect_upstream(
    host: &str,
    port: u16,
    timing: &mut RequestTiming,
) -> std::io::Result<TcpStream> {
    let dns_start = Instant::now();
    let mut addrs: Vec<SocketAddr> = timeout(DNS_TIMEOUT, lookup_host((host, port)))
        .await
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "DNS lookup timed out"))??
        .collect();
    timing.dns_ms = elapsed_ms(dns_start);
    if addrs.is_empty() {
        return Err(std::io::Error::other(format!(
            "no addresses resolved for {host}:{port}"
        )));
    }
    // IPv4 first: more reliably routable on networks without real IPv6 egress.
    addrs.sort_by_key(SocketAddr::is_ipv6);

    let mut last_err: Option<std::io::Error> = None;
    for addr in addrs {
        // Time only the attempt that succeeds; failed attempts are blackholed
        // addresses we fall through, not part of the real connect cost.
        let connect_start = Instant::now();
        match timeout(CONNECT_TIMEOUT, TcpStream::connect(addr)).await {
            Ok(Ok(stream)) => {
                timing.connect_ms = elapsed_ms(connect_start);
                return Ok(stream);
            }
            Ok(Err(e)) => last_err = Some(e),
            Err(_) => {
                last_err = Some(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    format!(
                        "connect to {addr} timed out after {}s",
                        CONNECT_TIMEOUT.as_secs()
                    ),
                ))
            }
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("connect failed")))
}

async fn send_upstream(
    scheme: Scheme,
    host: &str,
    port: u16,
    req: Request<Body>,
    timing: &mut RequestTiming,
) -> Result<Response<Body>, String> {
    let tcp = connect_upstream(host, port, timing)
        .await
        .map_err(|e| format!("connect to {host}:{port} failed: {e}"))?;

    match scheme {
        Scheme::Http => {
            // hyper handshake + waiting for response headers = TTFB.
            let ttfb_start = Instant::now();
            let (mut sender, conn) =
                timeout(HANDSHAKE_TIMEOUT, hyper::client::conn::handshake(tcp))
                    .await
                    .map_err(|_| "upstream handshake timed out".to_string())?
                    .map_err(|e| format!("upstream handshake failed: {e}"))?;
            tokio::spawn(async move {
                let _ = conn.await;
            });
            let resp = timeout(TTFB_TIMEOUT, sender.send_request(req))
                .await
                .map_err(|_| "upstream response headers timed out".to_string())?
                .map_err(|e| format!("upstream request failed: {e}"))?;
            timing.ttfb_ms = elapsed_ms(ttfb_start);
            Ok(resp)
        }
        Scheme::Https => {
            let connector = TlsConnector::from(ca::client_config());
            let server_name = rustls::pki_types::ServerName::try_from(host.to_owned())
                .map_err(|_| format!("invalid upstream server name: {host}"))?;
            let tls_start = Instant::now();
            let tls = timeout(HANDSHAKE_TIMEOUT, connector.connect(server_name, tcp))
                .await
                .map_err(|_| "upstream TLS handshake timed out".to_string())?
                .map_err(|e| format!("upstream TLS handshake failed: {e}"))?;
            timing.tls_ms = elapsed_ms(tls_start);
            let ttfb_start = Instant::now();
            let (mut sender, conn) =
                timeout(HANDSHAKE_TIMEOUT, hyper::client::conn::handshake(tls))
                    .await
                    .map_err(|_| "upstream handshake timed out".to_string())?
                    .map_err(|e| format!("upstream handshake failed: {e}"))?;
            tokio::spawn(async move {
                let _ = conn.await;
            });
            let resp = timeout(TTFB_TIMEOUT, sender.send_request(req))
                .await
                .map_err(|_| "upstream response headers timed out".to_string())?
                .map_err(|e| format!("upstream request failed: {e}"))?;
            timing.ttfb_ms = elapsed_ms(ttfb_start);
            Ok(resp)
        }
    }
}

#[derive(Default)]
struct CapturedBodyPreview {
    preview: Vec<u8>,
    /// Bytes observed on the HTTP message body as transferred by the peer.
    size: i64,
    /// Whether the display preview (raw or content-decoded) exceeded its cap.
    preview_truncated: bool,
    utf8_valid: bool,
    utf8_tail: Vec<u8>,
    has_nul: bool,
    preview_limit: usize,
    media_policy: Option<CapturePolicy>,
    media_file: Option<File>,
    media_file_path: Option<std::path::PathBuf>,
    media_file_bytes: u64,
    media_file_error: Option<String>,
}

impl CapturedBodyPreview {
    fn new() -> Self {
        Self {
            utf8_valid: true,
            preview_limit: MAX_CAPTURE_BODY,
            ..Self::default()
        }
    }

    fn with_media_policy(policy: Option<CapturePolicy>) -> Self {
        let mut preview = Self::new();
        if let Some(policy) = policy.filter(|value| value.enabled) {
            preview.preview_limit = policy.memory_limit;
            preview.media_policy = Some(policy);
        }
        preview
    }

    async fn capture_media_chunk(&mut self, chunk: &[u8]) {
        let Some(policy) = self
            .media_policy
            .clone()
            .filter(|value| value.stream_to_disk)
        else {
            return;
        };
        if self.media_file_error.is_some() {
            return;
        }
        let previous_size = u64::try_from(self.size).unwrap_or(u64::MAX);
        let chunk_size = u64::try_from(chunk.len()).unwrap_or(u64::MAX);
        let Some(next_size) = previous_size.checked_add(chunk_size) else {
            self.fail_media_file("file-too-large").await;
            return;
        };
        if next_size > policy.max_file_bytes {
            self.fail_media_file("file-too-large").await;
            return;
        }

        if self.media_file.is_none() {
            if next_size <= u64::try_from(policy.memory_limit).unwrap_or(u64::MAX) {
                return;
            }
            if !media_capture::reserve(policy.generation, next_size) {
                self.media_file_error = Some("cache-full".to_string());
                return;
            }
            let path = media_capture::new_file_path(&policy);
            match File::create(&path).await {
                Ok(mut file) => {
                    if file.write_all(&self.preview).await.is_err()
                        || file.write_all(chunk).await.is_err()
                    {
                        media_capture::release(policy.generation, next_size);
                        let _ = tokio::fs::remove_file(&path).await;
                        self.media_file_error = Some("cache-unavailable".to_string());
                        return;
                    }
                    self.media_file_bytes = next_size;
                    self.media_file_path = Some(path);
                    self.media_file = Some(file);
                }
                Err(_) => {
                    media_capture::release(policy.generation, next_size);
                    self.media_file_error = Some("cache-unavailable".to_string());
                }
            }
            return;
        }

        if !media_capture::reserve(policy.generation, chunk_size) {
            self.fail_media_file("cache-full").await;
            return;
        }
        let write_result = self
            .media_file
            .as_mut()
            .expect("checked media file")
            .write_all(chunk)
            .await;
        if write_result.is_err() {
            media_capture::release(policy.generation, chunk_size);
            self.fail_media_file("cache-unavailable").await;
            return;
        }
        self.media_file_bytes = next_size;
    }

    async fn fail_media_file(&mut self, reason: &str) {
        self.media_file.take();
        if let (Some(policy), Some(path)) =
            (self.media_policy.as_ref(), self.media_file_path.take())
        {
            media_capture::release(policy.generation, self.media_file_bytes);
            let _ = tokio::fs::remove_file(path).await;
        }
        self.media_file_bytes = 0;
        self.media_file_error = Some(reason.to_string());
    }

    async fn discard_incomplete_media_file(&mut self) {
        self.media_file.take();
        if let (Some(policy), Some(path)) =
            (self.media_policy.as_ref(), self.media_file_path.take())
        {
            media_capture::release(policy.generation, self.media_file_bytes);
            let _ = tokio::fs::remove_file(path).await;
        }
        self.media_file_bytes = 0;
        // A downstream media player may intentionally cancel a broad Range
        // response after reading a useful prefix. Keep that inline prefix
        // eligible for Range reconstruction; preview_truncated only describes
        // bytes omitted because the configured in-memory limit was exceeded.
    }

    fn observe(&mut self, chunk: &[u8]) {
        self.size = self
            .size
            .saturating_add(i64::try_from(chunk.len()).unwrap_or(i64::MAX));
        self.has_nul |= chunk.contains(&0);
        let remaining = self.preview_limit.saturating_sub(self.preview.len());
        let take = remaining.min(chunk.len());
        self.preview.extend_from_slice(&chunk[..take]);
        self.preview_truncated |= take < chunk.len();
        self.observe_utf8(chunk);
    }

    fn observe_utf8(&mut self, chunk: &[u8]) {
        if !self.utf8_valid {
            return;
        }
        let mut combined = std::mem::take(&mut self.utf8_tail);
        combined.extend_from_slice(chunk);
        match std::str::from_utf8(&combined) {
            Ok(_) => {}
            Err(error) if error.error_len().is_none() => {
                self.utf8_tail
                    .extend_from_slice(&combined[error.valid_up_to()..]);
            }
            Err(_) => self.utf8_valid = false,
        }
    }

    /// Decode a complete compressed response preview for display while leaving
    /// the client-facing response stream and headers untouched. If the encoded
    /// body exceeded the capture limit or decoding fails, preserve the raw
    /// preview so the existing binary placeholder remains accurate.
    fn decode_content_encoding(self, encoding: Option<&str>) -> Self {
        if self.preview_truncated
            || self.size != i64::try_from(self.preview.len()).unwrap_or(i64::MAX)
        {
            return self;
        }

        let encoding = encoding
            .unwrap_or_default()
            .split(',')
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .collect::<Vec<_>>();
        if encoding.len() != 1 {
            return self;
        }

        let decoded = match encoding[0].to_ascii_lowercase().as_str() {
            "gzip" | "x-gzip" => read_decoded_preview(flate2::read::MultiGzDecoder::new(
                Cursor::new(&self.preview),
            )),
            "deflate" => {
                read_decoded_preview(flate2::read::ZlibDecoder::new(Cursor::new(&self.preview)))
                    .or_else(|_| {
                        read_decoded_preview(flate2::read::DeflateDecoder::new(Cursor::new(
                            &self.preview,
                        )))
                    })
            }
            _ => return self,
        };

        match decoded {
            Ok(bytes) => {
                let wire_size = self.size;
                let mut preview = Self::new();
                preview.observe(&bytes);
                preview.size = wire_size;
                preview
            }
            Err(_) => self,
        }
    }

    fn into_storage(mut self, content_type: Option<&str>, retain_binary: bool) -> BodyStorage {
        if !self.utf8_tail.is_empty() {
            self.utf8_valid = false;
        }
        if self.media_file_path.is_some() {
            return BodyStorage {
                body: None,
                size: self.size,
                truncated: false,
                encoding: "base64".to_string(),
                file_path: self
                    .media_file_path
                    .take()
                    .map(|path| path.to_string_lossy().into_owned()),
                file_error: None,
            };
        }

        let text = self.utf8_valid
            && if retain_binary {
                content_type.is_some_and(is_text_content_type)
            } else {
                match content_type {
                    Some(value) => is_text_content_type(value),
                    None => !self.has_nul,
                }
            };
        let truncated = self.preview_truncated;
        if !text {
            if retain_binary {
                use base64::Engine;
                return BodyStorage {
                    body: (!self.preview.is_empty())
                        .then(|| base64::engine::general_purpose::STANDARD.encode(&self.preview)),
                    size: self.size,
                    truncated,
                    encoding: "base64".to_string(),
                    file_path: None,
                    file_error: self.media_file_error,
                };
            }
            return BodyStorage {
                body: None,
                size: self.size,
                truncated,
                encoding: "binary".to_string(),
                file_path: None,
                file_error: self.media_file_error,
            };
        }

        let valid_len = match std::str::from_utf8(&self.preview) {
            Ok(_) => self.preview.len(),
            Err(error) if error.error_len().is_none() => error.valid_up_to(),
            Err(_) => 0,
        };
        self.preview.truncate(valid_len);
        BodyStorage {
            body: (!self.preview.is_empty())
                .then(|| String::from_utf8(self.preview).expect("validated UTF-8 preview")),
            size: self.size,
            truncated,
            encoding: "utf8".to_string(),
            file_path: None,
            file_error: self.media_file_error,
        }
    }
}
fn read_decoded_preview(reader: impl Read) -> std::io::Result<Vec<u8>> {
    let mut decoded = Vec::new();
    reader
        .take(u64::try_from(MAX_CAPTURE_BODY).unwrap_or(u64::MAX) + 1)
        .read_to_end(&mut decoded)?;
    Ok(decoded)
}

struct BodyStorage {
    body: Option<String>,
    size: i64,
    truncated: bool,
    encoding: String,
    file_path: Option<String>,
    file_error: Option<String>,
}

fn is_previewable_audio_video(content_type: Option<&str>, url: &str) -> bool {
    let mime = content_type
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if mime.starts_with("audio/") || mime.starts_with("video/") {
        return true;
    }
    let path = url
        .split(['?', '#'])
        .next()
        .unwrap_or(url)
        .to_ascii_lowercase();
    matches!(
        path.rsplit('.').next(),
        Some(
            "mp4"
                | "webm"
                | "mov"
                | "m4v"
                | "ogv"
                | "mp3"
                | "wav"
                | "ogg"
                | "m4a"
                | "aac"
                | "flac"
                | "opus"
        )
    )
}

fn is_previewable_media(content_type: Option<&str>, url: &str) -> bool {
    let mime = content_type
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if mime.starts_with("image/") || mime.starts_with("audio/") || mime.starts_with("video/") {
        return true;
    }

    let path = url
        .split(['?', '#'])
        .next()
        .unwrap_or(url)
        .to_ascii_lowercase();
    let extension = path.rsplit_once('.').map(|(_, extension)| extension);
    matches!(
        extension,
        Some(
            "png"
                | "jpg"
                | "jpeg"
                | "gif"
                | "webp"
                | "svg"
                | "ico"
                | "bmp"
                | "avif"
                | "mp4"
                | "webm"
                | "mov"
                | "m4v"
                | "ogv"
                | "mp3"
                | "wav"
                | "ogg"
                | "m4a"
                | "aac"
                | "flac"
                | "opus"
        )
    )
}

fn has_identity_content_encoding(encoding: Option<&str>) -> bool {
    encoding.is_none_or(|value| {
        let value = value.trim();
        value.is_empty() || value.eq_ignore_ascii_case("identity")
    })
}

fn is_text_content_type(value: &str) -> bool {
    let mime = value
        .split(';')
        .next()
        .unwrap_or(value)
        .trim()
        .to_ascii_lowercase();
    mime.starts_with("text/")
        || mime.ends_with("+json")
        || mime.ends_with("+xml")
        || matches!(
            mime.as_str(),
            "application/json"
                | "application/xml"
                | "application/javascript"
                | "application/x-javascript"
                | "application/graphql"
                | "application/x-www-form-urlencoded"
                | "image/svg+xml"
        )
}

fn tee_body(
    mut source: Body,
    deadline: TokioInstant,
    media_policy: Option<CapturePolicy>,
) -> (Body, oneshot::Receiver<CapturedBodyPreview>) {
    let (mut sender, body) = Body::channel();
    let (done_tx, done_rx) = oneshot::channel();
    tokio::spawn(async move {
        let mut captured = CapturedBodyPreview::with_media_policy(media_policy);
        let mut stream_complete = false;
        loop {
            let remaining = deadline.saturating_duration_since(TokioInstant::now());
            if remaining.is_zero() {
                sender.abort();
                eprintln!("body stream total deadline exceeded");
                break;
            }
            let wait = BODY_IDLE_TIMEOUT.min(remaining);
            match timeout(wait, source.data()).await {
                Ok(Some(Ok(chunk))) => {
                    captured.capture_media_chunk(&chunk).await;
                    captured.observe(&chunk);
                    let remaining = deadline.saturating_duration_since(TokioInstant::now());
                    if remaining.is_zero() {
                        sender.abort();
                        eprintln!("body stream total deadline exceeded");
                        break;
                    }
                    match timeout(BODY_IDLE_TIMEOUT.min(remaining), sender.send_data(chunk)).await {
                        Ok(Ok(())) => {}
                        Ok(Err(error)) => {
                            sender.abort();
                            eprintln!("body stream receiver closed: {error}");
                            break;
                        }
                        Err(_) => {
                            sender.abort();
                            eprintln!("body stream client backpressure timeout");
                            break;
                        }
                    }
                }
                Ok(Some(Err(error))) => {
                    sender.abort();
                    eprintln!("body stream error: {error}");
                    break;
                }
                Ok(None) => {
                    stream_complete = true;
                    let remaining = deadline.saturating_duration_since(TokioInstant::now());
                    if !remaining.is_zero() {
                        if let Ok(Ok(Some(trailers))) =
                            timeout(BODY_IDLE_TIMEOUT.min(remaining), source.trailers()).await
                        {
                            let _ = timeout(
                                BODY_IDLE_TIMEOUT
                                    .min(deadline.saturating_duration_since(TokioInstant::now())),
                                sender.send_trailers(trailers),
                            )
                            .await;
                        }
                    }
                    break;
                }
                Err(_) => {
                    sender.abort();
                    eprintln!("body stream idle timeout or total deadline exceeded");
                    break;
                }
            }
        }
        if !stream_complete {
            captured.discard_incomplete_media_file().await;
        }
        let _ = done_tx.send(captured);
    });
    (body, done_rx)
}

fn copy_request_headers(
    src: &HeaderMap,
    dst: &mut HeaderMap,
    scheme: Scheme,
    host: &str,
    port: u16,
) {
    let is_chunked = src.contains_key(TRANSFER_ENCODING);
    for (name, value) in src.iter() {
        if is_hop_by_hop(name.as_str()) || name == HOST || (is_chunked && name == CONTENT_LENGTH) {
            continue;
        }
        dst.append(name.clone(), value.clone());
    }
    if let Ok(host_value) = HeaderValue::from_str(&authority_label(scheme, host, port)) {
        dst.insert(HOST, host_value);
    }
}

fn copy_response_headers(src: &HeaderMap, dst: &mut HeaderMap) {
    let is_chunked = src.contains_key(TRANSFER_ENCODING);
    for (name, value) in src.iter() {
        if is_hop_by_hop(name.as_str()) || (is_chunked && name == CONTENT_LENGTH) {
            continue;
        }
        dst.append(name.clone(), value.clone());
    }
}

fn is_hop_by_hop(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "connection"
            | "proxy-connection"
            | "keep-alive"
            | "transfer-encoding"
            | "te"
            | "trailer"
            | "upgrade"
            | "proxy-authenticate"
            | "proxy-authorization"
    )
}

fn headers_to_map(headers: &HeaderMap) -> HashMap<String, String> {
    use std::collections::hash_map::Entry;
    let mut map = HashMap::new();
    for (name, value) in headers.iter() {
        let key = name.as_str(); // hyper normalizes header names to lowercase
        let v = value.to_str().unwrap_or("");
        // Match on first-occurrence via the entry API rather than on whether the
        // stored value is empty: a repeated header whose FIRST value is empty (or
        // non-UTF-8, decoded to "") must still fold the second value in, not
        // overwrite it.
        match map.entry(key.to_string()) {
            Entry::Vacant(slot) => {
                slot.insert(v.to_string());
            }
            Entry::Occupied(mut slot) => {
                let entry = slot.get_mut();
                if key.eq_ignore_ascii_case("set-cookie") {
                    // Set-Cookie must NOT be comma-folded: a cookie's Expires
                    // attribute legally contains a comma (e.g. "Expires=Wed, 09
                    // Jun 2027 ..."), so ", " joining corrupts the value and loses
                    // cookie boundaries. Join with '\n' (which cannot appear in a
                    // header value) so the renderer can split them back out.
                    entry.push('\n');
                    entry.push_str(v);
                } else {
                    // RFC 7230: other repeated field values may be combined with ", ".
                    entry.push_str(", ");
                    entry.push_str(v);
                }
            }
        }
    }
    map
}

fn content_type(headers: &HeaderMap) -> Option<String> {
    headers
        .get(hyper::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string())
}

fn content_encoding(headers: &HeaderMap) -> Option<String> {
    headers
        .get(hyper::header::CONTENT_ENCODING)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
}

fn authority_label(scheme: Scheme, host: &str, port: u16) -> String {
    if port == scheme.default_port() {
        host.to_string()
    } else {
        format!("{host}:{port}")
    }
}

/// Split an authority into (host, port), correctly handling IPv6 literals.
///
/// A naive `rsplit_once(':')` mis-parses IPv6 because the address itself
/// contains colons. We handle the three authority forms:
/// - bracketed IPv6 with optional port: `[::1]` / `[::1]:443` (brackets stripped)
/// - bare IPv6 (more than one colon, no brackets): no port can be present
/// - host/IPv4 with optional port: `example.com:8443`
fn split_host_port(target: &str, default_port: u16) -> (String, u16) {
    if let Some(rest) = target.strip_prefix('[') {
        // Bracketed IPv6 literal: host is everything up to ']'.
        if let Some(end) = rest.find(']') {
            let host = rest[..end].to_string();
            let port = rest[end + 1..]
                .strip_prefix(':')
                .and_then(|p| p.parse().ok())
                .unwrap_or(default_port);
            return (host, port);
        }
        // Malformed (no closing bracket): fall through to the bare/host path.
    }

    // A bare IPv6 literal has multiple colons and no port suffix.
    if target.matches(':').count() > 1 {
        return (target.to_string(), default_port);
    }

    match target.rsplit_once(':') {
        Some((host, port)) => (host.to_string(), port.parse().unwrap_or(default_port)),
        None => (target.to_string(), default_port),
    }
}

fn error_response(message: &str) -> Response<Body> {
    status_error_response(StatusCode::BAD_GATEWAY, message)
}

fn status_error_response(status: StatusCode, message: &str) -> Response<Body> {
    let mut resp = Response::new(Body::from(format!("Proxy error: {message}")));
    *resp.status_mut() = status;
    resp
}

fn now_ms() -> f64 {
    chrono::Utc::now().timestamp_millis() as f64
}

/// Sub-millisecond-precision elapsed time since `start`, in milliseconds. Uses
/// the monotonic clock (`Instant`) so it is immune to wall-clock adjustments.
fn elapsed_ms(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.0
}

/// Idle timeout for reading the CONNECT request head. Bounds a slowloris client
/// that opens a connection and then dribbles (or never sends) the request line.
const HEAD_READ_TIMEOUT: Duration = Duration::from_secs(10);

/// Read an HTTP request head (up to the blank line) from a raw stream.
async fn read_request_head(stream: &mut TcpStream) -> std::io::Result<String> {
    match timeout(HEAD_READ_TIMEOUT, read_request_head_inner(stream)).await {
        Ok(result) => result,
        Err(_) => Err(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            "request head timed out",
        )),
    }
}

async fn read_request_head_inner(stream: &mut TcpStream) -> std::io::Result<String> {
    let mut data = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        let n = stream.read(&mut byte).await?;
        if n == 0 {
            break;
        }
        data.push(byte[0]);
        if data.ends_with(b"\r\n\r\n") {
            break;
        }
        if data.len() >= MAX_HTTP_HEAD_BYTES {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "request head exceeds 64 KiB",
            ));
        }
    }
    Ok(String::from_utf8_lossy(&data).to_string())
}

/// Check if an HTTP request is a WebSocket upgrade request
fn is_websocket_upgrade(req: &Request<Body>) -> bool {
    // When WebSocket interception is disabled, treat upgrades as ordinary
    // requests so the native layer performs no WS MITM at all.
    if !WEBSOCKET_INTERCEPT.load(Ordering::Relaxed) {
        return false;
    }

    let headers = req.headers();

    // Must have both Upgrade: websocket and Connection: upgrade
    let has_upgrade = headers
        .get("upgrade")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.eq_ignore_ascii_case("websocket"))
        .unwrap_or(false);

    let has_connection_upgrade = headers
        .get("connection")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.to_lowercase().contains("upgrade"))
        .unwrap_or(false);

    // RFC 6455 §4.1: a valid opening handshake carries `Sec-WebSocket-Version:
    // 13`. Requests missing it (or offering another version) are not compliant
    // WebSocket handshakes, so fall through to the ordinary proxy path instead
    // of answering a 101 the client will not accept.
    let has_version_13 = headers
        .get("sec-websocket-version")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.trim() == "13")
        .unwrap_or(false);

    has_upgrade && has_connection_upgrade && has_version_13
}

/// Intercept a WebSocket upgrade (ws:// via plain HTTP, wss:// via the MITM TLS
/// connection), MITM it, and stream every parsed frame to the JS layer.
///
/// Returns the 101 response immediately; the actual upgrade + frame tunnel runs
/// in a spawned task once hyper completes the handshake (`hyper::upgrade::on`).
async fn handle_websocket_upgrade(
    req: Request<Body>,
    scheme: Scheme,
    authority: Option<Arc<(String, u16)>>,
    client_ip: String,
    mitm_session: Option<MitmSession>,
    shutdown: watch::Receiver<bool>,
) -> Result<Response<Body>, Infallible> {
    use hyper::upgrade::on;

    let start_time = now_ms();
    // Wall clock for the packet timestamp; the monotonic clock for durations, so
    // NTP adjustments cannot produce a negative/jumping close duration.
    let start_instant = Instant::now();

    // WebSocket handshakes count against the same request budget as ordinary
    // proxied requests; previously they bypassed it entirely. The permit is
    // released once the tunnel enters frame relay — the relay itself is already
    // bounded by the connection-level semaphore.
    let permit = match request_semaphore().clone().try_acquire_owned() {
        Ok(permit) => permit,
        Err(_) => {
            note_overloaded_connection();
            return Ok(status_error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "Proxy is overloaded; retry later",
            ));
        }
    };

    // Resolve target host:port: prefer the CONNECT authority (wss), else the
    // request URI authority or Host header (ws).
    let (host, port) = match &authority {
        Some(a) => (a.0.clone(), a.1),
        None => {
            if let Some(auth) = req.uri().authority() {
                (
                    auth.host().to_string(),
                    auth.port_u16().unwrap_or(scheme.default_port()),
                )
            } else if let Some(h) = req.headers().get(HOST).and_then(|v| v.to_str().ok()) {
                split_host_port(h, scheme.default_port())
            } else {
                return Ok(error_response("WebSocket request missing host"));
            }
        }
    };

    let path_and_query = req
        .uri()
        .path_and_query()
        .map(|p| p.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());
    let ws_scheme = match scheme {
        Scheme::Http => "ws",
        Scheme::Https => "wss",
    };
    let ws_url = format!(
        "{ws_scheme}://{}{}",
        authority_label(scheme, &host, port),
        path_and_query
    );

    let upgrade_request_headers = headers_to_map(req.headers());

    let ws_key = match req
        .headers()
        .get("sec-websocket-key")
        .and_then(|v| v.to_str().ok())
    {
        Some(k) => k.to_string(),
        None => return Ok(error_response("Missing Sec-WebSocket-Key")),
    };
    // Forward the client's other request headers to the upstream handshake
    // verbatim — including the `Sec-WebSocket-Protocol` and
    // `Sec-WebSocket-Extensions` offers. Relaying the extension offer (and the
    // server's response back to the client, below) lets both ends negotiate
    // identical permessage-deflate parameters, so compressed frames forward
    // byte-for-byte. Only managed/hop-by-hop headers are dropped; forwarding
    // Origin/auth is also what lets strict gateways accept the upgrade.
    let forward_headers: Vec<(String, String)> = req
        .headers()
        .iter()
        .filter(|(name, _)| {
            // Drop hop-by-hop / managed headers (reusing the shared classifier so
            // the WS path can't drift from the HTTP path — it also covers
            // keep-alive/te/trailer/proxy-authenticate that a hand-rolled list
            // would miss) plus the handshake headers we regenerate ourselves.
            let lower = name.as_str().to_ascii_lowercase();
            !is_hop_by_hop(&lower)
                && lower != "host"
                && lower != "content-length"
                && lower != "sec-websocket-key"
                && lower != "sec-websocket-version"
        })
        .filter_map(|(name, value)| {
            value
                .to_str()
                .ok()
                .map(|v| (name.as_str().to_string(), v.to_string()))
        })
        .collect();

    // Compute Sec-WebSocket-Accept (SHA1 of key + GUID, base64).
    use sha1::{Digest, Sha1};
    let mut hasher = Sha1::new();
    hasher.update(ws_key.as_bytes());
    hasher.update(WS_GUID);
    use base64::Engine;
    let accept = base64::engine::general_purpose::STANDARD.encode(hasher.finalize());
    let accept_value = match HeaderValue::from_str(&accept) {
        Ok(v) => v,
        Err(_) => return Ok(error_response("Failed to build WebSocket accept header")),
    };

    let packet_id = uuid::Uuid::new_v4().to_string();

    // Connect + handshake to the upstream server FIRST. Doing this before
    // answering the client lets us mirror the server's negotiated extensions /
    // subprotocol back to the client, and report a real failure instead of a
    // dangling 101.
    let (upstream, server_hs) = match connect_ws_upstream(
        scheme,
        &host,
        port,
        &path_and_query,
        &ws_key,
        &forward_headers,
    )
    .await
    {
        Ok(v) => v,
        Err(e) => {
            eprintln!("WS upstream connect failed for {ws_url}: {e}");
            // Surface the attempt so a rejected upgrade is visible in the UI.
            let failed_packet = CapturedPacket {
                id: packet_id.clone(),
                timestamp: start_time,
                method: "WS".to_string(),
                url: ws_url,
                status_code: None,
                request_headers: upgrade_request_headers,
                response_headers: None,
                request_body: None,
                response_body: Some(format!("upstream handshake failed: {e}")),
                request_body_size: Some(0),
                response_body_size: Some(e.len() as i64),
                request_body_truncated: None,
                response_body_truncated: Some(false),
                request_body_encoding: None,
                response_body_encoding: Some("utf8".to_string()),
                response_body_file_path: None,
                response_body_file_error: None,
                duration: 0.0,
                protocol_type: Some("websocket".to_string()),
                websocket_frames: Some(vec![]),
                client_ip: Some(client_ip.clone()),
                timing: None,
            };
            emit_ws_event(
                WsEvent::open(packet_id.clone(), failed_packet),
                mitm_session,
            )
            .await;
            emit_ws_event(
                WsEvent::close(packet_id, elapsed_ms(start_instant)),
                mitm_session,
            )
            .await;
            return Ok(error_response("Upstream WebSocket handshake failed"));
        }
    };

    // permessage-deflate is active only if the server accepted it. When active,
    // data frames may carry compressed payloads (RSV1) the tunnel inflates for
    // display.
    let deflate_enabled = server_hs
        .extensions
        .as_deref()
        .map(|e| e.to_ascii_lowercase().contains("permessage-deflate"))
        .unwrap_or(false);

    // Build the 101 for the client, mirroring the server's negotiated
    // subprotocol and extensions so both ends agree on framing.
    let mut resp = Response::new(Body::empty());
    *resp.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
    resp.headers_mut()
        .insert("upgrade", HeaderValue::from_static("websocket"));
    resp.headers_mut()
        .insert("connection", HeaderValue::from_static("upgrade"));
    resp.headers_mut()
        .insert("sec-websocket-accept", accept_value);
    if let Some(proto) = server_hs.protocol.as_deref() {
        if let Ok(v) = HeaderValue::from_str(proto) {
            resp.headers_mut().insert("sec-websocket-protocol", v);
        }
    }
    if let Some(ext) = server_hs.extensions.as_deref() {
        if let Ok(v) = HeaderValue::from_str(ext) {
            resp.headers_mut().insert("sec-websocket-extensions", v);
        }
    }

    let upgrade_response_headers = headers_to_map(resp.headers());

    tokio::spawn(async move {
        // Announce the connection up front. The 101 is returned to the client
        // just below (the connection is established at the protocol level), so we
        // surface it now rather than after hyper finishes the upgrade. This
        // guarantees the UI always sees a matching open→close pair even when the
        // client-side upgrade fails, instead of silently losing the connection.
        let open_packet = CapturedPacket {
            id: packet_id.clone(),
            timestamp: start_time,
            method: "WS".to_string(),
            url: ws_url,
            status_code: Some(101),
            request_headers: upgrade_request_headers,
            response_headers: Some(upgrade_response_headers),
            request_body: None,
            response_body: None,
            request_body_size: Some(0),
            response_body_size: Some(0),
            request_body_truncated: None,
            response_body_truncated: None,
            request_body_encoding: None,
            response_body_encoding: None,
            response_body_file_path: None,
            response_body_file_error: None,
            duration: 0.0,
            protocol_type: Some("websocket".to_string()),
            websocket_frames: Some(vec![]),
            client_ip: Some(client_ip),
            timing: None,
        };
        emit_ws_event(WsEvent::open(packet_id.clone(), open_packet), mitm_session).await;

        // Take over the client side of the connection (returning the 101 below
        // triggers hyper to complete the upgrade).
        let client = match on(req).await {
            Ok(u) => u,
            Err(e) => {
                eprintln!("WS client upgrade failed: {e}");
                // We already announced the connection as open; close it so it
                // does not dangle as "live" in the UI.
                emit_ws_event(
                    WsEvent::close(packet_id, elapsed_ms(start_instant)),
                    mitm_session,
                )
                .await;
                return;
            }
        };

        // The handshake is complete and the tunnel is entering long-lived frame
        // relay (bounded by the connection-level semaphore), so free the request
        // slot for other traffic.
        drop(permit);

        websocket_tunnel(
            client,
            upstream,
            packet_id.clone(),
            deflate_enabled,
            mitm_session,
            shutdown,
        )
        .await;

        emit_ws_event(
            WsEvent::close(packet_id, elapsed_ms(start_instant)),
            mitm_session,
        )
        .await;
    });

    Ok(resp)
}

/// An upstream stream that may or may not be wrapped in TLS, so the WebSocket
/// tunnel can treat ws:// and wss:// uniformly.
enum MaybeTls {
    Plain(TcpStream),
    Tls(Box<TlsStream<TcpStream>>),
}

impl AsyncRead for MaybeTls {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            MaybeTls::Plain(s) => Pin::new(s).poll_read(cx, buf),
            MaybeTls::Tls(s) => Pin::new(s.as_mut()).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for MaybeTls {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        match self.get_mut() {
            MaybeTls::Plain(s) => Pin::new(s).poll_write(cx, buf),
            MaybeTls::Tls(s) => Pin::new(s.as_mut()).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            MaybeTls::Plain(s) => Pin::new(s).poll_flush(cx),
            MaybeTls::Tls(s) => Pin::new(s.as_mut()).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            MaybeTls::Plain(s) => Pin::new(s).poll_shutdown(cx),
            MaybeTls::Tls(s) => Pin::new(s.as_mut()).poll_shutdown(cx),
        }
    }
}

/// The subset of the upstream server's 101 response we mirror back to the
/// client so both ends negotiate the same framing.
struct UpstreamHandshake {
    /// Negotiated `Sec-WebSocket-Extensions` (e.g. `permessage-deflate`).
    extensions: Option<String>,
    /// Selected `Sec-WebSocket-Protocol`.
    protocol: Option<String>,
}

/// Open a connection to the upstream WebSocket server and perform the upgrade
/// handshake. For wss the connection is wrapped in verified TLS (reusing the
/// same root store as `send_upstream`). The client's `Sec-WebSocket-Extensions`
/// offer is forwarded as-is (via `forward_headers`) and the server's negotiated
/// extensions/subprotocol are returned so the client handshake can mirror them.
async fn connect_ws_upstream(
    scheme: Scheme,
    host: &str,
    port: u16,
    path_and_query: &str,
    ws_key: &str,
    forward_headers: &[(String, String)],
) -> Result<(BufReader<MaybeTls>, UpstreamHandshake), String> {
    let tcp = connect_upstream(host, port, &mut RequestTiming::default())
        .await
        .map_err(|e| format!("connect to {host}:{port} failed: {e}"))?;

    let stream = match scheme {
        Scheme::Http => MaybeTls::Plain(tcp),
        Scheme::Https => {
            let connector = TlsConnector::from(ca::client_config());
            let server_name = rustls::pki_types::ServerName::try_from(host.to_owned())
                .map_err(|_| format!("invalid upstream server name: {host}"))?;
            let tls = timeout(HANDSHAKE_TIMEOUT, connector.connect(server_name, tcp))
                .await
                .map_err(|_| "upstream TLS handshake timed out".to_string())?
                .map_err(|e| format!("upstream TLS handshake failed: {e}"))?;
            MaybeTls::Tls(Box::new(tls))
        }
    };

    let mut buf = BufReader::new(stream);

    let host_header = authority_label(scheme, host, port);
    let mut request = format!(
        "GET {path_and_query} HTTP/1.1\r\nHost: {host_header}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {ws_key}\r\nSec-WebSocket-Version: 13\r\n"
    );
    // Replay the client's other headers (Origin, Cookie, Authorization,
    // Sec-WebSocket-Protocol, Sec-WebSocket-Extensions, ...).
    for (name, value) in forward_headers {
        request.push_str(&format!("{name}: {value}\r\n"));
    }
    request.push_str("\r\n");

    let handshake_deadline = TokioInstant::now() + HANDSHAKE_TIMEOUT;
    timeout_at(handshake_deadline, buf.write_all(request.as_bytes()))
        .await
        .map_err(|_| "upstream ws request write timed out".to_string())?
        .map_err(|e| format!("upstream ws request write failed: {e}"))?;
    timeout_at(handshake_deadline, buf.flush())
        .await
        .map_err(|_| "upstream ws flush timed out".to_string())?
        .map_err(|e| format!("upstream ws flush failed: {e}"))?;

    // Read the status line and headers with both per-line and total byte caps.
    // `read_line` grows an unbounded String before returning, so it cannot safely
    // parse a response from an untrusted upstream peer.
    let mut header_bytes = 0;
    let status_line = read_bounded_ws_header_line(&mut buf, handshake_deadline, &mut header_bytes)
        .await?
        .ok_or("upstream closed before WebSocket response".to_string())?;
    // Verify the server switched protocols by parsing the status CODE (the second
    // token of "HTTP/1.1 101 Switching Protocols"), not a substring match on
    // "101" — which would also accept e.g. "HTTP/1.1 500 error code 101".
    let switched = status_line
        .split_whitespace()
        .nth(1)
        .map(|code| code == "101")
        .unwrap_or(false);
    if !switched {
        return Err(format!(
            "upstream did not switch protocols: {}",
            status_line.trim()
        ));
    }

    // Read the remaining response headers up to the blank line, capturing the
    // negotiated extensions/subprotocol and the server's accept value. Any bytes
    // read past the header (the first frames) stay buffered inside `buf`.
    let mut extensions = None;
    let mut protocol = None;
    let mut server_accept = None;
    loop {
        let line = read_bounded_ws_header_line(&mut buf, handshake_deadline, &mut header_bytes)
            .await?
            .ok_or("upstream closed before WebSocket headers completed".to_string())?;
        if line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            let value = value.trim().to_string();
            match name.trim().to_ascii_lowercase().as_str() {
                "sec-websocket-extensions" => extensions = Some(value),
                "sec-websocket-protocol" => protocol = Some(value),
                "sec-websocket-accept" => server_accept = Some(value),
                _ => {}
            }
        }
    }

    // Validate the server's Sec-WebSocket-Accept (RFC 6455 §4.1): a real 101 with
    // a wrong/absent accept value means the peer is not actually speaking
    // WebSocket, so don't tunnel frames into it.
    use base64::Engine;
    use sha1::{Digest, Sha1};
    let mut hasher = Sha1::new();
    hasher.update(ws_key.as_bytes());
    hasher.update(WS_GUID);
    let expected_accept = base64::engine::general_purpose::STANDARD.encode(hasher.finalize());
    match server_accept.as_deref() {
        Some(a) if a == expected_accept => {}
        _ => {
            return Err(format!(
                "upstream Sec-WebSocket-Accept mismatch (got {})",
                server_accept.as_deref().unwrap_or("<none>")
            ))
        }
    }

    Ok((
        buf,
        UpstreamHandshake {
            extensions,
            protocol,
        },
    ))
}

async fn read_bounded_ws_header_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    deadline: TokioInstant,
    total_bytes: &mut usize,
) -> Result<Option<String>, String> {
    let mut line = Vec::new();
    loop {
        let available = timeout_at(deadline, reader.fill_buf())
            .await
            .map_err(|_| "upstream WebSocket headers timed out".to_string())?
            .map_err(|e| format!("upstream WebSocket header read failed: {e}"))?;
        if available.is_empty() {
            if line.is_empty() {
                return Ok(None);
            }
            break;
        }

        let newline = available.iter().position(|byte| *byte == b'\n');
        let take = newline.map_or(available.len(), |index| index + 1);
        if line.len().saturating_add(take) > MAX_WS_HEADER_LINE_BYTES {
            return Err("upstream WebSocket header line exceeds 8 KiB".to_string());
        }
        if total_bytes.saturating_add(take) > MAX_WS_HEADER_BYTES {
            return Err("upstream WebSocket response headers exceed 64 KiB".to_string());
        }
        line.extend_from_slice(&available[..take]);
        reader.consume(take);
        *total_bytes += take;
        if newline.is_some() {
            break;
        }
    }

    String::from_utf8(line)
        .map(Some)
        .map_err(|_| "upstream WebSocket headers are not valid UTF-8".to_string())
}

/// Bidirectional, frame-aware WebSocket relay. Each direction forwards every
/// frame's exact wire bytes (preserving masking, fragmentation and the
/// permessage-deflate RSV1 bit) and emits a display event to the JS layer. When
/// `deflate` is set, compressed messages are reassembled and inflated for
/// display only — the wire bytes are relayed unchanged, so both peers' deflate
/// streams stay intact.
async fn websocket_tunnel<C, U>(
    client: C,
    upstream: U,
    packet_id: String,
    deflate: bool,
    mitm_session: Option<MitmSession>,
    mut shutdown: watch::Receiver<bool>,
) where
    C: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    U: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (client_r, client_w) = tokio::io::split(client);
    let (upstream_r, upstream_w) = tokio::io::split(upstream);

    let mut to_upstream = tokio::spawn(pump_frames(
        client_r,
        upstream_w,
        packet_id.clone(),
        true,
        deflate,
        mitm_session,
    ));
    let mut to_client = tokio::spawn(pump_frames(
        upstream_r,
        client_w,
        packet_id,
        false,
        deflate,
        mitm_session,
    ));

    // Tear down both directions when either ends (close frame / EOF / error) or
    // when the proxy is shutting down (so `stop_proxy` cannot leak the tunnel).
    tokio::select! {
        _ = &mut to_upstream => { to_client.abort(); }
        _ = &mut to_client => { to_upstream.abort(); }
        _ = shutdown.changed() => {
            to_upstream.abort();
            to_client.abort();
        }
        _ = wait_for_optional_mitm_invalidation(mitm_session) => {
            to_upstream.abort();
            to_client.abort();
        }
    }
}

/// Read frames from `reader`, forward them verbatim to `writer`, and emit a
/// display event per message. Stops on a Close frame, read error, or EOF.
///
/// Relay and display are deliberately DECOUPLED: every frame is forwarded
/// byte-for-byte (preserving masking, fragmentation and the permessage-deflate
/// RSV1 bit / compression context) BEFORE any parsing for display. A reserved
/// opcode or unparseable payload therefore never tears down the tunnel — it is
/// relayed and merely skipped for display. Display is per message: under
/// permessage-deflate a message may span several compressed frames, so payloads
/// are reassembled and inflated before being emitted; uncompressed frames are
/// emitted individually.
async fn pump_frames<R, W>(
    mut reader: R,
    mut writer: W,
    packet_id: String,
    from_client: bool,
    deflate: bool,
    mitm_session: Option<MitmSession>,
) where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    // Reassembles data frames into logical display messages (handles
    // fragmentation + permessage-deflate). Kept separate from emit/relay so the
    // framing state machine is pure and unit-testable.
    let mut assembler = MessageAssembler::new(deflate);

    loop {
        // Read the frame exactly as it arrived on the wire.
        let raw = match read_raw_frame(&mut reader).await {
            Ok(Some(f)) => f,
            Ok(None) => break, // clean EOF: peer closed at a frame boundary
            Err(_) => break,   // truncated / absurd length: cannot relay safely
        };

        // Relay verbatim FIRST, independent of display parsing.
        if writer.write_all(&raw.bytes).await.is_err() {
            break;
        }
        if writer.flush().await.is_err() {
            break;
        }

        // ---- Display only below this point; never breaks the connection. ----
        let opcode = match raw.opcode() {
            Some(op) => op,
            None => continue, // reserved/unknown opcode: relayed, not surfaced
        };

        // Control frames are never fragmented or compressed — emit as-is. They
        // may legally interleave between the fragments of a data message, so the
        // assembler's in-progress message is left untouched. A Close additionally
        // flushes any in-progress message so a trailing message that had not yet
        // FIN'd is not lost from the display.
        if opcode.is_control() {
            emit_ws_event(
                WsEvent::frame(
                    packet_id.clone(),
                    frame_display(&opcode, &raw.plain_payload(), from_client, raw.fin),
                ),
                mitm_session,
            )
            .await;
            if opcode == OpCode::Close {
                if let Some((op, payload)) = assembler.flush() {
                    emit_ws_event(
                        WsEvent::frame(
                            packet_id.clone(),
                            message_to_ws_frame(&op, &payload, from_client),
                        ),
                        mitm_session,
                    )
                    .await;
                }
                break;
            }
            continue;
        }

        // Feed the data frame to the assembler and emit whatever messages it
        // completes (0, 1, or — when a new message interrupts an unfinished one —
        // 2). Reassembly is uniform across compressed/uncompressed and
        // single-frame/fragmented messages, so the UI always shows one logical
        // message.
        for (op, payload) in assembler.push(opcode, raw.plain_payload(), raw.rsv1, raw.fin) {
            emit_ws_event(
                WsEvent::frame(
                    packet_id.clone(),
                    message_to_ws_frame(&op, &payload, from_client),
                ),
                mitm_session,
            )
            .await;
        }
    }
}

/// One reassembled WebSocket message in progress for a single direction. A
/// message may span several frames (fragmentation) and, under permessage-deflate,
/// be compressed as one raw DEFLATE stream.
struct PendingMessage {
    opcode: OpCode,
    /// permessage-deflate compressed (RSV1 set on the first frame).
    compressed: bool,
    /// Accumulated (unmasked, still-compressed if `compressed`) payload bytes.
    buf: Vec<u8>,
}

/// Reassembles a single direction's data frames into logical display messages.
///
/// Pure (no I/O, no emit): callers feed raw data frames via [`push`] and emit the
/// returned messages. This isolates the framing/deflate state machine so it can
/// be unit-tested directly. Control frames are handled by the caller and never
/// enter the assembler.
struct MessageAssembler {
    deflate: bool,
    inflater: Inflater,
    pending: Option<PendingMessage>,
}

impl MessageAssembler {
    fn new(deflate: bool) -> Self {
        Self {
            deflate,
            inflater: Inflater::new(),
            pending: None,
        }
    }

    /// Feed one non-control data frame (already unmasked). Returns the logical
    /// messages now complete and ready to display — usually 0 or 1, but 2 when a
    /// new message starts before the previous one's FIN (the stale partial is
    /// flushed first rather than silently dropped).
    fn push(
        &mut self,
        opcode: OpCode,
        payload: Vec<u8>,
        rsv1: bool,
        fin: bool,
    ) -> Vec<(OpCode, Vec<u8>)> {
        let mut out = Vec::new();
        if opcode != OpCode::Continuation {
            // A new message begins; flush any incomplete previous one first.
            if let Some(m) = self.flush() {
                out.push(m);
            }
            if payload.len() > MAX_WS_MESSAGE_BYTES {
                // Oversized single frame: relayed already, but not buffered.
                self.pending = None;
            } else {
                self.pending = Some(PendingMessage {
                    opcode,
                    compressed: self.deflate && rsv1,
                    buf: payload,
                });
            }
        } else if let Some(msg) = self.pending.as_mut() {
            // Cap the accumulator: a peer cannot grow it without bound via endless
            // non-final continuation frames.
            if msg.buf.len().saturating_add(payload.len()) > MAX_WS_MESSAGE_BYTES {
                self.pending = None;
                return out;
            }
            msg.buf.extend_from_slice(&payload);
        } else {
            // Stray continuation with no message in progress: relayed, not shown.
            return out;
        }

        if fin {
            if let Some(m) = self.flush() {
                out.push(m);
            }
        }
        out
    }

    /// Take the in-progress message (if any), inflating it when compressed. A
    /// failed inflate desyncs the persistent context-takeover window, so the
    /// inflater is rebuilt to give later messages a chance; the raw bytes are
    /// returned for the failed message.
    fn flush(&mut self) -> Option<(OpCode, Vec<u8>)> {
        let msg = self.pending.take()?;
        let display = if msg.compressed {
            match self.inflater.inflate(&msg.buf) {
                Ok(d) => d,
                Err(_) => {
                    self.inflater = Inflater::new();
                    msg.buf
                }
            }
        } else {
            msg.buf
        };
        Some((msg.opcode, display))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connect_prefix_detection_excludes_webdav_methods() {
        let peek = |bytes: &[u8]| {
            let mut buf = [0u8; 8];
            buf[..bytes.len()].copy_from_slice(bytes);
            buf
        };

        // Full request lines: only CONNECT is a tunnel.
        assert!(is_connect_prefix(&peek(b"CONNECT "), 8));
        assert!(is_connect_prefix(&peek(b"CONNECT"), 7));
        assert!(!is_connect_prefix(&peek(b"COPY /pa"), 8));
        assert!(!is_connect_prefix(&peek(b"CHECKOUT"), 8));
        assert!(!is_connect_prefix(&peek(b"GET /pat"), 8));

        // 3+ peeked bytes are already unambiguous ("COP" != "CON").
        assert!(!is_connect_prefix(&peek(b"COP"), 3));
        assert!(is_connect_prefix(&peek(b"CON"), 3));

        // Dribbled 1-2 byte prefixes cannot rule out CONNECT yet.
        assert!(is_connect_prefix(&peek(b"C"), 1));
        assert!(is_connect_prefix(&peek(b"CO"), 2));
    }

    #[test]
    fn local_loopback_uses_local_https_policy() {
        assert!(should_intercept_https_with_policy("127.0.0.1", true, false));
        assert!(should_intercept_https_with_policy("::1", true, false));
        assert!(!should_intercept_https_with_policy(
            "127.0.0.1",
            false,
            true
        ));
    }

    #[test]
    fn lan_address_uses_lan_https_policy() {
        assert!(should_intercept_https_with_policy(
            "192.168.1.20",
            false,
            true
        ));
        assert!(should_intercept_https_with_policy("10.0.0.20", false, true));
        assert!(!should_intercept_https_with_policy(
            "192.168.1.20",
            true,
            false
        ));
    }

    #[test]
    fn invalid_client_ip_does_not_intercept() {
        assert!(!should_intercept_https_with_policy("not-an-ip", true, true));
    }

    #[test]
    fn ipv4_mapped_ipv6_addresses_follow_their_ipv4_scope() {
        // A dual-stack bind reports IPv4 clients as IPv4-mapped IPv6; loopback
        // must stay Local and LAN addresses must stay Lan.
        assert!(should_intercept_https_with_policy(
            "::ffff:127.0.0.1",
            true,
            false
        ));
        assert!(!should_intercept_https_with_policy(
            "::ffff:127.0.0.1",
            false,
            true
        ));
        assert!(should_intercept_https_with_policy(
            "::ffff:192.168.1.20",
            false,
            true
        ));
    }

    #[test]
    fn websocket_upgrade_requires_version_13() {
        set_websocket_intercept(true);
        let is_upgrade = |version: Option<&str>| {
            let mut builder = Request::builder()
                .method("GET")
                .uri("http://example.test/socket")
                .header("upgrade", "websocket")
                .header("connection", "Upgrade")
                .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==");
            if let Some(version) = version {
                builder = builder.header("sec-websocket-version", version);
            }
            let req = builder.body(Body::empty()).unwrap();
            is_websocket_upgrade(&req)
        };

        assert!(is_upgrade(Some("13")));
        assert!(!is_upgrade(None));
        assert!(!is_upgrade(Some("12")));
        assert!(!is_upgrade(Some("13, 8")));
    }

    #[test]
    fn policy_generations_change_only_for_the_updated_scope() {
        let mut policy = HttpsInterceptPolicy::default();
        policy.update(true, true);
        let local = policy.session_for(ClientScope::Local).unwrap();
        let lan = policy.session_for(ClientScope::Lan).unwrap();

        let unchanged = policy;
        policy.update(true, true);
        assert_eq!(policy, unchanged);
        assert!(policy.matches(local));
        assert!(policy.matches(lan));

        policy.update(true, false);
        assert!(policy.matches(local));
        assert!(!policy.matches(lan));
    }

    #[test]
    fn disable_then_reenable_does_not_revalidate_old_sessions() {
        let mut policy = HttpsInterceptPolicy::default();
        policy.update(false, true);
        let old_lan = policy.session_for(ClientScope::Lan).unwrap();

        policy.update(false, false);
        assert!(!policy.matches(old_lan));
        policy.update(false, true);
        assert!(!policy.matches(old_lan));
        assert!(policy.matches(policy.session_for(ClientScope::Lan).unwrap()));
    }

    #[tokio::test]
    async fn policy_receiver_wakes_when_its_scope_is_invalidated() {
        let mut policy = HttpsInterceptPolicy::default();
        policy.update(false, true);
        let session = policy.session_for(ClientScope::Lan).unwrap();
        let (sender, mut receiver) = watch::channel(policy);

        let waiter = tokio::spawn(async move {
            wait_for_mitm_invalidation(session, &mut receiver).await;
        });
        sender.send_modify(|policy| policy.update(false, false));

        timeout(Duration::from_millis(250), waiter)
            .await
            .expect("LAN policy invalidation should wake existing sessions")
            .expect("invalidation waiter should not panic");
    }

    /// The handshake GUID must produce the canonical `Sec-WebSocket-Accept`
    /// values from RFC 6455 §1.3 and the Wikipedia example. A single wrong byte
    /// here makes the proxy's computed accept disagree with every compliant peer,
    /// so the client rejects our 101 and we reject the upstream's — breaking all
    /// WebSocket interception. These vectors guard against that regression.
    fn ws_accept(key: &str) -> String {
        use base64::Engine;
        use sha1::{Digest, Sha1};
        let mut hasher = Sha1::new();
        hasher.update(key.as_bytes());
        hasher.update(WS_GUID);
        base64::engine::general_purpose::STANDARD.encode(hasher.finalize())
    }

    #[test]
    fn identity_content_encoding_is_treated_as_uncompressed() {
        assert!(has_identity_content_encoding(None));
        assert!(has_identity_content_encoding(Some("")));
        assert!(has_identity_content_encoding(Some(" Identity ")));
        assert!(!has_identity_content_encoding(Some("gzip")));
    }

    #[tokio::test]
    async fn interrupted_file_backed_media_is_discarded_and_marked_incomplete() {
        let _guard = media_capture::lock_test_state();
        let cache_dir = std::env::temp_dir().join(format!(
            "flow-capture-media-interrupted-test-{}",
            uuid::Uuid::new_v4()
        ));
        media_capture::clear();
        media_capture::configure(crate::MediaCaptureConfig {
            enabled: true,
            stream_to_disk: true,
            memory_limit_bytes: i64::try_from(5 * 1024 * 1024).unwrap(),
            cache_dir: cache_dir.to_string_lossy().into_owned(),
            max_file_bytes: i64::try_from(2 * 1024 * 1024 * 1024_u64).unwrap(),
            max_total_bytes: i64::try_from(5 * 1024 * 1024 * 1024_u64).unwrap(),
        })
        .unwrap();

        let source = Body::from(vec![0_u8; 5 * 1024 * 1024 + 1]);
        let (forwarded, done) = tee_body(
            source,
            TokioInstant::now() + Duration::from_secs(5),
            Some(media_capture::policy()),
        );
        drop(forwarded);

        let captured = timeout(Duration::from_secs(2), done)
            .await
            .expect("interrupted media tee should finish")
            .expect("tee completion sender should remain available");
        assert!(captured.media_file_path.is_none());
        assert_eq!(captured.preview.len(), 5 * 1024 * 1024);
        assert!(captured.preview_truncated);
        assert!(std::fs::read_dir(&cache_dir)
            .expect("cache directory should exist")
            .next()
            .is_none());

        media_capture::clear();
        let _ = std::fs::remove_dir_all(cache_dir);
    }

    #[tokio::test]
    async fn tee_body_stops_when_the_forwarded_body_receiver_is_closed() {
        let (mut source_sender, source_body) = Body::channel();
        let (forwarded_body, done) = tee_body(
            source_body,
            TokioInstant::now() + Duration::from_secs(5),
            None,
        );
        drop(forwarded_body);

        source_sender
            .send_data(hyper::body::Bytes::from_static(b"first"))
            .await
            .expect("tee should read the first source chunk");

        let captured = timeout(Duration::from_millis(250), done)
            .await
            .expect("tee must stop immediately after the receiver closes")
            .expect("tee completion sender should remain available");
        assert_eq!(captured.size, 5);
        assert_eq!(captured.preview, b"first");
        assert!(!captured.preview_truncated);
        assert!(source_sender
            .send_data(hyper::body::Bytes::from_static(b"second"))
            .await
            .is_err());
    }

    #[test]
    fn body_preview_preserves_utf8_across_chunk_boundaries() {
        let mut preview = CapturedBodyPreview::new();
        let bytes = "café".as_bytes();
        preview.observe(&bytes[..2]);
        preview.observe(&bytes[2..4]);
        preview.observe(&bytes[4..]);

        let stored = preview.into_storage(Some("application/json; charset=utf-8"), false);
        assert_eq!(stored.body.as_deref(), Some("café"));
        assert_eq!(stored.size, bytes.len() as i64);
        assert!(!stored.truncated);
        assert_eq!(stored.encoding, "utf8");
    }

    #[test]
    fn gzip_response_preview_is_decoded_before_text_classification() {
        use flate2::write::GzEncoder;
        use flate2::Compression;
        use std::io::Write;

        let json = br#"{"ok":true,"message":"decoded"}"#;
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(json).unwrap();
        let compressed = encoder.finish().unwrap();

        let mut preview = CapturedBodyPreview::new();
        preview.observe(&compressed);
        let stored = preview
            .decode_content_encoding(Some("gzip"))
            .into_storage(Some("application/json"), false);

        assert_eq!(stored.body.as_deref(), std::str::from_utf8(json).ok());
        assert_eq!(stored.size, compressed.len() as i64);
        assert_eq!(stored.encoding, "utf8");
        assert!(!stored.truncated);
    }

    #[test]
    fn decoded_gzip_preview_truncation_preserves_compressed_wire_size() {
        use flate2::write::GzEncoder;
        use flate2::Compression;
        use std::io::Write;

        let json = vec![b'a'; MAX_CAPTURE_BODY + 1024];
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&json).unwrap();
        let compressed = encoder.finish().unwrap();

        let mut preview = CapturedBodyPreview::new();
        preview.observe(&compressed);
        let stored = preview
            .decode_content_encoding(Some("gzip"))
            .into_storage(Some("application/json"), false);

        assert_eq!(stored.size, compressed.len() as i64);
        assert_eq!(
            stored.body.as_ref().map(String::len),
            Some(MAX_CAPTURE_BODY)
        );
        assert_eq!(stored.encoding, "utf8");
        assert!(stored.truncated);
    }

    #[test]
    fn invalid_gzip_response_preview_falls_back_to_raw_binary() {
        let mut preview = CapturedBodyPreview::new();
        preview.observe(&[0x1f, 0x8b, 0x08, 0x00, 0xff]);

        let stored = preview
            .decode_content_encoding(Some("gzip"))
            .into_storage(Some("application/json"), false);

        assert!(stored.body.is_none());
        assert_eq!(stored.encoding, "binary");
        assert_eq!(stored.size, 5);
    }

    #[test]
    fn body_preview_classifies_binary_without_copying_payload_to_js() {
        let mut preview = CapturedBodyPreview::new();
        preview.observe(&[0xff, 0x00, 0x01]);

        let stored = preview.into_storage(Some("application/octet-stream"), false);
        assert!(stored.body.is_none());
        assert_eq!(stored.size, 3);
        assert!(!stored.truncated);
        assert_eq!(stored.encoding, "binary");
    }

    #[test]
    fn body_preview_retains_previewable_binary_as_base64() {
        use base64::Engine;

        let bytes = [0xff, 0x00, 0x01, 0x02];
        let mut preview = CapturedBodyPreview::new();
        preview.observe(&bytes);

        let stored = preview.into_storage(Some("image/png"), true);
        assert_eq!(stored.encoding, "base64");
        assert_eq!(stored.size, bytes.len() as i64);
        assert!(!stored.truncated);
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(stored.body.expect("media body should be retained"))
            .expect("stored media body should be valid base64");
        assert_eq!(decoded, bytes);
    }

    #[test]
    fn media_retention_without_content_type_does_not_misclassify_ascii_bytes_as_text() {
        let mut preview = CapturedBodyPreview::new();
        preview.observe(b"ID3-media-bytes");

        let stored = preview.into_storage(None, true);
        assert_eq!(stored.encoding, "base64");
        assert!(stored.body.is_some());
    }

    #[test]
    fn previewable_media_uses_mime_then_url_extension() {
        assert!(is_previewable_media(
            Some("video/mp4; codecs=avc1"),
            "https://x.test/file"
        ));
        assert!(is_previewable_media(
            Some("application/octet-stream"),
            "https://x.test/assets/photo.avif?token=1"
        ));
        assert!(!is_previewable_media(
            Some("application/octet-stream"),
            "https://x.test/archive.zip"
        ));
    }

    #[test]
    fn body_preview_without_content_type_requires_utf8_and_no_nul() {
        let mut text = CapturedBodyPreview::new();
        text.observe(b"plain text");
        assert_eq!(
            text.into_storage(None, false).body.as_deref(),
            Some("plain text")
        );

        let mut binary = CapturedBodyPreview::new();
        binary.observe(b"text\0suffix");
        let stored = binary.into_storage(None, false);
        assert!(stored.body.is_none());
        assert_eq!(stored.encoding, "binary");
    }

    #[test]
    fn body_preview_truncation_drops_incomplete_utf8_suffix() {
        let mut preview = CapturedBodyPreview::new();
        preview.observe(&vec![b'a'; MAX_CAPTURE_BODY - 1]);
        preview.observe("—".as_bytes());

        let stored = preview.into_storage(Some("text/plain"), false);
        assert_eq!(
            stored.body.as_ref().map(String::len),
            Some(MAX_CAPTURE_BODY - 1)
        );
        assert_eq!(stored.size, (MAX_CAPTURE_BODY + 2) as i64);
        assert!(stored.truncated);
        assert_eq!(stored.encoding, "utf8");
    }

    #[tokio::test]
    async fn bounded_ws_header_reader_rejects_oversized_line() {
        let bytes = vec![b'a'; MAX_WS_HEADER_LINE_BYTES + 1];
        let mut reader = BufReader::new(bytes.as_slice());
        let mut total = 0;
        let result = read_bounded_ws_header_line(
            &mut reader,
            TokioInstant::now() + Duration::from_secs(1),
            &mut total,
        )
        .await;

        assert!(result.unwrap_err().contains("exceeds 8 KiB"));
    }

    #[test]
    fn ws_guid_matches_rfc6455_accept_vectors() {
        // RFC 6455 §1.3 example.
        assert_eq!(
            ws_accept("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
        // Wikipedia "Writing WebSocket servers" example.
        assert_eq!(
            ws_accept("x3JJHMbDL1EzLkh9GBhXDw=="),
            "HSmrc0sMlYUkAGmm5OPpG2HaGWk="
        );
    }

    #[test]
    fn connect_protocol_sniffer_accepts_only_plain_http_get_prefixes() {
        assert!(is_http_get_prefix(b"G"));
        assert!(is_http_get_prefix(b"GE"));
        assert!(is_http_get_prefix(b"GET"));
        assert!(is_http_get_prefix(b"GET "));

        assert!(!is_http_get_prefix(b""));
        assert!(!is_http_get_prefix(b"POST"));
        assert!(!is_http_get_prefix(&[0x16, 0x03, 0x01, 0x00]));
        assert!(!is_http_get_prefix(b"GZIP"));
    }

    #[test]
    fn split_host_port_parses_explicit_port() {
        assert_eq!(
            split_host_port("example.com:8443", 443),
            ("example.com".into(), 8443)
        );
    }

    #[test]
    fn split_host_port_uses_default_when_missing() {
        assert_eq!(
            split_host_port("example.com", 443),
            ("example.com".into(), 443)
        );
    }

    #[test]
    fn split_host_port_falls_back_on_bad_port() {
        assert_eq!(
            split_host_port("example.com:abc", 443),
            ("example.com".into(), 443)
        );
    }

    #[test]
    fn split_host_port_handles_ipv6_literals() {
        // Bracketed with explicit port: brackets stripped, port parsed.
        assert_eq!(
            split_host_port("[2606:4700::1]:8443", 443),
            ("2606:4700::1".into(), 8443)
        );
        // Bracketed without port: default port, brackets stripped.
        assert_eq!(split_host_port("[::1]", 443), ("::1".into(), 443));
        // Bare IPv6 (no brackets): no port suffix, host kept intact.
        assert_eq!(
            split_host_port("2606:4700::1", 443),
            ("2606:4700::1".into(), 443)
        );
    }

    #[test]
    fn hop_by_hop_headers_are_detected_case_insensitively() {
        assert!(is_hop_by_hop("Connection"));
        assert!(is_hop_by_hop("transfer-encoding"));
        assert!(is_hop_by_hop("Proxy-Authorization"));
        assert!(!is_hop_by_hop("content-type"));
        assert!(!is_hop_by_hop("authorization"));
    }

    #[test]
    fn fixed_length_request_preserves_content_length() {
        let mut source = HeaderMap::new();
        source.insert(HOST, HeaderValue::from_static("old.example"));
        source.insert(CONTENT_LENGTH, HeaderValue::from_static("7"));
        source.insert("x-signature", HeaderValue::from_static("signed-value"));
        let mut destination = HeaderMap::new();

        copy_request_headers(
            &source,
            &mut destination,
            Scheme::Https,
            "api.example.com",
            443,
        );

        assert_eq!(destination.get(HOST).unwrap(), "api.example.com");
        assert_eq!(destination.get(CONTENT_LENGTH).unwrap(), "7");
        assert_eq!(destination.get("x-signature").unwrap(), "signed-value");
    }

    #[test]
    fn chunked_request_drops_transfer_encoding_and_conflicting_content_length() {
        let mut source = HeaderMap::new();
        source.insert(TRANSFER_ENCODING, HeaderValue::from_static("chunked"));
        source.insert(CONTENT_LENGTH, HeaderValue::from_static("7"));
        let mut destination = HeaderMap::new();

        copy_request_headers(
            &source,
            &mut destination,
            Scheme::Https,
            "api.example.com",
            443,
        );

        assert!(!destination.contains_key(TRANSFER_ENCODING));
        assert!(!destination.contains_key(CONTENT_LENGTH));
    }

    #[test]
    fn fixed_length_response_preserves_content_length() {
        let mut source = HeaderMap::new();
        source.insert(CONTENT_LENGTH, HeaderValue::from_static("42"));
        let mut destination = HeaderMap::new();

        copy_response_headers(&source, &mut destination);

        assert_eq!(destination.get(CONTENT_LENGTH).unwrap(), "42");
    }

    #[test]
    fn authority_label_omits_default_port() {
        assert_eq!(
            authority_label(Scheme::Https, "example.com", 443),
            "example.com"
        );
        assert_eq!(
            authority_label(Scheme::Http, "example.com", 80),
            "example.com"
        );
        assert_eq!(
            authority_label(Scheme::Https, "example.com", 8443),
            "example.com:8443"
        );
    }

    #[test]
    fn set_cookie_joins_with_newline_not_comma() {
        // Set-Cookie must be newline-joined so the renderer can recover each
        // cookie, and so commas inside Expires attributes are not corrupted.
        let mut headers = HeaderMap::new();
        headers.append("set-cookie", HeaderValue::from_static("a=1; Path=/"));
        headers.append(
            "set-cookie",
            HeaderValue::from_static("b=2; Expires=Wed, 09 Jun 2027 10:18:14 GMT"),
        );
        let map = headers_to_map(&headers);
        assert_eq!(
            map.get("set-cookie").map(String::as_str),
            Some("a=1; Path=/\nb=2; Expires=Wed, 09 Jun 2027 10:18:14 GMT")
        );
    }

    #[test]
    fn other_repeated_headers_combine_with_comma() {
        let mut headers = HeaderMap::new();
        headers.append("via", HeaderValue::from_static("1.1 a"));
        headers.append("via", HeaderValue::from_static("1.1 b"));
        let map = headers_to_map(&headers);
        assert_eq!(map.get("via").map(String::as_str), Some("1.1 a, 1.1 b"));
    }

    #[test]
    fn repeated_header_with_empty_first_value_folds_not_overwrites() {
        // When the first occurrence is empty, the second value must still be
        // folded in — an is_empty() check would overwrite and drop a value.
        let mut headers = HeaderMap::new();
        headers.append("set-cookie", HeaderValue::from_static(""));
        headers.append("set-cookie", HeaderValue::from_static("session=abc"));
        let map = headers_to_map(&headers);
        assert_eq!(
            map.get("set-cookie").map(String::as_str),
            Some("\nsession=abc")
        );

        let mut headers = HeaderMap::new();
        headers.append("x-foo", HeaderValue::from_static(""));
        headers.append("x-foo", HeaderValue::from_static("bar"));
        let map = headers_to_map(&headers);
        assert_eq!(map.get("x-foo").map(String::as_str), Some(", bar"));
    }

    // --- MessageAssembler (frame reassembly state machine) -------------------

    /// permessage-deflate-encode `data`: raw DEFLATE + sync flush, trailing
    /// `00 00 FF FF` stripped (the inflater re-adds it).
    fn deflate_once(data: &[u8]) -> Vec<u8> {
        use flate2::{Compress, Compression, FlushCompress};
        let mut compress = Compress::new(Compression::default(), false);
        let mut out = Vec::new();
        out.reserve(data.len() + 64);
        compress
            .compress_vec(data, &mut out, FlushCompress::None)
            .unwrap();
        compress
            .compress_vec(&[], &mut out, FlushCompress::Sync)
            .unwrap();
        let len = out.len();
        if len >= 4 && out[len - 4..] == [0x00, 0x00, 0xff, 0xff] {
            out.truncate(len - 4);
        }
        out
    }

    #[test]
    fn assembler_emits_single_unfragmented_text_frame() {
        let mut a = MessageAssembler::new(false);
        let out = a.push(OpCode::Text, b"hello".to_vec(), false, true);
        assert_eq!(out, vec![(OpCode::Text, b"hello".to_vec())]);
    }

    #[test]
    fn assembler_reassembles_uncompressed_fragmented_message() {
        let mut a = MessageAssembler::new(true); // deflate negotiated but this msg isn't compressed
        assert!(a
            .push(OpCode::Text, b"Hel".to_vec(), false, false)
            .is_empty());
        let out = a.push(OpCode::Continuation, b"lo".to_vec(), false, true);
        // One logical message, not a text frame + a stray "continuation".
        assert_eq!(out, vec![(OpCode::Text, b"Hello".to_vec())]);
    }

    #[test]
    fn assembler_inflates_compressed_message() {
        let mut a = MessageAssembler::new(true);
        let compressed = deflate_once(b"compressed payload body");
        let out = a.push(OpCode::Text, compressed, true, true);
        assert_eq!(
            out,
            vec![(OpCode::Text, b"compressed payload body".to_vec())]
        );
    }

    #[test]
    fn assembler_flushes_stale_message_when_a_new_one_interrupts() {
        let mut a = MessageAssembler::new(false);
        // Start a fragmented message but never send its FIN...
        assert!(a
            .push(OpCode::Text, b"Hel".to_vec(), false, false)
            .is_empty());
        // ...then a brand new complete message arrives. Both surface, oldest first.
        let out = a.push(OpCode::Binary, b"new".to_vec(), false, true);
        assert_eq!(
            out,
            vec![
                (OpCode::Text, b"Hel".to_vec()),
                (OpCode::Binary, b"new".to_vec())
            ]
        );
    }

    #[test]
    fn assembler_drops_stray_continuation() {
        let mut a = MessageAssembler::new(false);
        let out = a.push(OpCode::Continuation, b"orphan".to_vec(), false, true);
        assert!(out.is_empty());
    }

    #[test]
    fn assembler_flush_emits_in_progress_message_on_close() {
        let mut a = MessageAssembler::new(false);
        assert!(a
            .push(OpCode::Text, b"partial".to_vec(), false, false)
            .is_empty());
        // A Close arrives mid-message; flush surfaces what was accumulated.
        assert_eq!(a.flush(), Some((OpCode::Text, b"partial".to_vec())));
        // Idempotent: nothing left after flushing.
        assert_eq!(a.flush(), None);
    }

    #[test]
    fn assembler_does_not_buffer_oversized_single_frame() {
        let mut a = MessageAssembler::new(false);
        let huge = vec![0u8; MAX_WS_MESSAGE_BYTES + 1];
        // Oversized frame is relayed elsewhere but not surfaced for display.
        assert!(a.push(OpCode::Binary, huge, false, true).is_empty());
        // State stays clean for the next message.
        let out = a.push(OpCode::Text, b"ok".to_vec(), false, true);
        assert_eq!(out, vec![(OpCode::Text, b"ok".to_vec())]);
    }
}
