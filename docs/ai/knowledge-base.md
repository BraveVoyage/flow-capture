# Flow Capture AI Engineering Knowledge Base

This document is for AI agents and engineers maintaining the repository. It records the project map, cross-layer contracts, common change paths, and validation strategy verified from source. For system design details see [`../architecture.md`](../architecture.md); for execution rules see [`../../AGENTS.md`](../../AGENTS.md). If the source and this document conflict, the source wins, and the document must be corrected in the same change.

## 1. Project map

| Area                  | Key entry points                                      | Responsibilities                                                                                |
| --------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Electron Main         | `src/main/index.ts`                                   | Creates the secure window, registers IPC, initializes ProxyManager/logs/menu, cleanup on exit   |
| Proxy orchestration   | `src/main/proxy/proxy-manager.ts`                     | Loads the native addon, proxy lifecycle, incremental polling, IPC batching, WS event forwarding |
| Main memory model     | `src/main/proxy/packet-store.ts`                      | Packet LRU, body/WS frame limits, filtering, lookup by ID                                       |
| Media temp cache      | `src/main/media/media-preview-cache.ts`               | Private session directories, Range reconstruction, custom streaming protocol, hard caps         |
| Body Processor        | `src/main/body-processor/`, `types/body-processor.ts` | Display transform contract, validation, utility process, VM execution, timeouts                 |
| System & certificates | `src/main/proxy/system-proxy.ts`, `cert-installer.ts` | Cross-platform system proxy set/restore, CA installation and display                            |
| LAN onboarding page   | `src/main/proxy/lan-onboarding-server.ts`             | Ephemeral token page, public CA download, iOS profile, certificate fingerprint                  |
| IPC                   | `src/main/ipc/`                                       | Channel constants, input validation, unified `ApiResponse`, handler registration                |
| Settings & logs       | `src/main/config/`, `src/main/logs/`                  | userData settings, segmented JSONL logs, retention and capacity cleanup                         |
| Preload               | `src/preload/index.ts`, `index.d.ts`                  | Minimal bridges such as `window.api.proxy` / `mediaPreview`, and type declarations              |
| Renderer entry        | `src/renderer/src/renderer.ts`                        | Component assembly, state sync, packet/WS event subscriptions                                   |
| Renderer components   | `src/renderer/components/`                            | Header, filters, virtual list, details, settings, certificate wizard                            |
| Renderer pure logic   | `src/renderer/src/`                                   | URL/HTTP utilities, device/app classification, resource type, WS close                          |
| Native exports        | `native/src/lib.rs`                                   | N-API types and functions, proxy state and callback registration                                |
| Native engine         | `native/src/proxy.rs`                                 | HTTP forwarding, HTTPS MITM, WS upgrade/relay, phase timing, body limits                        |
| Native state          | `native/src/capture.rs`, `events.rs`                  | Ring buffer, monotonic cursor, runtime state, ThreadsafeFunction event sink                     |
| Native TLS/WS         | `native/src/ca.rs`, `websocket.rs`                    | CA/leaf certificates, rustls config, RFC 6455 frame parsing                                     |

Build configuration is centralized in `package.json`, `electron.vite.config.ts`, `electron-builder.yml`, `tsconfig.node.json`, `tsconfig.web.json`, `vitest.config.ts`, and `native/Cargo.toml`.

## 2. Core data flow and boundaries

### HTTP/HTTPS packet

1. Native receives the client request; when HTTPS interception is enabled it dynamically issues a leaf certificate from the local CA, and upstream TLS is always verified.
2. Native forwards traffic, records DNS/TCP/TLS/TTFB/download timing, and writes the capture into the in-memory ring buffer.
3. ProxyManager calls `getNewPackets(cursor)` for incremental fetches first; only older native builds fall back to a full snapshot.
4. Main places packets into `PacketStore` and sends lightweight `PacketMetadata` to the Renderer in batches of about 100 ms.
5. The Renderer virtual list displays metadata; the body is fetched via `getPacketBody(id)` only after the user selects a packet.

