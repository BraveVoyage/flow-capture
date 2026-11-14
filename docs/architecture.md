# Flow Capture — Architecture

## Overview

Flow Capture is a cross-platform HTTP/HTTPS/WebSocket capture and inspection tool
(Charles/Fiddler-style) built with **Electron + TypeScript + Rust**. The capture
engine is a native Rust addon; the desktop shell and UI are TypeScript. The UI is
modeled on Chrome DevTools' Network panel, with a signature feature of **grouping
captured traffic by device** (one source IP per LAN device) and by app.

> This document is the design reference. When it disagrees with the code, the code
> wins — keep this file updated alongside behavioral changes. Agent execution rules
> live in [`../AGENTS.md`](../AGENTS.md); task-oriented maintenance guidance lives in
> [`ai/knowledge-base.md`](ai/knowledge-base.md).

## System Architecture

```
┌──────────────────────────────────────────────────────────────────────┐
│                          Electron Application                          │
│                                                                        │
│  ┌───────────────────────┐   contextBridge    ┌────────────────────┐  │
│  │   Renderer (Vanilla    │  window.api.proxy  │   Main Process      │ │
│  │   TypeScript, no fwk)   │◄──────────────────►│   (TypeScript)      │ │
│  │                         │ window.api.*       │                     │ │
│  │ • AppHeader / FilterBar │                    │ • ProxyManager      │ │
│  │ • PacketList (virtual)  │  ── IPC invoke ──► │ • PacketStore (LRU) │ │
│  │ • PacketDetail (tabs)   │  ◄─ IPC events ──  │ • IPC handlers      │ │
│  │ • SettingsPanel /       │                    │ • LogManager        │ │
│  │   CertWizard / MCP      │                    │ • McpManager        │ │
│  │                         │                    │ • system-proxy      │ │
│  │ • device-store /        │                    │ • settings / flags  │ │
│  │   classify / resource   │                    │ • LAN onboarding    │ │
│  │                         │                    └────┬────┬──────────┘ │
│  └───────────────────────┘                          N-API │    │ fork    │
│                                                  ┌──────────┐ ┌────────────────┐│
│                                                  │ Native   │ │ Utility process││
│                                                  │ addon    │ │ Body Processor ││
│                                                  │ (Rust)   │ │ (Node VM)      ││
│                                                  └──────────┘ └────────────────┘│
└──────────────────────────────────────────────────────────────────────┘
```

Three languages and four primary architectural layers are involved: Native capture →
Main coordination/storage → Preload bridge → Renderer presentation. A separate Electron
utility process executes user-authored display transformations. Capture data flows
bottom-up, while control calls flow back through the typed preload/IPC boundary. A separate
read-only MCP path serves Main/history data directly to local HTTP or stdio clients.

---

## 1. Native addon (Rust)

**Location**: `native/src/`. Compiled with **napi-rs** to a `.node` binary. Built
separately via `npm run build:native`; the products (`flow_capture_proxy.*.node`,
`index.js`, `index.d.ts`) are copied into `native/npm/`, which the main process
loads at runtime. `napi-rs` maps `snake_case` Rust fields to `camelCase` in JS.

| File           | Responsibility                                                                                                                            |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `lib.rs`       | napi export surface + shared structs (`CapturedPacket`, `RequestTiming`, `WebSocketFrame`, `ProxyStatus`, `PacketBatch`, `CaptureStats`). |
| `proxy.rs`     | Proxy engine (~1.5k lines): HTTP proxying, HTTPS MITM, WebSocket tunneling, per-phase timing, runtime intercept toggles.                  |
| `ca.rs`        | CA + per-host leaf certificate generation (rcgen) and the rustls server/client configs.                                                   |
| `capture.rs`   | Global proxy state + captured-packet ring buffer with a monotonic cursor.                                                                 |
| `websocket.rs` | RFC 6455 frame parser (relay-first: exact on-wire bytes preserved).                                                                       |
| `events.rs`    | WebSocket event sink → JS `ThreadsafeFunction`.                                                                                           |

### Exported functions (`lib.rs`)

- `start_proxy(port, allowLan)` / `stop_proxy()` — lifecycle. `allowLan` decides
  bind address (`127.0.0.1` vs `0.0.0.0`).
- `get_proxy_status()` → `{ isRunning, port, capturedCount }`.
- `get_new_packets(since)` → `{ packets, total }` — **incremental** pull since a
  cursor. This is the primary poll path (see Data Flow). `since = 0` reads from the
  start of the retained set.
