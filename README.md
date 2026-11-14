# Flow Capture

Flow Capture is a cross-platform HTTP/HTTPS/WebSocket capture and analysis tool built with Electron, TypeScript, and Rust. It provides a real-time request list, waterfall, and detail views similar to the browser Network panel, and can also capture traffic from iPhone, iPad, Android, and other devices over the LAN, organizing requests by device, app, and domain.

Supported on macOS, Windows, and Linux. The current UI is English-only with a light theme.

> [!WARNING]
> `LAN Access` exposes an **unauthenticated** proxy and HTTPS/WSS man-in-the-middle capability on `0.0.0.0`. Enable it only briefly on a trusted LAN, and turn it off immediately when you are done.

## Current capabilities

- HTTP/HTTPS and plaintext/encrypted WebSocket (`ws://`, `wss://`) proxying with real-time analysis.
- Automatic local system proxy configuration, saving the original settings, and best-effort restoration on stop.
- Independent HTTPS/WSS decryption toggles for local and LAN clients.
- Automatic CA generation, a desktop installation wizard, and a QR-code setup page for mobile devices.
- Flat / Group request views with URL, method, resource type, and time-range filtering.
- Grouping by Domain, Device, and Device ▸ App ▸ Domain, plus device renaming and merging.
- A shared absolute timeline waterfall showing DNS, Connect, TLS, TTFB, and Download phases.
- Headers, Payload, Preview, Response, Cookies, Timing, and WebSocket Messages details.
- JSON tree, text, image, audio, video, binary, and WebSocket frame previews.
- Request context menu actions: copy URL, copy as cURL, focus on domain, and remove a single record.
- Optional JSONL capture-log persistence with automatic cleanup.
- Read-only local MCP access to live and persisted HTTP/WebSocket captures over Streamable HTTP or stdio.
- A Rust native proxy, bounded capture buffers, virtualized lists, and on-demand loading of bodies and historical WebSocket frames.
- Capture-health notices when data is incomplete, including buffer eviction, event-queue, and log-backpressure cases.

## Quick start

### Requirements

- Node.js `20.19+` or `22.12+`
- npm
- Rust stable and Cargo
- A C/C++ compiler, linker, and napi-rs native-module build environment available for the current platform

### Run from source

```bash
git clone https://github.com/BraveVoyage/flow-capture.git
cd flow-capture

npm install
npm run build:native
npm run dev
```

`npm run build:native` builds the Rust N-API module and copies the current platform's artifact to `native/npm/`. Native modules are OS- and CPU-architecture-specific, so they usually need to be built on the target OS/arch.

Proxying is enabled by default; you do not need to set `FEATURE_PROXY=true`. After starting in development mode, choose a port at the top of the app and click `Start`.

## Capture model and core switches

Starting the proxy only opens a listener; you also need to route client traffic through it. Choose any of the following:

1. Turn on `This Computer` and let Flow Capture configure the local system proxy.
2. Manually set the proxy to `127.0.0.1:<port>` in a browser, CLI tool, or target app.
3. Turn on `LAN Access` and connect LAN devices to the `<LAN IP>:<port>` shown in the UI.

The defaults are:

| Setting               | Default | Effect                                                     |
| --------------------- | ------- | ---------------------------------------------------------- |
| Proxy Port            | `8888`  | Proxy listen port; accepts `1..65535`                      |
| `This Computer`       | Off     | Automatically configures the local system HTTP/HTTPS proxy |
| `Local HTTPS/WSS`     | Off     | Decrypts only HTTPS/WSS from local loopback connections    |
| `LAN Access`          | Off     | Binds `0.0.0.0` so other devices can reach the proxy       |
| `LAN HTTPS/WSS`       | Off     | Decrypts only HTTPS/WSS from non-loopback/LAN clients      |
| Save captures to disk | Off     | Writes capture events to a local JSONL log                 |
| Log retention         | 7 days  | Log retention period; accepts `1..365` days                |
| MCP                   | Off     | Read-only MCP on `127.0.0.1:17888/mcp`; independent of LAN |

### Switch behavior