Do not break the metadata/body separation. HTTP bodies must still be forwarded fully as streams; Native sidecar UTF-8 text, images, and request bodies are still capped at 5 MiB. Complete audio/video responses use configurable in-memory thresholds of 5/10/20/50 MiB (default 5 MiB, hard cap 50 MiB); with large-media streaming preview enabled, complete responses above the threshold are written to private temporary files, and Main returns only an opaque `flow-capture-media://` URL to the Renderer. Missing, empty, and explicit `Content-Encoding: identity` are all treated as uncompressed; only file media that reads to EOF normally may be registered, and cancellation, upstream errors, and timeouts must delete partial files and mark them incomplete. Native files and Main Range assembly share the same session quota; the per-file hard cap is 2 GiB and the aggregate hard cap is 5 GiB. Other binary bodies retain only size/encoding/truncated metadata. The Native ring buffer is constrained by both 20,000 packets and a 256 MiB body budget, and Main's PacketStore also enforces its own memory, per-packet body, and count limits. When changing limits, evaluate forwarding correctness, native memory, temporary disk, Main memory, IPC copying, and detail rendering together.

### WebSocket

- After Native completes the upgrade, it owns bidirectional relay and frame parsing; preserving wire bytes and forwarding availability must come first.
- Plaintext `ws://` may arrive either as an absolute-form `GET ws://...` or as a client sending `CONNECT host:port` first and then an origin-form WebSocket GET inside the tunnel. The CONNECT path must first recognize plaintext `GET ` and reuse the HTTP/WebSocket service; it must not uniformly treat it as TLS or transparent TCP.
- A single frame's wire data is still relayed in full; the payload preview passed to JS/Renderer is capped at 256 KiB and marks truncation via `payloadTruncated`.
- `open` forms the connection packet; `frame` and `close` travel through a bounded async bridge queue, a dedicated delivery thread, and ThreadsafeFunction to Main, which then emits IPC events. The bridge queue is capped at 256; when full, the Tokio producer must wait asynchronously and yield the runtime worker, and blocking napi enqueue may only happen on a dedicated OS thread. Do not call Blocking on a Tokio worker, and do not use NonBlocking to silently drop frames or lifecycle events. After an HTTPS/WSS scope is disabled, undelivered WSS `open`/`frame` events must be dropped by MITM generation; a connection whose `open` was already delivered still receives exactly one `close`, so the UI never leaves a permanently live connection.
- The Renderer only appends frames for the current connection in real time; when a connection is selected, historical frames are filled in via `getWsFrames(id)`.
- Close events supplement duration, close code, and reason. Abnormal-disconnect semantics must not be confused with a normal Close frame.

### Logs, settings, and system state