- `get_captured_packets()` — full snapshot; **legacy fallback** only, used when a
  native build lacks `get_new_packets`.
- `clear_packets()` — clears storage and resets the cursor.
- `get_capture_stats()` → cumulative packet/body/WS-event/connection-overload
  degradation counters for the process.
- `set_https_intercept(local_enabled, lan_enabled)` / `set_websocket_intercept(enabled)` —
  runtime interception policies. HTTPS/WSS MITM is selected by the proxy client's
  source IP: loopback uses the local policy and every non-loopback address uses the
  LAN policy.
- `register_ws_listener(cb)` — installs a `ThreadsafeFunction` for WS
  `open` / `frame` / `close` delivery. Tokio producers first await a bounded async
  bridge; a dedicated OS thread performs the potentially blocking napi enqueue.
- `get_ca_cert_path()` → path of the CA the user should trust, or `null` if not
  yet generated.
- `prepare_ca()` — idempotently creates/loads the interception CA and returns its
  public certificate path without starting the proxy listener. Certificate setup
  can therefore happen before local traffic is routed through the proxy.

### Proxy engine (`proxy.rs`)

- **Plain HTTP**: proxied with full hyper parsing (chunked encoding,
  content-length, binary bodies, keep-alive). Request and response bodies are
  streamed end-to-end; capture is a bounded side channel, never a prerequisite for
  forwarding. Fixed-length messages preserve `Content-Length`; chunked messages
  are re-framed by Hyper without forwarding conflicting framing headers. Complete
  captured response previews with `Content-Encoding: gzip` or `deflate` are
  decoded only in the capture side channel before text/media classification;
  forwarded bytes and headers remain untouched. Invalid or capture-truncated
  compressed bodies fall back to the raw binary representation.
- **HTTPS `CONNECT`**:
  - After acknowledging CONNECT, the proxy briefly peeks (without consuming) for a
    plaintext `GET ` prefix. Some clients send `ws://` as a WebSocket Upgrade inside
    CONNECT rather than as an absolute-form proxy request; that path is parsed as
    HTTP with the CONNECT authority and enters the normal WebSocket relay.
  - Otherwise, when the matching local/LAN **MITM policy is on**, terminate the client with a
    per-host leaf cert, capture plaintext, and re-issue upstream over a **verified**
    TLS connection (upstream chain checked against Mozilla roots — interception does
    not weaken upstream verification).
  - When **MITM is off**, non-plaintext-HTTP CONNECT traffic is piped through
    transparently (`copy_bidirectional`); no CA install is required, but tunneled
    HTTPS/WSS contents are not visible. HTTP and plaintext WS remain capturable.
  - Local/LAN policy changes are generation-based and do not restart the listener.
    Turning a scope off immediately invalidates that scope's existing MITM
    keep-alive and WSS sessions; a rapid off/on does not revive old connections.
    HTTPS requests whose capture sidecar has not committed are discarded. Existing
    history remains, queued WSS open/frame events are discarded, and a WSS open
    already delivered to the UI receives one final close event. The other scope,
    plain HTTP, and plaintext `ws://` are unaffected.
- **WebSocket**: when interception is on, direct upgrades and plaintext upgrades
  nested inside CONNECT are relayed frame-by-frame; each
  frame is captured (its exact bytes forwarded, a tolerant unmasked/inflated view
  kept for display) and streamed to JS via the event sink. When off, upgrades are
  proxied as ordinary requests.
- **Body capture**: retain at most **5 MiB** of UTF-8 text per direction, preserving
  valid UTF-8 boundaries. Complete image responses are retained as Base64 (`base64`
  encoding). Complete audio/video responses use a configurable **5/10/20/50 MiB**
  in-memory threshold (default **5 MiB**, hard maximum **50 MiB**); when large-media
  streaming is enabled, responses above that threshold spill to a private session file
  instead of being copied through JS as Base64. Missing, empty and explicit case-insensitive
  `Content-Encoding: identity` are all treated as uncompressed. A file-backed response is
  published only after the body reaches normal EOF; cancellation, upstream errors and body
  timeouts delete the partial file and mark the preview incomplete. Native enforces a
  **2 GiB** per-file and **5 GiB** per-session hard cap. Other binary bodies retain only
  original size, `binary` encoding and truncation metadata.
