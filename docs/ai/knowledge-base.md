# Flow Capture AI 工程知识库

本文面向维护仓库的 AI Agent 和工程师，记录从源码核对出的项目地图、跨层契约、常见变更路径
和验证策略。系统设计细节见 [`../architecture.md`](../architecture.md)，执行规则见
[`../../AGENTS.md`](../../AGENTS.md)。源码与本文冲突时以源码为准，并同步修正文档。

## 1. 项目地图

| 区域            | 关键入口                                              | 职责                                                               |
| --------------- | ----------------------------------------------------- | ------------------------------------------------------------------ |
| Electron Main   | `src/main/index.ts`                                   | 创建安全窗口、注册 IPC、初始化 ProxyManager/日志/菜单、退出清理    |
| Proxy 编排      | `src/main/proxy/proxy-manager.ts`                     | 加载 native addon、代理生命周期、增量轮询、IPC 批处理、WS 事件转发 |
| Main 内存模型   | `src/main/proxy/packet-store.ts`                      | Packet LRU、Body/WS 帧限制、过滤、按 ID 查询                       |
| 媒体临时缓存    | `src/main/media/media-preview-cache.ts`               | 私有 session 目录、Range 重建、自定义流式协议与硬顶                |
| Body Processor  | `src/main/body-processor/`、`types/body-processor.ts` | 展示转换契约、校验、utility process、VM 执行与超时                 |
| 系统与证书      | `src/main/proxy/system-proxy.ts`、`cert-installer.ts` | 跨平台系统代理设置/恢复、CA 安装和展示                             |
| LAN 接入页      | `src/main/proxy/lan-onboarding-server.ts`             | 临时 token 页面、公开 CA 下载、iOS profile、证书指纹               |
| IPC             | `src/main/ipc/`                                       | channel 常量、输入校验、统一 `ApiResponse`、handler 注册           |
| 设置与日志      | `src/main/config/`、`src/main/logs/`                  | userData 设置、JSONL 分段日志、保留期与容量清理                    |
| Preload         | `src/preload/index.ts`、`index.d.ts`                  | `window.api.proxy` / `mediaPreview` 等最小桥接和类型声明           |
| Renderer 入口   | `src/renderer/src/renderer.ts`                        | 组件装配、状态同步、packet/WS 事件订阅                             |
| Renderer 组件   | `src/renderer/components/`                            | Header、过滤器、虚拟列表、详情、设置和证书向导                     |
| Renderer 纯逻辑 | `src/renderer/src/`                                   | URL/HTTP 工具、设备/应用分类、资源类型、WS close                   |
| Native 导出     | `native/src/lib.rs`                                   | N-API 类型与函数，代理状态和回调注册                               |
| Native 引擎     | `native/src/proxy.rs`                                 | HTTP 转发、HTTPS MITM、WS 升级/中继、阶段计时和 Body 限制          |
| Native 状态     | `native/src/capture.rs`、`events.rs`                  | 环形缓冲、单调 cursor、运行状态、ThreadsafeFunction 事件 sink      |
| Native TLS/WS   | `native/src/ca.rs`、`websocket.rs`                    | CA/叶证书、rustls 配置、RFC 6455 帧解析                            |

构建配置集中在 `package.json`、`electron.vite.config.ts`、`electron-builder.yml`、
`tsconfig.node.json`、`tsconfig.web.json`、`vitest.config.ts` 与 `native/Cargo.toml`。

## 2. 核心数据流与边界

### HTTP/HTTPS packet

1. Native 接收客户端请求；HTTPS 开启拦截时使用本地 CA 动态签发叶证书，上游 TLS 始终校验。
2. Native 转发流量，记录 DNS/TCP/TLS/TTFB/download 计时，将抓包写入内存环形缓冲。
3. ProxyManager 优先调用 `getNewPackets(cursor)` 增量拉取；旧 native 构建才回退全量快照。
4. Main 将 packet 放入 `PacketStore`，并以约 100ms 的批次向 Renderer 发送轻量
   `PacketMetadata`。
5. Renderer 虚拟列表展示元数据；用户选择 packet 后才通过 `getPacketBody(id)` 拉取 Body。