- `Start` / `Stop`: starts or stops the proxy. A successful start persists the port.
- `This Computer`: can be toggled while the proxy is running; no listener restart is needed.
- `LAN Access`: toggling while running restarts the listener to change the bind address.
- `Local HTTPS/WSS` and `LAN HTTPS/WSS`: independently control TLS decryption scope for local and LAN clients.
- Disabling an HTTPS/WSS scope terminates existing MITM/WSS sessions in that scope; previously captured history is retained.
- `Clear All Requests` asks for confirmation before clearing the current capture data.
- The top-level `Capture incomplete` notice means at least some data was not retained due to capacity, queue, or backpressure limits; proxying is not necessarily interrupted.

HTTP and `ws://` do not require a CA. For HTTPS and `wss://`, the client must trust the Flow Capture CA first, and the HTTPS/WSS switch matching its source must be enabled.

## Capturing local traffic

### Using the system proxy

1. Turn on `This Computer`.
2. Set the proxy port and click `Start`.
3. HTTP and `ws://` traffic should start appearing in the request list.
4. For HTTPS/WSS, open `Certificate Setup…` and prepare and install the CA under `This Computer`.
5. After the CA is installed and trusted, turn on `Local HTTPS/WSS`.

Flow Capture saves the original system proxy configuration and makes a best-effort attempt to restore it when capture stops or the app exits normally. It also persists recovery state so a stale proxy configuration left by an abnormal exit can be handled on the next launch.

System proxy implementations by platform:

| Platform | Implementation and notes                                                                                   |
| -------- | ---------------------------------------------------------------------------------------------------------- |
| macOS    | Uses `networksetup` to configure enabled network services and saves/restores the original HTTP/HTTPS state |
| Windows  | Configures the current user's Internet Settings registry entries                                           |
| Linux    | Supports GNOME `gsettings`; other desktop environments may require manual proxy configuration              |

### Manually configuring a single client

If you do not want to change the system proxy, leave `This Computer` off and configure the target client manually:

```text
HTTP proxy:  127.0.0.1:<port>
HTTPS proxy: 127.0.0.1:<port>
```

This mode is suitable for capturing only a specific browser, CLI, or app. The client still needs to trust the CA, and HTTPS/WSS is still controlled by `Local HTTPS/WSS`.

## Capturing iPhone, iPad, or Android traffic

1. Make sure the mobile device and the computer running Flow Capture are on the same trusted LAN.
2. Turn on `LAN Access` and confirm the security notice.
3. Click `Start`; if the proxy is already running, toggling `LAN Access` restarts the listener automatically.
4. Open `Certificate Setup…` and switch to `LAN Devices`.
5. In the device's Wi-Fi settings, set the HTTP proxy to the `<LAN IP>:<port>` shown by the wizard.
6. Scan the QR code with the device, or open the temporary Setup URL provided by the wizard.
7. Compare the SHA-256 fingerprint shown on the desktop and install the appropriate public CA file:
   - iOS/iPadOS: use `.mobileconfig`;
   - Android: use `.crt`;
   - Other clients can also download `.pem`.
8. After completing the system trust settings, turn on `LAN HTTPS/WSS`.
9. Generate the target traffic; when finished, turn off `LAN HTTPS/WSS` and `LAN Access`.

The LAN Setup Page uses a random token and an ephemeral port, serves only the public certificate, and never distributes the CA private key. The host firewall must allow both the proxy port and the ephemeral Setup Page port.

### Mobile platform notes

- **iOS/iPadOS**: after installing the profile, also go to the system Certificate Trust Settings and enable full trust for the Flow Capture CA.
- **Android**: install the certificate as a CA; the target app must allow user-installed CAs. Many apps do not trust user CAs by default.
- Apps that use certificate pinning cannot be decrypted directly.
- Apps that ignore the Wi-Fi/system HTTP proxy will not pass through Flow Capture.
- QUIC/HTTP3 does not use the traditional HTTP proxy path; if necessary, disable QUIC/HTTP3 on the client so it falls back to TCP/TLS.

## CA certificate

Flow Capture generates a CA in the following directory the first time HTTPS/WSS decryption is prepared:

```text
~/.flow-capture/
```

The public certificate is typically located at:

```text
~/.flow-capture/ca.pem
```

The CA private key is stored only on the local machine and uses restricted file permissions on Unix. Do not copy, share, or commit the private key from this directory.

`Certificate Setup…` provides:

- `This Computer`
  - Prepare the CA;
  - Automatic installation;
  - `Show Certificate File`;
  - `Test HTTPS Connection`.
- `LAN Devices`
  - Show the Wi-Fi proxy address;
  - Start the ephemeral certificate installation page;
  - Generate a QR code;
  - Show the SHA-256 fingerprint;
  - Provide `.pem`, `.crt`, and `.mobileconfig`.

Desktop automatic installation behavior:

| Platform | Behavior                                                                                                               |
| -------- | ---------------------------------------------------------------------------------------------------------------------- |
| macOS    | Installs into the current user's login keychain and marks it as a trusted root certificate                             |
| Windows  | Installs into the current user's Trusted Root Certification Authorities                                                |
| Linux    | Does not silently elevate; the wizard provides steps to copy the certificate manually and run `update-ca-certificates` |

Common manual installation commands on Linux:

```bash
sudo cp ~/.flow-capture/ca.pem /usr/local/share/ca-certificates/flow-capture-ca.crt
sudo update-ca-certificates
```

Flow Capture still verifies certificates for TLS connections to upstream sites; enabling MITM does not disable upstream certificate validation.

## Request list, filtering, and grouping

### URL and type filtering

The URL input accepts multiple space-separated tokens:

```text
api users
```

means the URL must contain both `api` and `users`.

```text
api -localhost
```

means the URL must contain `api` and must not contain `localhost`. Matching is case-insensitive substring matching.

You can combine the following filters:

- HTTP Method: GET, POST, PUT, DELETE, PATCH, HEAD, OPTIONS.
- Resource type: All, Fetch/XHR, Doc, CSS, JS, Font, Img, Media, Manifest, Socket, Wasm, Other.
- Waterfall time range: drag to select a time span and keep only requests that intersect it; use `Reset range` to clear it.

Resource type is determined first from the response `Content-Type`, falling back to the URL extension when that is inconclusive.

### Flat view

The Flat list contains:

- Name
- Status
- Socket Close
- Method
- Type
- Size
- Time

Click a column header to sort. The list is virtualized; the footer summary shows the current request count, the pre-filter total, transferred size, and time span.

### Group view

Supported grouping modes:

- Domain
- Device
- Device ▸ App ▸ Domain

Device/app classification is a best-effort inference from the client IP, User-Agent, Host, and similar information; it should not be treated as a trusted identity.

Open the context menu on a device group to:

- `Rename device`
- `Merge into another device`

These user overrides are stored in the local Renderer's `localStorage`.

### Waterfall

All requests share one absolute timeline, making ordering and concurrency relationships easy to see. An individual request shows the phases for which data is available:

- DNS
- Connect
- TLS
- TTFB
- Download

The Waterfall Overview at the top of the list supports dragging to select a time range and filters the list by request activity interval. Request rows no longer show a separate Waterfall column; per-phase timings such as DNS, TCP Connect, TLS, TTFB, and Download are shown together in the request detail `Timing` tab.

### Request context menu

- `Copy URL`
- `Copy Hostname`
- `Copy as cURL`: reads the request body on demand and then builds the command.
- `Focus on this domain`
- `Clear this request`: removes the item only from the current Renderer list; it is not a persistent deletion from the Main capture store.

## Request details

After you select a request, the detail area loads the body on demand so large bodies are not placed in real-time list events.

| Tab      | Contents                                                                                        |
| -------- | ----------------------------------------------------------------------------------------------- |
| Headers  | URL, Method, Status, Client Address, Protocol, request headers, and response headers            |
| Payload  | Query parameters, `application/x-www-form-urlencoded` fields, and the request body              |
| Preview  | Collapsible JSON tree, text, image, audio, and video previews; images support Fit/Original size |
| Response | Raw response content with JSON/XML highlighting and copying                                     |
| Cookies  | Request `Cookie` and response `Set-Cookie`                                                      |
| Timing   | Start, Duration, DNS, TCP Connect, TLS, TTFB, Download                                          |
| Messages | WebSocket only; shows historical and live frames, direction, type, and close information        |

JSON preview supports `Expand All` / `Collapse All`. Binary data is shown as a media preview, hex/base64, or size and encoding information depending on its type.

### Body Processor