- **WebSocket bounds**: wire relay remains complete within the existing frame/message
  protocol limits; JS payload previews are capped at **256 KiB** and carry
  `payloadTruncated`. Events enter a bounded 256-item Tokio mpsc bridge after the
  current frame is relayed. Producers asynchronously yield when it fills; a dedicated
  OS thread performs blocking delivery into a one-item ThreadsafeFunction queue, so
  backpressure cannot occupy Tokio runtime workers and non-blocking enqueue cannot
  silently drop lifecycle/frame events. Handshake headers are capped at 64 KiB, with
  8 KiB per line.
- **Timing**: per-request phases (DNS → TCP connect → TLS → TTFB → download) are
  measured natively and attached as `RequestTiming` (ms; a phase that did not occur
  is `0`). This is what the renderer waterfall draws. WebSocket packets carry no
  timing.
- **Concurrency and deadlines**: at most **1,024** active connections and **256**
  concurrent HTTP requests. Header/DNS reads are bounded at 10s, TLS/Hyper
  handshakes at 15s, TTFB/body-idle/client-backpressure at 30s, and a request has a
  10-minute total deadline. HTTP/CONNECT heads are capped at 64 KiB.
- **Upstream connection**: established via the module's `connect_upstream` helper,
  **not** a bare `TcpStream::connect`; this preserves bounded DNS/connect attempts and
  retry behavior.

### Certificates (`ca.rs`)

- CA private key written `0600` on Unix; CA uses `BasicConstraints::Constrained(0)`
  (cannot mint sub-CAs). CA material lives under `~/.flow-capture/`.
- rustls 0.23 / tokio-rustls 0.26 validate upstream chains against Mozilla
  `webpki-roots`; MITM only changes the client-facing certificate and never disables
  upstream verification. Two upstream TLS limitations follow: only the bundled
  `webpki-roots` set is trusted (system root stores are not loaded, so upstreams
  chained to enterprise or self-signed CAs fail the handshake), and the client
  config sets no ALPN protocols, so upstream connections speak HTTP/1.1 only —
  matching what the proxy itself implements.
- The persisted CA certificate and private key are checked for matching public
  keys before use. A mismatched legacy pair is quarantined with a
  `.mismatched-<uuid>` suffix and regenerated; client devices must install and trust
  the replacement CA.
- Per-host leaf certs are generated on demand with a 397-day lifetime plus a
  five-minute clock-skew backdate, `ServerAuth` EKU and `DigitalSignature` key usage
  for Apple client compatibility. They are LRU-cached (`MAX_LEAF_CACHE = 1024`);
  evicted hosts cheaply regenerate on next use.

### Capture store (`capture.rs`)

- `VecDeque<CapturedPacket>` ring buffer, hard caps of
  `MAX_NATIVE_PACKETS = 20_000` and `MAX_NATIVE_BODY_BYTES = 256 MiB`, with O(1)
  front eviction. Inline media previews count toward the native body budget using their
  Base64 string size; disk-backed audio/video previews keep only Main-private file metadata
  in the packet and are governed by the separate 2 GiB / 5 GiB disk caps. Omitted binary
  bodies consume metadata only. The JS layer keeps its own smaller store.
- `total_captured: i64` is a **monotonic count of every packet ever captured**, not
  the buffer length. It is the cursor for `get_new_packets`, so JS pulls stay
  `O(new)` and keep working after eviction. `i64` (not `u32`/`u64`) so it maps to a
  JS `number` and never wraps in practice.
- Evictions and overloaded event/connection paths increment cumulative degradation
  counters exposed through `get_capture_stats`; clearing packets intentionally does
  not erase these process-level health signals.
- State uses `OnceLock` + poison-recovering mutexes so a single failed task cannot
  crash the process.

---

## 2. Main process (TypeScript)

**Location**: `src/main/`.

### ProxyManager (`proxy/proxy-manager.ts`)

The orchestration hub between the native addon and the renderer.

- **Native loading**: dynamically `require()`s `native/npm/index.js` at a
  runtime-resolved path (CJS `require`, not `import`, because the path is resolved
  at runtime). The consumed surface is typed as `NativeProxyModule` with the
  incremental/WS methods marked optional for forward/backward compatibility.
- **Lifecycle**: proxy listener, local system-proxy routing, LAN exposure and
  HTTPS/WSS decryption are separate concerns. `startProxy(port, allowLan)` /
  `stopProxy()` control the listener; `captureLocalTraffic` decides whether the
  local OS proxy is configured; `allowLanAccess` decides loopback vs `0.0.0.0` and
  restarts a running listener when changed; `localHttpsIntercept` and
  `lanHttpsIntercept` are independent runtime MITM policies selected from the
  accepted connection's source IP. Changing either MITM policy does not restart
  the listener; disabling one scope invalidates its existing HTTPS/WSS MITM
  sessions without affecting the other scope or already-captured history.