不要破坏元数据/Body 分离。HTTP Body 必须完整流式转发；Native 旁路的 UTF-8 文本、图片和
请求 Body 仍固定最多保留 5 MiB。完整音视频响应使用 5/10/20/50 MiB 可配置内存阈值（默认
5 MiB、硬顶 50 MiB）；开启大媒体流式预览后，超过阈值的完整响应写入私有临时文件，Main 只向
Renderer 返回不透明的 `flow-capture-media://` URL。缺失、空值和显式 `Content-Encoding: identity`
均按未压缩处理；只有正常读到 EOF 的文件媒体才可注册，取消、上游错误和超时必须删除部分文件并标记
不完整。Native 文件与 Main Range 组装共享同一会话配额；单文件硬顶 2 GiB、合计硬顶 5 GiB。其他
二进制 Body 仅保留 size/encoding/truncated 元数据。Native 环形缓冲同时受 20,000 packet 和
256 MiB Body 预算约束，Main 的 PacketStore 还会执行自身的内存、单包 Body 和数量限制。修改限制
时必须同时评估转发正确性、native 内存、临时磁盘、Main 内存、IPC 复制和详情渲染。

### WebSocket

- Native 完成 upgrade 后负责双向 relay 和帧解析，必须优先保持线上字节完整与转发可用。
- 明文 `ws://` 既可能以 absolute-form `GET ws://...` 到达，也可能先由客户端发送
  `CONNECT host:port`，再在隧道内发送 origin-form WebSocket GET。CONNECT 路径必须先识别
  明文 `GET ` 并复用 HTTP/WebSocket service；不得一律按 TLS 或透明 TCP 处理。
- 单帧线上数据仍完整 relay；传给 JS/Renderer 的 payload preview 最多 256 KiB，并通过
  `payloadTruncated` 标记截断。
- `open` 形成连接 packet；`frame` 和 `close` 经有界异步桥接队列、专用投递线程和
  ThreadsafeFunction 到 Main，再发 IPC 事件。桥接队列上限为 256；队列满时 Tokio producer 必须
  异步等待、让出 runtime worker，阻塞式 napi 入队只能发生在专用 OS 线程。不得在 Tokio worker
  上调用 Blocking，也不得使用 NonBlocking 静默丢弃帧或生命周期事件。HTTPS/WSS scope 关闭后，
  尚未投递的 WSS `open`/`frame` 必须按 MITM generation 丢弃；已经投递 `open` 的连接仍投递且仅投递
  一次 `close`，避免 UI 留下永久活跃连接。
- Renderer 只实时追加当前连接的帧；选中连接时通过 `getWsFrames(id)` 补齐历史帧。
- 关闭事件会补充 duration、close code 和 reason。异常断开语义不得与正常 Close 帧混淆。

### 日志、设置与系统状态

- 设置存于 `<userData>/settings.json`：端口、本机自动抓取、本机 HTTPS/WSS 拦截、LAN
  HTTPS/WSS 拦截、LAN 访问、日志持久化、日志保留天数、音视频 Body 持久化开关、日志容量上限、
  音视频预览内存阈值、大媒体流式预览开关，以及 Body Processor 全局开关、有序规则列表和
  revision。规则包含单规则开关、Exact/RegExp hostname matcher 与 HTTP/Socket 四方向脚本。预览
  阈值只允许 5/10/20/50 MiB，默认 5 MiB；大媒体流式预览默认开启，设置保存后立即影响未来流量，
  不改写既有 packet。默认本机自动抓取、本机与 LAN HTTPS/WSS、LAN 访问、日志持久化、音视频
  Body 持久化和 Body Processor 均关闭；日志保留 7 天，总容量默认 1,024 MiB（合法范围
  100..102400 MiB）；非法、缺失或损坏值回退默认配置。
- 抓包日志存于 `<userData>/captures`，JSONL schema 为 v3；目录权限为 `0700`、文件为 `0600`。每个
  session 从 `session-<timestamp>.jsonl` 开始，约 64 MiB 后轮转为 `-part-0002` 等后续分段。默认在
  写盘前省略 `audio/*`、`video/*` Body（缺失或 `application/octet-stream` MIME 时按常见扩展名
  回退），但保留 Header、Size、Encoding、Range 等元数据，并写入 `bodyOmissions`。开启媒体持久化
  后，内联 Body 保留在 packet；文件媒体先复制到同日 `session-<timestamp>-attachments/`，再通过
  `bodyAttachments.response` 的相对路径、size、encoding 引用。复制失败必须记录
  `media-attachment-failed`，不得只删除私有路径后静默丢失内容。该策略不修改 PacketStore 对象，不
  影响实时 Preview，也不处理图片 Body 或 WebSocket binary frame。