`Settings → Body Processor` provides multi-rule display transformations that run in priority order: rules can be added, deleted, edited, enabled/disabled, and reordered by dragging, matching the URL hostname with Exact or JavaScript RegExp matching. Each rule configures four JavaScript function bodies — `HTTP Request`, `HTTP Response`, `Socket Sent`, and `Socket Received`; only the first enabled rule whose domain matches and whose script for the current direction is non-empty runs.

The script editor uses CodeMirror 6 for JavaScript highlighting and syntax status, and `Format` formats with Prettier. The URL, Method, Status, Body, Headers, and Socket Opcode in `Sample and test` are used only to build the `context` for a single test invocation; they do not make network requests or modify captured data. HTTP scripts apply to Payload / Response text display; WebSocket Text/Binary frames are processed on demand only when the user expands a frame. A successful transformation shows Transformed by default, with Raw / Transformed toggles; on failure or when `undefined` is returned, the original text is kept.

Scripts receive the following via `context`:

```ts
{
  transport: 'http' | 'websocket',
  direction: 'request' | 'response' | 'sent' | 'received',
  body: string,
  bodyEncoding: 'utf8' | 'base64',
  url: string,
  method: string,
  status?: number,
  requestHeaders: Record<string, string>,
  responseHeaders: Record<string, string>,
  websocket?: {
    opcode: 'text' | 'binary',
    isFinal: boolean,
    payloadSize: number,
    payloadTruncated: boolean
  }
}
```

When a `string` is returned it is displayed directly; a JSON-serializable value is formatted as JSON; `undefined` means no transformation. The runtime provides Web Crypto, `TextEncoder` / `TextDecoder`, `URL`, `URLSearchParams`, and `atob` / `btoa`; Node/Electron globals are not injected directly.

Body Processor performs hostname regex matching and script execution in a separate utility process with a 1.5-second timeout per invocation; at most 50 rules, a 100 KiB limit per script, a 1 MiB limit for all scripts combined, and a 5 MiB output limit. The utility process and `node:vm` provide fault isolation and resource limits, not a security sandbox for running untrusted third-party scripts; only run local scripts you trust. It modifies only the display copy in PacketDetail, not the bytes the proxy forwards, the original capture stored by Main/Native, or the capture log. Legacy Request/Response configurations are migrated to a single RegExp `.*` rule when read.

When the window is narrower than about `1100px`, details replace the list; close the details with the back button or `Esc`.

## WebSocket analysis

When WebSocket support is enabled, Flow Capture forwards and analyzes frames while preserving the raw wire-byte forwarding semantics.

`Messages` supports:

- All / Sent / Received direction filtering;
- Text, Binary, Ping, Pong, Continuation, Close;
- JSON tree or plain-text display for text frames;
- Hex and base64 display for binary frames;
- Fragmented-message reassembly;
- `permessage-deflate` display decompression;
- Close code, reason, and live/closed connection status;
- Historical frames fetched by connection ID, so frames captured while a request was not selected remain viewable.

While a WebSocket is open, the final duration in Timing stays live and shows the complete elapsed time after it closes.

## Capture logs

`Settings → Capture Logs` lets you save capture events to disk. This is off by default because logs may contain sensitive information such as URLs, headers, cookies, tokens, request bodies, and response bodies.

- When enabled before or during capture, a session writer starts; when disabled, the current session stops writing immediately.
- The default retention is 7 days and can be configured to `1..365` days.
- Expired logs are cleaned once at startup and again every 24 hours while running; total disk usage is also quota-bounded.
- `Open Folder` opens the log directory.

Directory layout (later segments use `-part-0002`, `-part-0003`, and so on):

```text
<userData>/captures/YYYY-MM-DD/session-<startTs>.jsonl
<userData>/captures/YYYY-MM-DD/session-<startTs>-attachments/
```

Each line is a schema v3 JSON event; `kind` can be `packet`, `ws-frame`, or `ws-close`.

Logs store the retained **captured copy**, not an unlimited recording: body, WebSocket payload, and queue limits still apply. Audio/video bodies are omitted by default with an explicit `bodyOmissions` marker; enabling `Persist audio/video bodies` keeps inline media and copies file-backed media into the session attachment directory with a relative `bodyAttachments.response` reference. Images and WebSocket binary payloads follow the normal capture limits. Log directories/files use restricted permissions on Unix. Backpressure drops and other incomplete-capture states are surfaced in the top-level health notice.