- Settings are stored in `<userData>/settings.json`: port, local automatic capture, local HTTPS/WSS interception, LAN HTTPS/WSS interception, LAN access, log persistence, log retention days, audio/video body persistence toggle, log capacity limit, audio/video preview memory threshold, large-media streaming preview toggle, and the Body Processor global toggle, ordered rule list, and revision. Rules include a per-rule toggle, an Exact/RegExp hostname matcher, and four HTTP/Socket direction scripts. The preview threshold accepts only 5/10/20/50 MiB, defaulting to 5 MiB; large-media streaming preview is on by default, and settings take effect for future traffic immediately after saving without rewriting existing packets. By default, local automatic capture, local and LAN HTTPS/WSS, LAN access, log persistence, audio/video body persistence, and Body Processor are all off; log retention is 7 days, total capacity defaults to 1,024 MiB (valid range 100..102400 MiB); invalid, missing, or corrupt values fall back to the defaults.
- Capture logs are stored in `<userData>/captures` with JSONL schema v3; directories use `0700` and files `0600`. Each session starts at `session-<timestamp>.jsonl` and rotates to `-part-0002` and later segments after about 64 MiB. By default, `audio/*` and `video/*` bodies are omitted before writing (falling back to common extensions when the MIME is missing or `application/octet-stream`), while headers, size, encoding, and range metadata are kept and `bodyOmissions` is written. With media persistence enabled, inline bodies stay in the packet; file media are first copied into a same-day `session-<timestamp>-attachments/` directory and then referenced through `bodyAttachments.response` with relative path, size, and encoding. Copy failures must record `media-attachment-failed`; deleting the private path and silently losing content is not allowed. This policy does not modify PacketStore objects, does not affect live Preview, and does not handle image bodies or WebSocket binary frames.
- The writer backpressure queue holds at most 1,000 lines / 32 MiB, after which lines are dropped and counted through capture health; asynchronous attachment copies share the same serial queue as packet/WS records, and Clear must wait for the queue before cleaning temporary media. Log cleanup enforces both natural-day retention and the total capacity quota: it recognizes only session JSONL and attachment directories under strict date directories, totals both, and deletes the oldest closed data in whole session groups; quota cleanup must protect active/closing sessions and ignore unknown files and symlinks. If the protected data itself already exceeds the quota, pause further persistence and count it in `logLinesDropped` until the quota can be met again.
- The proxy listener, local system proxy, LAN exposure, and HTTPS/WSS MITM are independent states. The local capture toggle can be switched while the listener runs without restarting native; the LAN toggle changes the bind address, so switching it at runtime restarts the listener; local and LAN HTTPS/WSS toggles take effect independently at runtime, and Native selects the loopback or non-loopback policy based on the accepted connection's source IP. HTTPS/WSS toggles use per-scope generations to invalidate existing MITM keep-alive/WSS sessions immediately; disabling and quickly re-enabling must not restore old sessions. HTTPS requests not yet stored and undelivered WSS open/frame events are dropped, while history is retained. The other scope, HTTP, and plaintext `ws://` are unaffected.
- The system proxy is external state and is configured only when the proxy is running and local capture is enabled. Before enabling, the original state is written atomically to `<userData>/system-proxy-restore.json` (`0600`); normal exit, abnormal exit, and the next launch all attempt restoration. If restoration partially fails, the restore file must be kept; if the user or another program has already changed the proxy, the old snapshot must not overwrite it.
- LAN mode binds `0.0.0.0`, which is equivalent to exposing an unauthenticated proxy to the LAN, so it must remain an explicit user choice.
- LAN mode also starts an ephemeral onboarding HTTP server at runtime: each start generates a new 128-bit token path and serves only the public CA's PEM, DER/CRT, and iOS `.mobileconfig`; the private key must never be exposed. Status is provided to the Renderer through `ProxyStatus.lanOnboarding` with the proxy address, setup URL, and SHA-256 fingerprint; an onboarding-page failure must not interrupt capture, and stopping the proxy or disabling LAN must release the server/socket.
- Body Processor only handles the PacketDetail display copy and must not modify data stored by Native/Main, bytes the proxy forwards, or logs. HTTP UTF-8 bodies are processed after on-demand fetch; WebSocket Text/Binary frames are processed on demand only when expanded, and continuation and control frames do not enter scripts. Rules match the URL hostname in order using Exact/JavaScript RegExp, and only the first enabled, matching rule with a non-empty script for the current direction applies. RegExp matching and user scripts run in a separate Electron utility process inside a restricted `node:vm` context; a timeout must terminate the worker. That isolation is for fault and resource control only; user scripts must be treated as trusted local configuration and must not be described as safe for executing untrusted third-party code. A returned `undefined` displays the original text; on failure, fall back to Raw and show the error. Legacy Request/Response fields are migrated to a single RegExp `.*` rule when read.

## 3. Cross-layer contracts

### IPC and types

- `src/main/types/proxy.ts` is the single source of truth for the TypeScript cross-process model, including `CapturedPacket`, `PacketMetadata`, `PacketBodies`, `PacketSnapshot`, `CaptureHealth`, `ProxyStatus`, `PacketFilter`, `ApiResponse`, and WS types.
- `src/main/ipc/channels.ts` is the source of truth for channel/event names. Call results are uniformly the discriminated `ApiResponse<T>`; production error messages must keep sanitized, stable error codes and must not leak internal paths or stack traces.
- Main handlers accept only authorized top-level renderer/frames; Preload forwards only allowed parameters and events, and returns an unsubscribe for each listener. The Renderer does not import Electron directly and does not access the filesystem, shell, or native addon.

When adding IPC, follow this order:

1. Declare the name in the channel constants and add boundary validation in `validation.ts` if needed.
2. Call the Main service in the handler and return `ApiResponse`; add tests for success, invalid input, and service failure.
3. Expose the minimal method in `src/preload/index.ts`, and update `src/preload/index.d.ts` and the preload tests.
4. The Renderer consumes only the preload API; event subscriptions must be cancelled when the component/page is destroyed.

### Native / JavaScript