- writer 背压队列最多 1,000 行 / 32 MiB，超过后丢弃并通过 capture health 暴露计数；异步附件复制与
  packet/WS 记录使用同一串行队列，Clear 清理临时媒体前必须等待队列。日志清理同时执行自然日保留期
  和总容量配额：只识别严格日期目录下的 session JSONL 与附件目录，统计二者总量并按 session 整组
  删除最旧的已关闭数据；配额清理必须保护活动/关闭中的会话并忽略未知文件和 symlink。若受保护数据
  本身已超过配额，暂停后续持久化并计入 `logLinesDropped`，直到配额可重新满足。
- 代理 listener、本机系统代理、LAN 暴露和 HTTPS/WSS MITM 是独立状态。本机抓取开关可在
  listener 运行时切换且不重启 native；LAN 开关改变 bind address，运行时切换需要重启 listener；
  本机与 LAN HTTPS/WSS 开关运行时独立生效，Native 根据 accepted connection 的来源 IP
  选择 loopback 或非 loopback 策略。HTTPS/WSS 开关通过各 scope 独立 generation 使既有 MITM
  keep-alive/WSS 会话立即失效，关闭再快速开启不得恢复旧会话；尚未入库的 HTTPS 请求和未投递的
  WSS open/frame 丢弃，历史记录保留。另一 scope、HTTP 和明文 `ws://` 不受影响。
- 系统代理是外部状态，仅在代理运行且本机抓取启用时配置。启用前将原状态原子写入
  `<userData>/system-proxy-restore.json`（`0600`）；正常退出、异常退出和下次启动都会尝试恢复。
  部分恢复失败时必须保留恢复文件；若用户/其他程序已改动代理，不得用旧快照覆盖。
- LAN 模式绑定 `0.0.0.0`，等同向局域网开放无认证代理，必须保持明确用户选择。
- LAN 模式运行时同时启动临时 onboarding HTTP server：每次启动生成新的 128-bit token 路径，
  只提供公开 CA 的 PEM、DER/CRT 和 iOS `.mobileconfig`，不得暴露私钥。状态通过
  `ProxyStatus.lanOnboarding` 向 Renderer 提供代理地址、setup URL 和 SHA-256 指纹；接入页失败
  不应中断抓包，停止代理或关闭 LAN 时必须释放 server/socket。
- Body Processor 只处理 PacketDetail 展示副本，不得修改 Native/Main 保存的数据、代理转发字节或
  日志。HTTP UTF-8 Body 在按需获取后处理；WebSocket Text/Binary frame 仅在展开时按需处理，
  continuation 与 control frame 不进入脚本。规则按顺序以 URL hostname 做 Exact/JavaScript RegExp
  匹配，仅首条已启用、匹配且当前方向脚本非空的规则生效。RegExp 匹配与用户脚本均交给独立
  Electron utility process，在受限 `node:vm` context 中执行；超时必须终止 worker。该隔离只用于
  故障和资源控制，用户脚本必须视为受信任本地配置，不得宣称可安全执行不可信第三方代码。
  返回 `undefined` 时展示原文，失败时回退 Raw 并显示错误。旧 Request/Response 字段读取时迁移为
  一条 RegExp `.*` 规则。

## 3. 跨层契约

### IPC 与类型

- `src/main/types/proxy.ts` 是 TypeScript 跨进程模型的唯一真源，包括 `CapturedPacket`、
  `PacketMetadata`、`PacketBodies`、`PacketSnapshot`、`CaptureHealth`、`ProxyStatus`、
  `PacketFilter`、`ApiResponse` 和 WS 类型。
- `src/main/ipc/channels.ts` 是 channel/event 名称真源。调用结果统一为可判别的
  `ApiResponse<T>`；生产环境错误信息需保持清洗后的稳定错误码，不泄漏内部路径或堆栈。
- Main handler 只接受已授权的顶层 renderer/frame；Preload 只转发允许的参数和事件，并为每个
  监听器返回 unsubscribe。Renderer 不直接 import Electron，也不访问文件系统、shell 或 native
  addon。

新增 IPC 时按以下顺序完成：

1. 在 channel 常量中声明名称，并在 `validation.ts` 增加边界校验（如需要）。
2. 在 handler 中调用 Main 服务并返回 `ApiResponse`，补成功、非法输入和服务失败测试。
3. 在 `src/preload/index.ts` 暴露最小方法，并同步 `src/preload/index.d.ts` 和 preload 测试。
4. Renderer 只消费 preload API；事件订阅必须在组件/页面销毁时取消。

### Native / JavaScript

- `native/src/lib.rs` 的 Rust `snake_case` 字段由 napi-rs 暴露为 JS `camelCase`，必须与
  `src/main/types/proxy.ts` 和 ProxyManager 的兼容接口一致。