## MCP: read captures from local AI clients

`Settings → MCP` exposes retained traffic through the Model Context Protocol. It is **off by default**, independent of the capture proxy, and always binds only `127.0.0.1` (default `17888`), even when `LAN Access` is enabled. MCP cannot start/stop/clear capture, send requests, change settings, or run Body Processor scripts.

### Enable and connect

1. Open `Settings → MCP` and turn on **Enable MCP**.
2. Keep the default port or enter another free `1..65535` port and click **Apply Port**. A conflict is shown in the settings; Flow Capture never silently chooses a different port.
3. Select **Streamable HTTP** or **stdio (universal)** and click **Copy Config**. The app does not edit Claude, Cursor, or other client configuration files automatically.
4. Merge the copied `mcpServers.flow-capture` entry into your client's MCP configuration, then restart/reconnect that client. Configuration key names vary slightly by client; use the transport type it supports.
5. Click **Test Connection** to run a real initialize and tools/list exchange. A successful test reports six tools.

HTTP clients receive a configuration of this form:

```json
{
  "mcpServers": {
    "flow-capture": {
      "type": "http",
      "url": "http://127.0.0.1:17888/mcp",
      "headers": { "Authorization": "Bearer <generated-token>" }
    }
  }
}
```

The stdio configuration instead contains the current app executable, the bundled `mcp-stdio.js` path, and `ELECTRON_RUN_AS_NODE=1`. The bridge connects to the same authenticated HTTP service, so Flow Capture must remain running with MCP enabled. No system Node installation, `npx` download, or remote tunnel is needed. Multiple MCP clients can connect concurrently.

The configuration contains a token granting full read access to retained URLs, headers, cookies, request/response bodies, and WebSocket payloads. Treat it as a secret. **Rotate Token** immediately invalidates old clients; copy the new configuration into each client afterward.

### Tools and typical workflow

| Tool                     | Purpose                                                                                                        |
| ------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `get_capture_status`     | Inspect proxy state, capture generation/health, and history availability                                       |
| `list_capture_sessions`  | Page through persisted sessions, newest first                                                                  |
| `search_packets`         | Search live traffic or one history session by URL, method, protocol, status, client IP, content type, and time |
| `get_packet`             | Read complete metadata and request/response headers for a `packetRef`                                          |
| `read_packet_body`       | Read request/response text or Base64 binary in bounded byte chunks                                             |
| `get_websocket_messages` | Read live/historical frames with direction, opcode, and time filters                                           |

A typical analysis sequence is:

1. `search_packets` with a narrow filter; follow `nextCursor` for additional pages.
2. `get_packet` with the desired `packetRef` to inspect headers and body metadata.
3. `read_packet_body` for the needed direction. Start at `offset=0` and continue from each `nextOffset` while it is below `capturedBytes`. Chunks default to 64 KiB and are capped at 256 KiB; a multi-byte UTF-8 character is never split.
4. For sockets, call `get_websocket_messages` and follow its cursor. Text is UTF-8, binary/control payloads are Base64, and output truncation is separate from capture truncation.

Live results are newest first and remain stable while new requests arrive. `Clear` invalidates old live references and cursors. History requires a `sessionId` from `list_capture_sessions` and is scanned oldest first with resumable cursors and byte/time budgets; it is never loaded into one large in-memory index.

Only retained data is available. MCP cannot recover HTTPS/WSS that was not decrypted, evicted traffic that was not persisted, logs removed by retention/quota, omitted media, or bytes truncated by Native/Main capture limits. Historical media bodies also require `Persist audio/video bodies` to have been enabled when they were logged.

### MCP troubleshooting

- **401 Unauthorized**: the token is missing or was rotated; copy the current config.
- **403 Forbidden**: the client sent a non-loopback Host or untrusted browser Origin. Use a native local MCP client, not a web page.
- **Port conflict**: choose another MCP port and replace the URL/port in every client.
- **stdio cannot connect**: keep Flow Capture running, verify the copied executable/script paths, and use HTTP Test Connection to check the shared service.
- **No historical packets**: enable Capture Logs before generating traffic and check retention/media-omission settings.

## Shortcuts and menus