- **LAN onboarding**: when LAN access is enabled and the proxy is running,
  `LanOnboardingServer` serves a short-lived, random-token HTTP setup URL on an
  ephemeral LAN port. The page exposes only the public CA as PEM, DER/CRT and an
  iOS `.mobileconfig`, plus the proxy endpoint and SHA-256 fingerprint. Failure to
  start this companion server is surfaced in status but does not stop capture.
- **Incremental polling**: prefers `getNewPackets(cursor)` (copies only new
  packets) and advances `packetCursor` by the returned `total`; falls back to
  `getCapturedPackets()` on older native builds.
- **Batching**: newly-captured packets accumulate in a buffer and flush to the
  renderer every **100ms**, cutting IPC/re-render volume. If no live renderer is
  attached, packets still enter PacketStore/logging but no unbounded IPC batch is
  accumulated.
- **Metadata / body split**: the batch pushed to the renderer is lightweight
  `PacketMetadata` (no bodies and no temporary file paths). Request/response bodies are
  fetched **on demand** per packet via `getPacketBody(id)` → `PacketBodies`. Complete
  media responses use either an inline Base64 payload for Blob-based Preview rendering or
  an opaque `flow-capture-media://` URL for file-backed streaming. For HTTP Range media,
  `PacketStore` validates `Content-Range` plus available entity validators and reconstructs
  a complete entity from retained sibling responses only when their unique coverage reaches
  100%. A client-cancelled response contributes the contiguous prefix actually captured,
  and a bodyless 304 may reuse the matching sibling reconstruction. Complete entities at or
  below the configured memory threshold are rebuilt as Base64; larger entities are rebuilt
  into a private file only when streaming is enabled. Incomplete/conflicting ranges and
  entities over the 2 GiB hard cap remain placeholders. The exact body fields in
  `PacketBodies` always remain scoped to the selected request.
- **Generation and health**: snapshot/live events carry a capture generation so a
  clear cannot race stale batches back into the UI. Native degradation counters and
  log backpressure drops are merged into `CAPTURE_HEALTH` events.
- **WebSocket**: registers a native WS listener; `open` events are batched with
  packets, while `frame` / `close` are forwarded live as dedicated IPC events. It
  also derives renderer-only fields not emitted by native: `wsLive` (still open)
  and, on close, `wsCloseCode` / `wsCloseReason` (Close-frame code+reason, or
  `1006` on abnormal drop, `1005` when closed without a code).

### PacketStore (`proxy/packet-store.ts`)