- Main 动态加载运行时解析出的 `native/npm/index.js`，不要改成静态 ESM import。
- 修改 Rust 后 `npm run dev` 不会自动重编；必须执行 `npm run build:native` 更新
  `native/npm/` 产物并验证加载。
- `getNewPackets` 的 cursor 是单调捕获总数，不是当前环形缓冲长度；清空和溢出逻辑必须保持
  增量消费正确。Native 还通过 `getCaptureStats()` 暴露 packet/body/WS/连接过载降级计数。
- 完整抓取到的 gzip/deflate 响应 preview 会在 Native sidecar 中解压后再做文本/媒体分类；
  客户端收到的压缩字节和响应头不变。压缩体超出抓取上限或解码失败时回退为原始 binary。
- 上游 TLS 使用 rustls 0.23 + webpki roots 校验；所有连接必须继续走 `connect_upstream` 的
  DNS/connect/handshake timeout 与重试路径。HTTP 总 deadline 为 10 分钟，初始 header/DNS 为 10s，
  TLS/Hyper handshake 为 15s，TTFB/body idle 为 30s；header 上限 64 KiB，WS 单 header line 8 KiB。
- Native 并发边界为 1,024 个活动连接和 256 个 HTTP 请求；请求 permit 必须持有到双向 Body
  流结束，不能只覆盖 response headers。

### Renderer

- UI 是手写组件类，不使用 React/Vue。沿用 `new Component(...).getElement()`、显式事件清理和
  现有 CSS/i18n 结构；DOM、样式、键盘和 a11y 规范见 [`../ui-dom-guidelines.md`](../ui-dom-guidelines.md)。
- 列表负责虚拟滚动、排序、分组、资源类型过滤和 Waterfall 活动区间时间过滤；服务端过滤不要
  重复搬到 Renderer。顶部时间选区采用闭区间相交语义，拖动过程必须按 animation frame 合并重算。
- `components/waterfall-overview.ts` 是 Waterfall 范围裁剪、区间相交、五阶段布局、排序值和瓶颈
  识别的纯逻辑来源。Renderer 只展示 Native 提供的 DNS/connect/TLS/TTFB/download，不伪造浏览器
  内部 Queueing、Stalled、Request Sent 或 Initiator 调度阶段。
- 抓包内容来自任意网络端点，写入 DOM 必须使用安全文本 API；唯一 `innerHTML` 白名单是
  `PacketDetail` 写入 `Prism.highlight()` 的受控输出。
- snapshot/live packet 事件携带 generation，Renderer 必须忽略 clear 前的旧批次并按 ID upsert；
  inline `base64` 媒体 Body 只能通过受限的 Blob URL 和 `img`/`audio`/`video` 元素预览；大音视频则
  直接交给 `<audio>` / `<video>` 加载 Main 注册的 `flow-capture-media://` URL，Renderer 不得看到或
  拼接本地路径。`binary`、截断 Body 必须显示 metadata 占位。HTTP 206 媒体不得把单个 Range 当作
  完整文件播放；Main 按完全一致的 URL、总长度与可用的 ETag/Last-Modified 聚合同一实体的已保留
  分段，仅在覆盖完整后生成预览。实体不超过当前内存阈值时重建 Base64；更大实体仅在流式开关开启且
  不超过 2 GiB / 5 GiB 硬顶时写入 session 临时文件。客户端提前取消的响应按实际捕获的连续前缀参与
  覆盖，匹配同一实体的 304 可复用聚合结果；内联和磁盘组装都必须校验重叠字节一致，原始单包 Body
  语义保持不变。Clear、Stop、Quit 只清理当前 session。每个 session 的 owner marker 每分钟刷新；
  启动时保留新鲜或 PID 仍存活的其他实例，managed marker 失活 24 小时且 PID 已不存在后才清理；legacy/malformed
  目录因无法确认所有者而保留。清理后的旧 packet 预览应返回 cache-evicted，而不是暴露路径。
- 可见行为要覆盖加载态、空态、错误态、键盘操作和窄窗口布局；不要只验证理想鼠标路径。

## 4. 常见变更指南

