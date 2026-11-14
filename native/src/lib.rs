use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ErrorStrategy, ThreadsafeFunction};
use napi::JsFunction;
use napi_derive::napi;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::SocketAddr;
use tokio::net::TcpListener;

mod ca;
mod capture;
mod events;
mod media_capture;
mod proxy;
mod websocket;

pub use events::WsEvent;

/// Captured network packet structure
#[derive(Serialize, Deserialize, Clone, Debug)]
#[napi(object)]
pub struct CapturedPacket {
    pub id: String,
    pub timestamp: f64,
    pub method: String,
    pub url: String,
    pub status_code: Option<u16>,
    pub request_headers: HashMap<String, String>,
    pub response_headers: Option<HashMap<String, String>>,
    pub request_body: Option<String>,
    pub response_body: Option<String>,
    pub request_body_size: Option<i64>,
    pub response_body_size: Option<i64>,
    pub request_body_truncated: Option<bool>,
    pub response_body_truncated: Option<bool>,
    pub request_body_encoding: Option<String>,
    pub response_body_encoding: Option<String>,
    /// Main-process-only temporary media file. Never expose this path to Renderer.
    pub response_body_file_path: Option<String>,
    pub response_body_file_error: Option<String>,
    pub duration: f64, // milliseconds

    // WebSocket support fields (optional, backward compatible)
    pub protocol_type: Option<String>, // "http", "https", "websocket"
    pub websocket_frames: Option<Vec<WebSocketFrame>>, // Only for WebSocket connections

    /// Source IP of the originating client (one LAN IP per device on a typical
    /// network). Used by the UI to group captured traffic by device. `None` when
    /// the source could not be determined.
    pub client_ip: Option<String>,

    /// Per-phase timing breakdown (DNS / TCP / TLS / TTFB / download), in
    /// milliseconds. `None` for WebSocket connections and any packet captured
    /// before timing instrumentation existed (backward compatible).
    pub timing: Option<RequestTiming>,
}

/// Per-phase request timing, all values in milliseconds. Mirrors the phases the
/// renderer waterfall draws (Chrome DevTools order: DNS → connect → TLS →
/// waiting/TTFB → download). A phase that did not occur is `0.0` (e.g. `tls_ms`
/// for plain HTTP).
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[napi(object)]
pub struct RequestTiming {
    pub dns_ms: f64,      // DNS resolution
    pub connect_ms: f64,  // TCP connect (the successful attempt)
    pub tls_ms: f64,      // TLS handshake (0 for plain HTTP)
    pub ttfb_ms: f64,     // request sent → response headers received (incl. hyper handshake)
    pub download_ms: f64, // reading the response body
}

/// WebSocket frame structure
#[derive(Serialize, Deserialize, Clone, Debug)]
#[napi(object)]
pub struct WebSocketFrame {
    pub id: String,
    pub timestamp: f64,
    pub opcode: String, // "text", "binary", "close", "ping", "pong"
    pub is_from_client: bool,
    pub payload: Option<String>, // Base64 encoded for binary, plain UTF-8 for text
    pub payload_size: u32,       // Use u32 instead of usize for NAPI compatibility
    pub payload_truncated: Option<bool>,
    pub is_final: bool, // Whether this is the final frame of a message (for fragmentation)
}

/// Proxy status information
#[derive(Serialize, Deserialize, Clone, Debug)]
#[napi(object)]
pub struct ProxyStatus {
    pub is_running: bool,
    pub port: u16,
    pub captured_count: u32,
}

/// A batch of newly-captured packets plus the updated cursor. The JS layer
/// passes `total` back on the next poll to fetch only what arrived since.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[napi(object)]
pub struct PacketBatch {
    pub packets: Vec<CapturedPacket>,
    // i64 (mapped to a JS `number` by napi-rs) so the monotonic cursor cannot
    // wrap and stall ingestion the way a u32 would; see capture::total_captured.
    pub total: i64,
}

/// Capture degradation counters surfaced to the main process.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[napi(object)]
pub struct CaptureStats {
    pub packets_dropped: i64,
    pub bytes_dropped: i64,
    pub ws_events_dropped: i64,
    pub overloaded_connections: i64,
}