- Rust `snake_case` fields in `native/src/lib.rs` are exposed as JS `camelCase` by napi-rs and must match `src/main/types/proxy.ts` and ProxyManager's compatibility interface.
- Main dynamically loads the runtime-resolved `native/npm/index.js`; do not change it to a static ESM import.
- After Rust changes, `npm run dev` does not rebuild automatically; you must run `npm run build:native` to update the `native/npm/` artifacts and verify loading.
- The `getNewPackets` cursor is the monotonic total capture count, not the current ring-buffer length; clear and overflow logic must keep incremental consumption correct. Native also exposes packet/body/WS/connection-overload degradation counters through `getCaptureStats()`.
- Preview for fully captured gzip/deflate responses is decompressed in the Native sidecar before text/media classification; the compressed bytes and response headers received by the client are unchanged. If the compressed body exceeds the capture limit or decoding fails, fall back to raw binary.
- Upstream TLS uses rustls 0.23 + webpki roots verification; all connections must keep using `connect_upstream`'s DNS/connect/handshake timeout and retry path. The total HTTP deadline is 10 minutes, initial header/DNS is 10s, TLS/Hyper handshake is 15s, and TTFB/body idle is 30s; headers are capped at 64 KiB and a WS header line at 8 KiB.
- Native concurrency is bounded at 1,024 active connections and 256 HTTP requests; a request permit must be held until the bidirectional body stream ends, not just through response headers.

### Renderer

- The UI uses hand-written component classes, not React/Vue. Follow the existing `new Component(...).getElement()` pattern, explicit event cleanup, and the existing CSS/i18n structure; for DOM, styling, keyboard, and a11y rules see [`../ui-dom-guidelines.md`](../ui-dom-guidelines.md).
- The list owns virtual scrolling, sorting, grouping, resource-type filtering, and Waterfall activity-interval time filtering; do not duplicate server-side filtering in the Renderer. The top time selection uses closed-interval intersection semantics, and dragging must coalesce recomputation per animation frame.
- `components/waterfall-overview.ts` is the pure-logic source for Waterfall range clipping, interval intersection, five-phase layout, sort values, and bottleneck detection. The Renderer displays only the DNS/connect/TLS/TTFB/download provided by Native and does not fabricate browser-internal Queueing, Stalled, Request Sent, or Initiator scheduling phases.
- Captured content comes from arbitrary network endpoints and must be written to the DOM using safe text APIs; the only `innerHTML` allowlist is `PacketDetail` writing controlled output from `Prism.highlight()`.
- snapshot/live packet events carry a generation; the Renderer must ignore old batches from before a clear and upsert by ID. Inline `base64` media bodies may be previewed only through restricted Blob URLs and `img`/`audio`/`video` elements; large audio/video is handed directly to `<audio>` / `<video>` to load the Main-registered `flow-capture-media://` URL, and the Renderer must not see or concatenate local paths. `binary` and truncated bodies must show a metadata placeholder. HTTP 206 media must not be played as a complete file from a single Range; Main aggregates retained segments of the same entity by exactly matching URL, total length, and available ETag/Last-Modified, and generates a preview only after coverage is complete. Entities no larger than the current memory threshold are reconstructed as Base64; larger entities are written to a session temporary file only when the streaming toggle is on and the 2 GiB / 5 GiB hard caps are not exceeded. Responses cancelled early by the client participate in coverage using the actual captured contiguous prefix, and a 304 matching the same entity may reuse the aggregated result; both inline and disk assembly must verify overlapping bytes agree, and the original per-packet body semantics remain unchanged. Clear, Stop, and Quit clean only the current session. Each session's owner marker is refreshed every minute; at startup, fresh instances or other instances whose PID is still alive are preserved, and a managed marker is cleaned only after it has been inactive for 24 hours and its PID no longer exists; legacy/malformed directories are preserved because ownership cannot be confirmed. Previews of packets evicted after cleanup should return cache-evicted rather than expose a path.
- Visible behavior must cover loading, empty, and error states, keyboard operation, and narrow-window layout; do not validate only the ideal mouse path.

## 4. Common change guide