| 变更                  | 必查范围                                                                    | 重点风险                                                    |
| --------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------- |
| 新增/修改 packet 字段 | Rust struct、TS 类型、ProxyManager 映射、PacketStore、列表/详情、日志和测试 | casing、可选值兼容、IPC 体积、旧日志数据                    |
| 新增 IPC 能力         | channels、validation、handlers、preload 实现/声明、renderer、三层测试       | 参数注入、错误泄漏、监听器泄漏                              |
| 新增设置项            | `PersistedSettings` 默认值/清洗、IPC、Preload、设置 UI、测试                | 旧 settings.json 迁移、非法值回退                           |
| 修改代理生命周期      | ProxyManager、native 状态、system-proxy、Main 退出路径                      | 端口占用、重复启动、退出恢复、竞态                          |
| 修改 HTTPS/证书       | `ca.rs`、`proxy.rs`、cert installer/wizard                                  | 私钥权限、上游验证、平台信任库、安全默认值                  |
| 修改 WebSocket        | `proxy.rs`、`websocket.rs`、`events.rs`、PacketStore、IPC、详情组件         | relay 优先、分片/控制帧、内存上限、异常关闭                 |
| 修改过滤/分组         | PacketStore、filter bar、packet list、device/resource 分类                  | 服务端/客户端职责混淆、缓存失效、10k 数据性能               |
| 修改日志              | log writer/manager/cleaner、设置、退出流程                                  | 写入背压、轮转顺序、会话保护、保留期/配额边界、敏感数据落盘 |
| 修改 Body Processor   | 类型、校验、manager/worker、IPC、Preload、Settings、PacketDetail、测试      | 脚本隔离、超时、输出上限、Raw 回退、打包路径                |
| 修改打包              | builder 配置、native/worker 路径、scripts、CI                               | 平台产物名、asar/extraResources、签名和 native ABI          |

## 5. 已知约束与排障入口

- 代理无法启动：先检查端口、`FEATURE_PROXY`、native 产物是否存在，以及 ProxyManager 的动态
  加载路径；Rust 改动后先重建 native。
- 本机无流量：确认 `This Computer` 已开启且 `localCaptureActive` 为 true；若只关闭了本机抓取，
  listener 仍可能正常服务手动代理或 LAN 客户端。
- HTTPS/WSS 无流量：确认客户端来源对应的 Local 或 LAN HTTPS/WSS intercept 已开启、客户端
  代理指向正确地址、CA 已安装并受信任；intercept 关闭时新的 TLS CONNECT 仅透传，对应 scope
  的既有 MITM HTTPS/WSS 连接也会断开，因此不会继续产生可展示的新 HTTPS/WSS 数据。明文
  `ws://` 不依赖该开关；部分客户端会将其放进 CONNECT，Native 会识别隧道内的 `GET ` 后进入
  普通 WS 捕获路径。
- 手机无法连接：确认 LAN access 已开启、setup URL/QR 状态为 ready、手机和电脑同网段、展示的
  LAN IP 正确且系统防火墙允许代理端口及临时接入页端口。iOS 安装 profile 后还需在
  Certificate Trust Settings 开启 full trust；Android App 必须允许 user-installed CA。证书
  Pinning、QUIC/HTTP3、忽略 Wi-Fi 代理的 App 不在支持范围；问题解决后建议关闭 LAN access。
- packet 列表缺失：检查 native cursor、轮询是否启动、PacketStore 淘汰、Main 过滤和 Renderer
  资源过滤，不要直接改成高频全量拉取。
- WS 帧缺失：分别检查 native feature flag、upgrade 校验、ThreadsafeFunction、Main 事件转发和
  选中连接后的历史帧拉取。
- Renderer 卡顿：优先检查 batch、虚拟列表、分类缓存和大字符串渲染，不要通过提高 IPC 频率解决。
- 测试默认是 Node 环境；涉及真实 Electron、系统代理、证书信任库或平台打包的行为仍需手工或
  目标平台集成验证。

## 6. 验证矩阵

| 改动范围             | 最小验证                                                           |
| -------------------- | ------------------------------------------------------------------ |
| Markdown/配置说明    | 相对链接检查；对改动文件执行 `npx prettier --check ...`            |
| Renderer 纯逻辑/组件 | 相关 Vitest + `npm run typecheck:web` + `npm run lint`             |
| Main/Preload/IPC     | 相关 Vitest + `npm run typecheck:node` + `npm run lint`            |
| 共享契约/跨层行为    | `npm test` + `npm run typecheck` + `npm run lint`                  |
| Rust/native          | `cargo fmt --check` + release clippy/test + `npm run build:native` |
| 构建或资源路径       | `npm run build`，再按目标平台运行 unpack/打包烟测                  |

CI 的正式门禁是 Node 侧 `lint`、`typecheck`、Vitest，以及 Rust 侧 release clippy 和 test，均在
macOS、Windows、Linux 执行。无法在本机覆盖的平台行为，应在结果中明确剩余风险。