#[derive(Clone, Debug)]
#[napi(object)]
pub struct MediaCaptureConfig {
    pub enabled: bool,
    pub stream_to_disk: bool,
    pub memory_limit_bytes: i64,
    pub cache_dir: String,
    pub max_file_bytes: i64,
    pub max_total_bytes: i64,
}

#[napi]
pub async fn configure_media_capture(config: MediaCaptureConfig) -> Result<()> {
    media_capture::configure(config).map_err(|error| Error::new(Status::InvalidArg, error))
}

#[derive(Clone, Debug)]
#[napi(object)]
pub struct MediaCacheReservation {
    pub generation: i64,
    pub bytes: i64,
}

#[napi]
pub fn reserve_media_cache(bytes: i64) -> Option<MediaCacheReservation> {
    let bytes = u64::try_from(bytes).ok().filter(|value| *value > 0)?;
    let reservation = media_capture::reserve_current(bytes)?;
    let generation = match i64::try_from(reservation.generation) {
        Ok(value) => value,
        Err(_) => {
            media_capture::release(reservation.generation, reservation.bytes);
            return None;
        }
    };
    let bytes = match i64::try_from(reservation.bytes) {
        Ok(value) => value,
        Err(_) => {
            media_capture::release(reservation.generation, reservation.bytes);
            return None;
        }
    };
    Some(MediaCacheReservation { generation, bytes })
}

#[napi]
pub fn release_media_cache(reservation: MediaCacheReservation) {
    let Ok(generation) = u64::try_from(reservation.generation) else {
        return;
    };
    let Ok(bytes) = u64::try_from(reservation.bytes) else {
        return;
    };
    media_capture::release(generation, bytes);
}

#[napi]
pub async fn clear_media_cache() {
    media_capture::clear();
}

/// Start the HTTP/HTTPS proxy on the specified port.
///
/// `allow_lan` controls the bind address. When `false` (the default the JS layer
/// passes unless the user opts in) the proxy binds to `127.0.0.1` and is reachable
/// only from this machine. When `true` it binds to `0.0.0.0` so other devices on
/// the LAN (e.g. an iPhone) can route through it — at the cost of being an
/// unauthenticated open/MITM proxy for every host that can reach this port.
#[napi]
pub async fn start_proxy(port: u16, allow_lan: bool) -> Result<()> {
    // Claim the running flag atomically with the not-running check so two
    // concurrent starts cannot both pass a check-then-set race (which would
    // overwrite listener state and leak one accept loop). Every failure path
    // below rolls the claim back.
    if !capture::try_claim_proxy_start() {
        return Err(Error::new(
            Status::GenericFailure,
            "Proxy is already running",
        ));
    }

    let startup = async {
        // Prepare the CA used for HTTPS interception.
        ca::ensure_ca().map_err(|e| Error::new(Status::GenericFailure, e))?;

        // Secure by default: bind to loopback unless the user explicitly enabled
        // LAN access. Exposing the MITM proxy to all interfaces turns it into an
        // open proxy that anyone on the network can use to pivot/intercept.
        let host = if allow_lan { "0.0.0.0" } else { "127.0.0.1" };
        let addr: SocketAddr = format!("{host}:{port}")
            .parse()
            .map_err(|e| Error::new(Status::GenericFailure, format!("Invalid address: {e}")))?;

        let listener = TcpListener::bind(addr).await.map_err(|e| {
            Error::new(
                Status::GenericFailure,
                format!("Failed to bind to port {port}: {e}"),
            )
        })?;

        let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
        let handle = tokio::spawn(proxy::run_accept_loop(listener, shutdown_rx));
        Ok::<_, Error>((handle, shutdown_tx))
    };

    let (handle, shutdown_tx) = match startup.await {
        Ok(parts) => parts,
        Err(error) => {
            capture::release_proxy_start_claim();
            return Err(error);
        }
    };

    let mut state = capture::lock_state();
    if !state.is_running {
        // `stop_proxy` ran while startup was in flight and already marked the
        // proxy stopped; honour it instead of installing listener state for a
        // listener nobody can shut down.
        drop(state);
        handle.abort();
        return Err(Error::new(
            Status::GenericFailure,
            "Proxy start was interrupted by a stop request",
        ));
    }
    state.port = port;
    state.listener_handle = Some(handle);
    state.shutdown = Some(shutdown_tx);
    Ok(())
}