| Change                    | Required review scope                                                                            | Key risks                                                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Add/modify packet field   | Rust struct, TS types, ProxyManager mapping, PacketStore, list/detail, logs, tests               | casing, optional-value compatibility, IPC size, old log data                                               |
| Add IPC capability        | channels, validation, handlers, preload implementation/declarations, renderer, three-layer tests | parameter injection, error leakage, listener leaks                                                         |
| Add setting               | `PersistedSettings` defaults/sanitization, IPC, Preload, settings UI, tests                      | old settings.json migration, invalid-value fallback                                                        |
| Modify proxy lifecycle    | ProxyManager, native state, system-proxy, Main exit path                                         | port conflicts, duplicate starts, exit restoration, races                                                  |
| Modify HTTPS/certificates | `ca.rs`, `proxy.rs`, cert installer/wizard                                                       | private-key permissions, upstream verification, platform trust stores, secure defaults                     |
| Modify WebSocket          | `proxy.rs`, `websocket.rs`, `events.rs`, PacketStore, IPC, detail components                     | relay-first, fragmentation/control frames, memory caps, abnormal close                                     |
| Modify filtering/grouping | PacketStore, filter bar, packet list, device/resource classification                             | server/client responsibility confusion, cache invalidation, 10k-data performance                           |
| Modify logs               | log writer/manager/cleaner, settings, exit flow                                                  | write backpressure, rotation order, session protection, retention/quota boundaries, sensitive data at rest |
| Modify Body Processor     | types, validation, manager/worker, IPC, Preload, Settings, PacketDetail, tests                   | script isolation, timeouts, output caps, Raw fallback, packaging paths                                     |
| Modify packaging          | builder config, native/worker paths, scripts, CI                                                 | platform artifact names, asar/extraResources, signing and native ABI                                       |

## 5. Known constraints and troubleshooting entry points

- Proxy fails to start: first check the port, `FEATURE_PROXY`, whether native artifacts exist, and ProxyManager's dynamic load path; rebuild native after Rust changes.
- No local traffic: confirm `This Computer` is on and `localCaptureActive` is true; if only local capture is off, the listener may still serve manual-proxy or LAN clients normally.
- No HTTPS/WSS traffic: confirm the Local or LAN HTTPS/WSS intercept matching the client source is enabled, the client proxy points to the right address, and the CA is installed and trusted; when intercept is off, new TLS CONNECTs are only tunneled, and existing MITM HTTPS/WSS connections in that scope are also closed, so no new displayable HTTPS/WSS data is produced. Plaintext `ws://` does not depend on this toggle; some clients put it inside CONNECT, and Native recognizes the `GET ` inside the tunnel and enters the normal WS capture path.
- Phone cannot connect: confirm LAN access is on, setup URL/QR status is ready, the phone and computer are on the same subnet, the displayed LAN IP is correct, and the system firewall allows the proxy port and the ephemeral onboarding-page port. On iOS, after installing the profile you must also enable full trust in Certificate Trust Settings; Android apps must allow user-installed CAs. Certificate pinning, QUIC/HTTP3, and apps that ignore the Wi-Fi proxy are out of scope; after resolving the issue, turn off LAN access.
- Packet list missing entries: check the native cursor, whether polling started, PacketStore eviction, Main filtering, and Renderer resource filtering; do not switch directly to high-frequency full fetches.
- WS frames missing: check the native feature flag, upgrade validation, ThreadsafeFunction, Main event forwarding, and historical-frame fetch after selecting a connection.
- Renderer stutter: check batching, the virtual list, classification caches, and large-string rendering first; do not solve it by increasing IPC frequency.
- Tests default to the Node environment; behavior involving real Electron, system proxies, certificate trust stores, or platform packaging still requires manual or target-platform integration verification.

## 6. Validation matrix

| Change scope                          | Minimum validation                                                             |
| ------------------------------------- | ------------------------------------------------------------------------------ |
| Markdown/config docs                  | Relative link check; run `npx prettier --check ...` on changed files           |
| Renderer pure logic/components        | Relevant Vitest + `npm run typecheck:web` + `npm run lint`                     |
| Main/Preload/IPC                      | Relevant Vitest + `npm run typecheck:node` + `npm run lint`                    |
| Shared contracts/cross-layer behavior | `npm test` + `npm run typecheck` + `npm run lint`                              |
| Rust/native                           | `cargo fmt --check` + release clippy/test + `npm run build:native`             |
| Build or resource paths               | `npm run build`, then run unpack/packaging smoke tests for the target platform |

CI's official gates are Node-side `lint`, `typecheck`, and Vitest, plus Rust-side release clippy and test, all run on macOS, Windows, and Linux. Platform behavior that cannot be covered locally must be reported explicitly as remaining risk.
