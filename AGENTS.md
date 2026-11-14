# Flow Capture Agent Guide

This file is the unified entry point for AI coding agents working in this repository. For project facts and maintenance paths see [`docs/ai/knowledge-base.md`](docs/ai/knowledge-base.md); for system design see [`docs/architecture.md`](docs/architecture.md). If the source and documentation conflict, the source wins, and the documentation must be updated in the same change.

## Project overview

Flow Capture is a cross-platform HTTP/HTTPS/WebSocket capture and analysis tool implemented with Electron + TypeScript + Rust. Data flows bottom-up through four layers:

1. `native/src/`: napi-rs native proxy, HTTPS MITM, WebSocket, capture buffers, and timing.
2. `src/main/`: native module lifecycle, PacketStore, logs, settings, IPC, and the read-only MCP service.
3. `src/preload/`: a minimal typed API exposed through `contextBridge`.
4. `src/renderer/`: Vanilla TypeScript UI with no frontend framework.

A companion MCP path in `src/main/mcp/` exposes retained Main/history data through local Streamable HTTP and a packaged stdio bridge; it does not pass through the Renderer.

## Working conventions

- Read the target code, adjacent tests, and relevant configuration before changing them; do not guess the implementation from the README or old documentation.
- Keep changes focused and follow the existing directory, naming, error-response, component-class, and test patterns; do not introduce unnecessary abstractions.
- Do not overwrite or revert the user's existing changes; leave unrelated changes untouched.
- Captured content received by the Renderer — URLs, headers, bodies, and so on — is untrusted; do not bypass escaping or relax external-link protocol restrictions.
- Preserve the `contextIsolation` and sandbox boundaries; the Renderer must not use Node/Electron APIs directly.
- LAN access must remain an explicit opt-in. `0.0.0.0` exposes an unauthenticated proxy and MITM capability and must not be enabled by default.
- Native upstream connections must keep using `connect_upstream` and its timeout/retry policy; do not fall back to a bare `TcpStream::connect`.
- Rust fields are mapped by napi-rs from `snake_case` to JS `camelCase`. Cross-layer field changes must verify the contract on both sides.

## Commit messages

Follow the commit conventions in [`CONTRIBUTING.md`](CONTRIBUTING.md). At minimum:

- Use Conventional Commits in English: `<type>(<scope>): <subject>`, imperative, lowercase after the colon, at most 72 characters, no trailing period.
- Use an allowed type (`feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`) and a lowercase scope naming the affected area (`main`, `preload`, `renderer`, `native`, `ipc`, `proxy`, `mcp`, `ui`, `deps`, ...).
- Write a detailed body for any non-trivial change: blank line after the subject, wrapped near 72 columns, explaining what changed and why rather than restating the diff.
- Mark incompatible changes with `!` and a `BREAKING CHANGE:` footer; put issue references in the footer.
- Keep one logical change per commit, do not leave `WIP`/`fixup!` commits, and do not add AI or tool attribution trailers unless explicitly requested.

## Key contracts

- Cross-process data types: `src/main/types/proxy.ts`.
- IPC names: `src/main/ipc/channels.ts`; when adding or changing a channel, update the Main handler, Preload API, `src/preload/index.d.ts`, Renderer calls, and tests together.
- Native JS interface: `native/src/lib.rs` and the generated/wrapped `native/npm/index.d.ts` and `native/npm/index.js`.
- Packet lists carry only `PacketMetadata`; request/response bodies are fetched on demand via `getPacketBody(id)`; do not put large bodies back into real-time IPC batches.
- WebSocket open metadata is sent with packet batches, while frame/close events use real-time events; historical frames are fetched on demand by connection ID.
- URL, method, and time filtering run in Main's `PacketStore` (`PacketFilter` has no status field); resource type, view, and grouping run in the Renderer. MCP-specific status/protocol/device filters live in `src/main/mcp/capture-query.ts` and must not be added to `PacketFilter`.
- MCP contracts live in `src/main/types/mcp.ts`. The server is read-only, off by default, loopback-only, and Bearer-authenticated; credentials live separately in `userData/mcp-credentials.json` (`0600` on Unix). Never expose private media/log paths, the MCP token, mutation tools, or unbounded body/frame responses.
- Live and historical `packetRef`/cursor values are opaque and generation/session/location aware. Preserve bounded body chunks, WebSocket page budgets, history scan budgets, and explicit truncation/eviction/omission states.
- Settings live in Electron `userData/settings.json`; reads and writes are best-effort, and the behavior of falling back to defaults for corrupt configuration must be preserved.

## Common commands

```bash
npm install                 # Installs dependencies; runs electron-builder install-app-deps
npm run build:native        # Rebuilds after Rust changes and copies native artifacts to native/npm/
npm run dev                 # Starts the electron-vite development environment
npm run lint                # ESLint
npm run typecheck           # Both TypeScript projects: node + web
npm test                    # Vitest, Node environment
npm run build               # typecheck + electron-vite build
cd native
cargo fmt --check
cargo clippy --release -- -D warnings
cargo test --release
```

Do not run repository-wide formatting commands that rewrite unrelated files. Prefer Prettier on the files changed in this change; verify Rust with `cargo fmt --check`, and when formatting is genuinely required, only handle the relevant changes.

## Validate by change scope

- Docs only: check relative links and commands; run Prettier checks on changed Markdown.
- Main/Preload/Renderer: at minimum run the relevant Vitest, `npm run typecheck`, and `npm run lint`.
- IPC or shared types: in addition to the above, verify the full Main → Preload → Renderer chain and failure responses.
- MCP: run real official-client HTTP and stdio initialize/list/call tests, auth/Host/Origin tests, live/history/body/WS tests, `npm run build`, and `npm run build:unpack` for the packaged stdio path.
- Rust: run `cargo fmt --check`, `cargo clippy --release -- -D warnings`, and `cargo test --release`, and run `npm run build:native` to verify the N-API artifacts.
- Packaging and native resource paths: run `npm run build`, and if necessary run the target platform's `build:unpack` or packaging command.

When done, explain what changed, which validations were actually run, and any remaining risk that was not covered.