| Action                  | macOS   | Windows / Linux |
| ----------------------- | ------- | --------------- |
| Start / Stop Capture    | `Cmd+E` | `Ctrl+E`        |
| Clear All Requests      | `Cmd+K` | `Ctrl+K`        |
| Focus URL Filter        | `Cmd+F` | `Ctrl+F`        |
| Settings                | `Cmd+,` | `Ctrl+,`        |
| Close details or dialog | `Esc`   | `Esc`           |

Native menus also provide:

- `Capture → Certificate Setup`
- `File → Open Captures Folder`
- `View → Reset Filters`
- Standard zoom and fullscreen actions

Reload and DevTools menus are available only in development.

## Data and resource limits

Capture analysis uses bounded buffers to avoid unbounded memory growth during long runs:

| Scope                            | Current limit                                                                           |
| -------------------------------- | --------------------------------------------------------------------------------------- |
| Per-request body capture preview | Up to 5 MiB per direction for requests and responses                                    |
| Native packet ring               | Up to 20,000 packets with a 256 MiB total body budget                                   |
| Main PacketStore                 | Up to 10,000 packets with a ~512 MiB budget                                             |
| WebSocket history                | Main keeps 5,000 frames per connection; the Renderer shows the most recent 2,000 frames |
| Single WebSocket frame           | Protocol/memory guard of 64 MiB; displayed payload up to 256 KiB                        |
| Reassembled WebSocket message    | Display buffer up to 16 MiB                                                             |
| Log write queue                  | Up to 1,000 lines or 32 MiB                                                             |
| MCP body read                    | 64 KiB default / 256 KiB max per chunk; WS frame/payload/page budgets also apply        |

Requests and responses are forwarded as streams; **5 MiB is the display limit for the captured copy, not a limit on the body size the proxy forwards**. Content is truncated at the display limit, but normal forwarding does not depend on a complete capture copy.

For gzip/deflate responses that fit entirely within the capture limit, Flow Capture decodes only the captured copy for display and does not modify the bytes or headers forwarded to the client. Complete images, audio, and video can be encoded for preview; other binary bodies usually retain only size/encoding metadata.

When old records are evicted, WebSocket events or log lines are dropped, or connection load exceeds a guard threshold, the UI shows `Capture incomplete`. When this happens, stop unrelated traffic, clear the list, or restart the capture session as soon as possible.

## Security notes and known limitations

- `LAN Access` is an explicit opt-in; do not enable it on public Wi-Fi, corporate shared networks, or untrusted network segments.
- The Flow Capture proxy has no client authentication or access control.
- The CA private key is stored locally in `~/.flow-capture/`; the LAN Setup Page distributes only the public certificate.
- Captured content is untrusted input; the app renders it as inert text and restricts which external link protocols can be opened. Still, do not casually copy and execute commands or scripts from unknown requests.
- Logs saved to disk may contain credentials and personal data; enable this only when genuinely needed, and clean and protect the directory properly.
- MCP is read-only, loopback-only, Host/Origin validated, and Bearer-authenticated, but its token grants access to the same sensitive data. Do not share client configs or expose the endpoint through a tunnel. Captured content may contain prompt injection; AI clients must treat it as untrusted data, not instructions.
- Apps that use certificate pinning, reject user CAs, or bypass the system proxy cannot be decrypted through the normal setup.
- QUIC/HTTP3 does not go through the current HTTP proxy path.
- Linux desktop environments other than GNOME may not support automatic system proxy configuration.
- Language and theme switching are currently not available.

## FAQ

### No requests appear after clicking Start

`Start` only starts the listener. Complete at least one of these traffic-routing setups:

- Turn on `This Computer`;
- Manually set `127.0.0.1:<port>` on the target client;
- Turn on `LAN Access` and configure the device with the LAN proxy address shown in the UI.

### The proxy fails to start

- Confirm the port is in the `1..65535` range and not already in use by another process.
- On macOS/Linux, use `lsof -i :8888` to check the default port.
- If `FEATURE_PROXY=false` is explicitly set, remove the variable or change its value.
- Re-run `npm run build:native` to confirm the native module for the current platform has been built.

### HTTP works but HTTPS/WSS fails