/// Stop the proxy server.
#[napi]
pub async fn stop_proxy() -> Result<()> {
    let mut state = capture::lock_state();
    if !state.is_running {
        return Err(Error::new(Status::GenericFailure, "Proxy is not running"));
    }

    if let Some(tx) = state.shutdown.take() {
        let _ = tx.send(true);
    }
    if let Some(handle) = state.listener_handle.take() {
        handle.abort();
    }
    state.is_running = false;
    state.port = 0;
    Ok(())
}

/// Ensure the local interception CA exists and return its public certificate path.
///
/// This is intentionally separate from `start_proxy` so the desktop certificate
/// setup flow can prepare and trust the CA before routing local HTTPS traffic.
#[napi]
pub async fn prepare_ca() -> Result<String> {
    ca::ensure_ca().map_err(|e| Error::new(Status::GenericFailure, e))?;
    ca::ca_cert_path()
        .map(|path| path.to_string_lossy().into_owned())
        .ok_or_else(|| {
            Error::new(
                Status::GenericFailure,
                "cannot determine CA certificate path",
            )
        })
}

/// Get a snapshot of all captured packets (with bodies).
///
/// Filtering is performed in the main process, so this returns the full retained
/// set. Used only by the legacy JS poller fallback on builds without
/// `get_new_packets`.
#[napi]
pub fn get_captured_packets() -> Vec<CapturedPacket> {
    capture::get_packets()
}

/// Get packets captured since the given cursor (a `total` from a prior call).
///
/// Returns only the new packets plus the updated cursor, so the JS poller copies
/// O(new) data per tick instead of the entire ring buffer — and keeps delivering
/// packets after the buffer fills (the cursor is the monotonic capture count, not
/// the buffer length). Pass `0` to read from the beginning of the retained set.
#[napi]
pub fn get_new_packets(since: i64) -> PacketBatch {
    let (packets, total) = capture::get_new_packets(since);
    PacketBatch { packets, total }
}

/// Clear all captured packets.
#[napi]
pub fn clear_packets() {
    capture::clear();
}

/// Get current proxy status.
#[napi]
pub fn get_proxy_status() -> ProxyStatus {
    capture::status()
}

/// Get cumulative capture degradation counters for the current process.
#[napi]
pub fn get_capture_stats() -> CaptureStats {
    capture::stats()
}

/// Configure HTTPS interception (MITM) for local and LAN proxy clients.
///
/// When disabled, HTTPS CONNECT tunnels are piped through transparently —
/// the client's existing certificates are validated against the real server, so
/// no CA installation is required. HTTP traffic is always captured regardless
/// of this setting.
#[napi]
pub fn set_https_intercept(local_enabled: bool, lan_enabled: bool) {
    proxy::set_https_intercept(local_enabled, lan_enabled);
}

/// Enable or disable WebSocket interception. When disabled, WebSocket upgrades
/// are proxied as ordinary requests and no frame-level relay/capture happens —
/// this is the native half of the `WEBSOCKET_ENABLED` feature flag.
#[napi]
pub fn set_websocket_intercept(enabled: bool) {
    proxy::set_websocket_intercept(enabled);
}

/// Register a JS listener for WebSocket events (open / frame / close).
///
/// Events enter a bounded async queue from Tokio worker tasks, then a dedicated
/// bridge thread invokes the callback via a ThreadsafeFunction. The callback
/// uses the CalleeHandled (Node-style) signature `(error, event)`: `error` is
/// null on success, or the delivery error otherwise. Registering again replaces
/// the previous listener.
#[napi]
pub fn register_ws_listener(callback: JsFunction) -> Result<()> {
    let tsfn: ThreadsafeFunction<WsEvent, ErrorStrategy::CalleeHandled> = callback
        .create_threadsafe_function(events::WS_EVENT_TSFN_QUEUE_SIZE, |ctx| Ok(vec![ctx.value]))?;
    events::set_ws_sink(tsfn);
    Ok(())
}

/// Return the on-disk path of the CA certificate the user should trust, if it
/// has been generated. Useful for the certificate installation UI.
#[napi]
pub fn get_ca_cert_path() -> Option<String> {
    let path = ca::ca_cert_path()?;
    if path.exists() {
        path.to_str().map(|s| s.to_string())
    } else {
        None
    }
}