In-memory store keyed by id with LRU eviction (JS-side cap, smaller than native's).
Text, image and request-body limits remain fixed at 5 MiB; only complete audio/video
response previews consult the dynamic memory threshold.

### Media preview cache (`media/media-preview-cache.ts`)

Owns a private per-capture-session directory under the OS temporary directory and maps
random tokens to validated files inside that directory. The privileged
`flow-capture-media` protocol supports `GET`, `HEAD` and one HTTP byte range, allowing
`<audio>` / `<video>` to seek without loading the full file into Renderer memory. Range
reconstruction writes in 1 MiB chunks, rejects conflicting overlaps and registers a file
only after complete coverage. Native response files and Main-assembled Range files reserve
space through the same session quota coordinator, so their combined allocation cannot exceed
5 GiB. `Clear`, proxy `Stop`, startup rollback and application `Quit` remove only the active
session. Each session has an owner marker refreshed every minute; startup preserves fresh or
still-running owners, removes managed sessions only after 24 hours without a live owner, and
leaves malformed or legacy directories untouched because their ownership cannot be proven. The cache is fail-closed at 2 GiB per
file and 5 GiB per session.
Holds the authoritative packet set the renderer queries through, and applies
URL/method/time-range filtering in the main process.

### Body Processor (`body-processor/`)

Display-only HTTP and WebSocket payload transformation runs outside the main and renderer
processes. The saved configuration contains a global enable switch and an ordered list of
rules. Each rule has an enable switch, an exact-hostname or JavaScript-RegExp matcher, and
four JavaScript function bodies: HTTP request/response and WebSocket sent/received. The
utility worker normalizes the URL hostname, scans rules in priority order, and executes only
the first enabled matching rule whose script for the current transport/direction is non-empty.

`BodyProcessorManager` forks the bundled `body-processor-worker.js` with Electron
`utilityProcess`; the worker compiles the configured asynchronous function body inside a
`node:vm` context and exposes only Web Crypto, text encoders, URL helpers and Base64
helpers. Node/Electron globals are not directly injected. This is a fault-isolation and
resource-control boundary for trusted local scripts, not a hardened sandbox for untrusted
third-party code. A 1.5-second timeout kills and recreates the worker. Configuration is
bounded to 50 rules, 100 KiB per script and 1 MiB across all scripts; serialized output is
limited to 5 MiB.

The input contract in `types/body-processor.ts` includes transport, direction, body encoding,
URL, method, optional status, both header maps, and text/binary WebSocket frame metadata. A
string is displayed directly, a JSON-serializable value is pretty-printed, and `undefined`
means no transformation. HTTP processing starts only after `PacketDetail` fetches a retained
UTF-8 body through `getPacketBody(id)`. WebSocket text/binary processing starts lazily when a
frame is expanded; continuation and control frames bypass processing. Results are cached per
selected packet/frame and invalidated after settings are saved. Processing never writes back
to PacketStore/native capture, proxy relay bytes or capture logs.

Rules and their revision live in `settings.json`; legacy request/response fields migrate to one
enabled RegExp `.*` rule. IPC validates shape, limits, RegExp construction and JavaScript
syntax before persistence. Settings uses CodeMirror 6 for JavaScript highlighting and syntax
feedback, Prettier for one-click formatting, and executes an unsaved rule against a
user-provided sample context without issuing a network request.

### Logs (`logs/`)

Optional, **off-by-default** on-disk persistence under `<userData>/captures`. JSONL schema
v3 records packets, WebSocket frames and closes; packet records may include
`bodyOmissions.request` / `bodyOmissions.response` with `media-persistence-disabled` or
`media-attachment-failed`. Audio/video request and response bodies are omitted by default
from persisted records while headers, original sizes, encodings, Range metadata and the live
PacketStore/Preview remain unchanged. With `persistMediaBodies` enabled, inline retained bodies
stay in the packet record and file-backed responses are copied before cache cleanup into a
controlled `bodyAttachments.response` entry. Images and WebSocket binary frame payloads are
unaffected.

Each session starts at `YYYY-MM-DD/session-<timestamp>.jsonl` and rolls at approximately
64 MiB to `session-<timestamp>-part-0002.jsonl`, etc. File-backed media is stored in the
matching `session-<timestamp>-attachments/` directory and referenced by a stable relative path.
Directories are forced to `0700` and files to `0600`. `LogManager` serializes packet, attachment
and WebSocket writes so asynchronous copies do not reorder records, and logging faults never
enter the capture pipeline. The writer bounds backpressure at 1,000 queued lines / 32 MiB and
counts dropped lines for capture health. Cleanup enforces the calendar-day retention window
and caps recognized JSONL plus attachment bytes at `maxLogDiskUsageMiB` (default 1,024 MiB),
deleting the oldest closed session as one unit. Quota cleanup protects active/closing sessions
and ignores unknown files/symlinks; if protected data alone exceeds the quota, persistence
pauses and reports dropped log lines until cleanup can bring usage back within the limit.

### MCP (`mcp/`)

Provides read-only Model Context Protocol access to the same Main-owned live store and persisted
sessions, without routing capture data through the Renderer. `CaptureQueryService` exposes six
tools: `get_capture_status`, `list_capture_sessions`, `search_packets`, `get_packet`,
`read_packet_body`, and `get_websocket_messages`. The normal model workflow is search → details →
bounded body/frame reads. Results contain raw captures, never Body Processor output, and never
include private file paths, LAN setup URLs, or MCP credentials.

The independent HTTP service is off by default and listens only on
`127.0.0.1:<mcpPort>/mcp` (default 17888), regardless of proxy or LAN state. Official SDK v2
stateless Streamable HTTP transports support multiple clients. Every request requires a Bearer
token, validates Host and Origin, and has request/concurrency limits; no CORS or legacy HTTP+SSE
endpoint is offered. Credentials are generated with 256 random bits and stored separately from
settings in `<userData>/mcp-credentials.json` with `0600` permissions on Unix. Rotation takes
effect immediately. Settings IPC can start/stop/reconfigure the service, copy HTTP/stdio configs,
rotate the token, and run a real SDK connection test.

Opaque live references include the capture generation and use deterministic `(timestamp, id)`
keyset pages. Historical references contain an opaque session and a validated segment/byte
location. `HistoryReader` streams schema-v3 JSONL without a full in-memory index, supports
rotation, malformed/partial records, and bounded byte/time/concurrency budgets. Attachments must
be regular files in the expected session directory; traversal and symlinks are rejected. Body
reads default to 64 KiB and cap at 256 KiB, preserving UTF-8 boundaries and using Base64 for
retained binary. WebSocket reads have frame, payload, and total-page limits. Clear, eviction,
omission, truncation, and unavailable-cache states remain explicit.

`mcp-stdio.ts` is a separate electron-vite Main entry. The Settings-generated stdio configuration
runs the app executable with `ELECTRON_RUN_AS_NODE=1` and the bundled script path; an official
HTTP Client forwards tools list/call between stdin/stdout and the authenticated local service.
This supports stdio-only MCP clients without a system Node installation or runtime npx download.

### IPC (`ipc/`)

- `channels.ts` — single source of truth for channel/event names (`PROXY_CHANNELS`,
  `LOG_CHANNELS`, `BODY_PROCESSOR_CHANNELS`, `MCP_CHANNELS`, `APP_MENU_EVENTS`, `PROXY_EVENTS`). Rename in one place.
- `handlers.ts` — registers handlers (only if `PROXY_ENABLED`). Calls are accepted
  only from the explicitly authorized top-level renderer/frame, and every payload is
  validated (`validation.ts`) before use; error details are surfaced only in dev.
- `lan-ip.ts` — pure, unit-tested selection of the machine's reachable
  private-range LAN IP from the interface list.
- `proxy/lan-onboarding-server.ts` — temporary device setup page and public CA
  downloads for LAN clients; lifecycle is owned by `ProxyManager`.

### Config

- `config/settings.ts` — tiny synchronous JSON of scalar prefs under `userData`:
  `port`, `localHttpsIntercept`, `lanHttpsIntercept`, `captureLocalTraffic`,
  `allowLanAccess`, `persistLogs`, `logRetentionDays`, `persistMediaBodies`,
  `maxLogDiskUsageMiB`, `mediaPreviewMemoryLimitMiB`, `streamLargeMediaPreviews`, `mcpEnabled`
  and `mcpPort`, plus the Body Processor enabled state, ordered rules and revision. The media
  memory setting is restricted to 5/10/20/50 MiB and defaults to 5 MiB; file-backed streaming
  defaults on. Changes are applied immediately to future captured traffic and do not rewrite
  existing packet bodies. Local capture, HTTPS interception, LAN access, log persistence,
  media-body persistence, MCP and Body Processor all default off. All access is best-effort
  (a corrupt/unwritable file falls back to defaults).
- `config/feature-flags.ts` — environment-based flags (see table below).

### System proxy (`proxy/system-proxy.ts`)

Sets/clears the OS system proxy only while the proxy is running and
`captureLocalTraffic` is enabled. This switch can be changed without restarting
the native listener, so LAN-only capture does not alter this computer's network
settings. Before enabling it atomically persists the original state to
`<userData>/system-proxy-restore.json` (`0600`). Normal shutdown and crash handlers
restore from the same command model; startup retries a leftover snapshot. Partial
restore keeps the file for retry, while a user-modified current proxy is never
overwritten by stale state.

---

## 3. Preload (`src/preload/index.ts`)

Exposes a minimal, typed API over `contextBridge` with `contextIsolation` and
`sandbox` fully on — the renderer has no Node access.

```ts
window.api.proxy = {
  start, stop, getStatus, getPackets(filter?),
  getPacketBody(id), getWsFrames(id), clear,
  prepareCert, getCertPath, installCert, revealCert,
  setLocalHttpsIntercept(enabled), setLanHttpsIntercept(enabled), setLocalCapture(enabled),
  setLanAccess(enabled), getLanIp,
  onPacket(cb), onWsFrame(cb), onWsClose(cb),
  onCaptureHealth(cb), onStatusChange(cb)
  // every event subscription returns an unsubscribe fn
}
window.api.mediaPreview = { getSettings, setMemoryLimit, setStreamLarge }
window.api.bodyProcessor = { getConfig, saveConfig, process, test }
window.api.logs = { getDir, reveal, getSettings, setPersist, setRetention }
window.api.mcp = {
  getStatus, setEnabled, setPort, getConnectionConfig, rotateToken, testConnection
}
window.api.appMenu = { onCommand(cb) } // subscription returns an unsubscribe fn
```

The native application menu emits a small `AppMenuCommand` union through the
main-to-renderer-only `app-menu:command` event. The renderer maps those commands
onto the same capture, clear-confirmation, settings, certificate and filter paths
used by the visible controls; it does not receive a general-purpose Electron API.
The About entry stays in Main and opens a sandboxed, non-resizable modal window
with the project icon instead of Electron's platform `about` role.

Capture data types live in `src/main/types/proxy.ts`; Body Processor contracts live in
`src/main/types/body-processor.ts`; MCP status and settings contracts live in
`src/main/types/mcp.ts`. They are imported directly by the renderer through the typed preload
boundary. Native-menu commands live in `src/main/types/app-menu.ts`.

---

## 4. Renderer (Vanilla TypeScript, no framework)

**Location**: `src/renderer/`. No UI framework — components are hand-written
classes instantiated as `new Component().getElement()` and wired in
`src/renderer.ts`. The UI is modeled on Chrome DevTools' Network panel; the detail
pane stays hidden until a request is selected. Currently **English + light theme
only** (the i18n scaffold under `i18n/locales/` remains but only `en` is loaded).

### Components (`components/`)

- **AppHeader** — start/stop, port input, proxy status, independent local-capture,
  HTTPS/WSS-decryption and LAN-access controls, plus the certificate setup entry.
- **FilterBar** — URL/method filtering (applied in the main process) plus
  client-side view mode, grouping, and resource-type filtering.
- **PacketList** — one virtualized engine (row pool + spacer + RAF) shared by two
  view modes (`flat` / `group`). Grouping dimensions (`GroupByMode`): `domain`,
  `device`, `device-app-domain`. Handles selection + keyboard nav; keeps the target
  row inside the virtual window before focusing. Its Waterfall overview supports an
  inclusive, draggable time-range filter: a request remains visible when its active
  interval intersects the selected range. The request grid intentionally omits a
  per-row Waterfall column; detailed DNS → connect → TLS → TTFB → download timing
  remains available in `PacketDetail`.
- **PacketDetail** — tabbed inspector: headers, request/response bodies (fetched on
  demand), display-only Body Processor state with Raw/Transformed switching, timing
  waterfall, and a WebSocket **Messages** tab (full frame list fetched on selection via
  `getWsFrames`, so frames captured while unselected still appear). Text/binary frames are
  processed lazily on expansion; control and continuation frames bypass processing.
- **SettingsPanel / McpSettings** — log persistence/retention, ordered Processor rule management,
  exact/RegExp hostname matchers and editors, plus MCP enable/port/status, HTTP/stdio config copy,
  token rotation, and real connection testing.
- **CertWizard** — unified setup for this computer and LAN devices. The LAN tab
  shows the Wi-Fi proxy endpoint, tokenized setup URL, QR code and CA fingerprint;
  the local tab retains automatic/manual platform certificate installation.
- **json-tree** — collapsible JSON viewer for bodies.

### Renderer logic (`src/`)

- `classify.ts` — best-effort **device & app identity** from `PacketMetadata`
  (client IP + User-Agent + host). Pure, memoized functions; results are for
  grouping, not attribution (UAs can be spoofed/shared/generic).
- `device-store.ts` — user overrides persisted in `localStorage`: rename a device,
  or merge multiple IPs into one logical device (DHCP renewals). Holds user intent
  only; auto labels come from `classify.ts`.
- `resource-type.ts` — Chrome-aligned resource categories from response
  `Content-Type` (URL extension fallback). Pure + memoized.
- `waterfall-overview.ts` — pure Waterfall range, interval intersection, phase
  layout, sorting and bottleneck helpers shared by the overview and virtual rows.
  The proxy measures network phases only; browser-internal Queueing, Stalled,
  Request Sent and Initiator scheduling are intentionally not synthesized.
- `http-utils.ts` — header/URL/format helpers (`getHeader`, `parseUrl`,
  `formatBytes`, `formatDuration`).
- `ws-close.ts` — WebSocket close-code interpretation.

---

## Data Flow

### Packet lifecycle

```
Client → Proxy engine (Rust) captures request+response, measures timing
      → capture.rs ring buffer (total_captured++)
      → ProxyManager poll: getNewPackets(cursor) → advance cursor
      → PacketStore (LRU) + renderer-only batch buffer
      → flush every 100ms: webContents.send(NEW_PACKET, { generation, packets })
      → renderer onPacket() → PacketList (virtual scroll)
On selection: getPacketBody(id) / getWsFrames(id) fetched on demand → PacketDetail
```

### WebSocket flow

```
Native relays frames → bounded async event bridge → dedicated delivery thread
  → events.rs ThreadsafeFunction → ProxyManager listener
  open  → batched with packets (metadata)
  frame → PROXY_EVENTS.WS_FRAME (live)
  close → PROXY_EVENTS.WS_CLOSE (duration + derived close code/reason)
Renderer: onWsFrame / onWsClose update the selected connection's Messages tab
```

### Filtering

URL / method filters are applied in the **main process**
(`PacketStore` / `PacketFilter` — there is no status-code filter field). View mode,
grouping, resource-type filtering
and Waterfall active-interval time-range filtering are applied **client-side** by
`PacketList`.

---

## Feature flags (environment variables)

| Var                        | Default | Effect                                                            |
| -------------------------- | ------- | ----------------------------------------------------------------- |
| `FEATURE_PROXY`            | on      | `=false` disables proxy + IPC handler registration                |
| `FEATURE_WEBSOCKET`        | on      | `=false` disables WS interception (also applied to native)        |
| `FLOW_CAPTURE_DISABLE_GPU` | off     | `=1` disables hardware acceleration (renderer-crash escape hatch) |
| `LOG_LEVEL`                | `info`  | logging verbosity                                                 |

---

## Security considerations

- **Context isolation + sandbox**: renderer has no Node access; a minimal typed API
  is bridged via preload.
- **CA hygiene**: CA key `0600`, cannot mint sub-CAs; rustls verifies upstream TLS
  against Mozilla roots even during MITM. CA under `~/.flow-capture/`.
- **LAN access is opt-in**: binding `0.0.0.0` turns the MITM proxy into an
  unauthenticated open proxy for the whole LAN, so it is off by default and an
  explicit toggle (e.g. for pairing a phone).
- **LAN onboarding is temporary and public-CA-only**: it starts only with a
  running LAN-enabled proxy, uses a fresh 128-bit random URL token per start, sends
  `no-store`/restrictive security headers and stops with the proxy or LAN mode. It
  never serves `ca-key.pem`; the displayed fingerprint lets the user compare the
  downloaded certificate with the desktop app. Threat model: the download travels
  over plaintext HTTP gated only by the URL token, so a LAN eavesdropper can fetch
  the CA's **public** certificate. That alone grants no interception capability —
  the private key never leaves this machine and trusting the CA still requires an
  explicit install action on each device — so it is accepted as a reasonable
  trade-off for a short-lived, opt-in setup channel.
- **Local capture is independent**: automatic OS proxy configuration defaults off and
  must be explicitly enabled for local capture; LAN-only/manual-proxy workflows leave
  system network settings untouched. This does not weaken the explicit opt-in
  requirement for binding to `0.0.0.0`.
- **Renderer content is untrusted**: captured URLs/headers/bodies are
  attacker-controlled. `setWindowOpenHandler` only forwards `http:`/`https:` links
  to the OS (blocks `file://`, `smb://`, `ms-msdt://`, … sandbox-escape schemes).
- **IPC authorization**: privileged handlers accept only the authorized top-level
  renderer/frame; production errors are sanitized.
- **Sensitive persistence**: capture logs are opt-in with private permissions and
  bounded queues; system-proxy recovery state is private and atomically replaced.
- **MCP is local, explicit, and read-only**: it is off by default, never binds beyond loopback,
  validates Host/Origin, requires a separately persisted Bearer token, and offers no capture or
  settings mutations. Captured headers/bodies remain sensitive untrusted data; token-bearing
  client configs must be protected like the captures themselves.

---

## Build & tooling

- **Two TS projects**: `tsconfig.node.json` (main + preload) and `tsconfig.web.json`
  (renderer). `npm run typecheck` must pass both.
- **Bundler**: electron-vite (`electron.vite.config.ts`) builds the app, Body Processor worker,
  and independent `mcp-stdio.js` bridge entry.
- **Native**: `npm run build:native` (`napi build --release`, artifacts → `native/npm/`).
  Changing Rust requires a rebuild — `npm run dev` does not recompile the addon.
- **Tests**: Vitest uses Node by default and jsdom where annotated. MCP suites also exercise real
  loopback HTTP and spawned stdio official-client calls; they do not require an Electron window.
  Rust tests run via `cd native && cargo test --release`.
- **Packaging**: `npm run build:{mac,win,linux}` (electron-builder). Signing /
  notarization / update-feed credentials come from environment variables at build
  time (see README); missing credentials still build, but unsigned.

## License

MIT.
