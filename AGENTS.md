# Flow Capture Agent 指南

本文件是仓库内 AI 编程 Agent 的统一工作入口。项目事实和维护路径见
[`docs/ai/knowledge-base.md`](docs/ai/knowledge-base.md)，系统设计见
[`docs/architecture.md`](docs/architecture.md)。源码与文档冲突时以源码为准，并在同一改动中更新文档。

## 项目概览

Flow Capture 是 Electron + TypeScript + Rust 实现的跨平台 HTTP/HTTPS/WebSocket
抓包分析工具。数据自下而上经过四层：

1. `native/src/`：napi-rs 原生代理、HTTPS MITM、WebSocket、抓包缓冲与计时。
2. `src/main/`：原生模块生命周期、PacketStore、日志、设置和 IPC。
3. `src/preload/`：通过 `contextBridge` 暴露最小类型化 API。
4. `src/renderer/`：Vanilla TypeScript UI，无前端框架。

## 工作约定

- 修改前先阅读目标代码、相邻测试及相关配置；不要根据 README 或旧文档猜测实现。
- 保持改动聚焦，遵循既有目录、命名、错误响应、组件类和测试模式，不引入无必要抽象。
- 不覆盖或回退用户已有改动；发现无关变更时保持原状。
- Renderer 接收的 URL、Header、Body 等抓包内容均不可信，不得绕过转义或放宽外链协议限制。
- 保持 `contextIsolation` 与 sandbox 边界；Renderer 不得直接使用 Node/Electron API。
- LAN 访问必须保持显式 opt-in。`0.0.0.0` 会暴露无认证代理和 MITM 能力，不得改为默认开启。
- Native 上游连接沿用 `connect_upstream` 及其超时/重试策略，不要退回裸 `TcpStream::connect`。
- Rust 字段经 napi-rs 从 `snake_case` 映射到 JS `camelCase`。跨层字段修改必须同步核对两侧契约。

## 关键契约

- 跨进程数据类型：`src/main/types/proxy.ts`。
- IPC 名称：`src/main/ipc/channels.ts`；新增或改动 channel 时同步 Main handler、Preload API、
  `src/preload/index.d.ts`、Renderer 调用和测试。
- Native JS 接口：`native/src/lib.rs` 与生成/包装后的 `native/npm/index.d.ts`、`native/npm/index.js`。
- 包列表仅传 `PacketMetadata`，请求/响应体通过 `getPacketBody(id)` 按需获取；不要把大 Body
  重新放回实时 IPC 批次。
- WebSocket open 元数据随 packet 批次发送，frame/close 走实时事件；历史帧按连接 ID 按需获取。
- URL、method 与时间过滤在 Main 的 `PacketStore` 执行（`PacketFilter` 无 status 字段）；资源类型、视图和分组在 Renderer 执行。
- 设置存于 Electron `userData/settings.json`，读取和写入均为 best-effort，并需保留损坏配置回退默认值的行为。

## 常用命令

```bash
npm install                 # 安装依赖；会执行 electron-builder install-app-deps
npm run build:native        # Rust 改动后重建并复制原生产物到 native/npm/
npm run dev                 # 启动 electron-vite 开发环境
npm run lint                # ESLint
npm run typecheck           # node + web 两套 TypeScript 工程
npm test                    # Vitest，Node 环境
npm run build               # typecheck + electron-vite build
cd native
cargo fmt --check
cargo clippy --release -- -D warnings
cargo test --release
```

不要对整个仓库运行会重写无关文件的格式化命令。优先对本次改动文件执行 Prettier；Rust 使用
`cargo fmt --check` 验证，确需格式化时只处理相关改动。

## 按改动范围验证

- 纯文档：检查相对链接和命令；对改动 Markdown 执行 Prettier 检查。
- Main/Preload/Renderer：至少运行相关 Vitest、`npm run typecheck`、`npm run lint`。
- IPC 或共享类型：除上述命令外，检查 Main → Preload → Renderer 全链路及失败响应。
- Rust：运行 `cargo fmt --check`、`cargo clippy --release -- -D warnings`、
  `cargo test --release`，并执行 `npm run build:native` 验证 N-API 产物。
- 打包和 native 资源路径：运行 `npm run build`，必要时再运行目标平台的 `build:unpack` 或打包命令。

完成后说明改了什么、实际执行的验证及未覆盖风险。