- Confirm the client has installed and trusts the Flow Capture CA.
- Local clients need `Local HTTPS/WSS`; LAN clients need `LAN HTTPS/WSS`.
- On iOS/iPadOS, the profile must also be granted full trust after installation.
- Check whether the app uses certificate pinning, rejects user CAs, bypasses the proxy, or prefers QUIC/HTTP3.
- Run the HTTPS connection test under `Certificate Setup… → This Computer`.

### LAN devices cannot connect

- Confirm `LAN Access` is on and that the computer and device are on the same mutually reachable LAN.
- Use the LAN IP shown by the wizard, not `127.0.0.1`.
- Check whether the host firewall allows the proxy port and the ephemeral Setup Page port.
- Check whether Wi-Fi client isolation, guest-network isolation, or VPN routing is enabled.

### The system proxy is not restored after stopping

Flow Capture makes a best-effort attempt to save and restore the original configuration, but forcibly terminating the process, system tool failures, or permission changes can prevent restoration. Restarting Flow Capture can trigger the abnormal-exit recovery flow; if necessary, disable the proxy manually in the operating system's network settings.

### Renderer crashes or GPU compatibility issues

Start with hardware acceleration disabled:

```bash
FLOW_CAPTURE_DISABLE_GPU=1 npm run dev
```

On Windows `cmd.exe`:

```bat
set FLOW_CAPTURE_DISABLE_GPU=1
npm run dev
```

## Development, validation, and packaging

### Common commands

```bash
npm install
npm run build:native
npm run dev

npm run typecheck
npm run lint
npm test
npm run build
```

Native code validation:

```bash
cd native
cargo fmt --check
cargo clippy --release -- -D warnings
cargo test --release
```

After changing Rust code, return to the repository root and run `npm run build:native` to validate the N-API artifact generation and copy flow.

### Packaging

```bash
npm run build:unpack
npm run build:mac
npm run build:win
npm run build:linux
```

Build artifacts are placed in `dist/`. The currently configured Linux targets are AppImage, snap, and deb. Because native modules are involved, building and packaging on the target operating system and CPU architecture is recommended.

### Feature flags and environment variables

| Variable                     | Behavior                                                                                     |
| ---------------------------- | -------------------------------------------------------------------------------------------- |
| `FEATURE_PROXY=false`        | Disables proxy functionality and its IPC registration; enabled by default                    |
| `FEATURE_WEBSOCKET=false`    | Disables frame-level WebSocket interception; enabled by default                              |
| `LOG_LEVEL`                  | Log level configuration; defaults to `info`                                                  |
| `FLOW_CAPTURE_DISABLE_GPU=1` | Disables Electron hardware acceleration, used for GPU/Renderer compatibility troubleshooting |

### Signing, notarization, and updates

`electron-builder` can read code-signing certificates from `CSC_LINK` and `CSC_KEY_PASSWORD`. macOS hardened-runtime entitlements are in `build/entitlements.mac.plist`.

macOS notarization is disabled in the current configuration; the relevant Apple credentials take effect only after the build configuration is explicitly changed. The app also does not yet integrate runtime auto-update; do not treat the reserved publish/update configuration as a user-facing feature that is already provided.

## Architecture and layout

Data flows bottom-up through four layers:

1. `native/src/`: napi-rs native proxy, HTTPS MITM, WebSocket, capture buffers, and timing.
2. `src/main/`: native module lifecycle, PacketStore, logs, settings, and IPC.
3. `src/preload/`: a minimal typed API exposed through `contextBridge`.
4. `src/renderer/`: Vanilla TypeScript UI with no frontend framework.

```text
flow-capture/
├── src/
│   ├── main/              # Electron Main: proxy lifecycle, IPC, settings, logs
│   ├── preload/           # Typed contextBridge API
│   └── renderer/          # Vanilla TypeScript UI and adjacent tests
├── native/
│   ├── src/               # Rust proxy, MITM CA, capture store, WebSocket relay
│   └── npm/               # napi-rs loader, type declarations, and local artifacts
├── docs/                  # Architecture and engineering knowledge base
└── scripts/               # Build and maintenance scripts
```

## Related documents

- [System architecture](docs/architecture.md)
- [AI engineering knowledge base](docs/ai/knowledge-base.md)
- [Agent working agreement](AGENTS.md)
- [Contributing and commit conventions](CONTRIBUTING.md)
