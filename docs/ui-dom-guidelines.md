# Renderer UI / DOM 规范

本文定义 `src/renderer/` 的 DOM、样式、交互和可访问性约束。Renderer 使用 Vanilla
TypeScript；新增 UI 应复用现有 primitive，不引入并行的组件体系。

## 1. 安全边界

- URL、Header、Body、WebSocket payload、设备名和应用名均视为不可信输入。
- 默认使用 `textContent`、`createTextNode()`、属性 setter 和类型化 DOM API；不得通过模板字符串
  拼接不可信 HTML。
- 禁止 `outerHTML`、`insertAdjacentHTML()`、`document.write()` 和非白名单 `innerHTML` 写入。
- 唯一 `innerHTML` 白名单是 `PacketDetail` 将 `Prism.highlight()` 的返回值写入新建的 `<code>`；
  输入不得绕过 Prism 或复用该路径渲染任意 HTML。
- Renderer 不直接访问 Node/Electron API，只通过 `window.api` 使用 Preload 暴露的最小接口。
- 外链继续使用受控协议；新窗口必须设置 `noopener,noreferrer`。

## 2. 结构与命名

- 优先使用语义元素：页面主体用 `main`，标题用正确层级的 heading，操作使用 `button`，字段使用
  `label`，键值数据使用 `table`，步骤使用 `ol`。
- 只有原生语义不足时才增加 ARIA；不要用 `div` 模拟按钮、选项卡或菜单项。
- 共享 primitive 使用 `ui-*` 前缀，并采用 `block__element--modifier`：例如
  `ui-dialog__footer`、`ui-button--danger`。
- 业务组件沿用稳定 block 名：`packet-*`、`detail-*`、`filter-*`、`ws-*`。不要引入仅描述
  颜色或位置的类名。
- 稳定状态使用语义属性：
  - 控件开关状态：`aria-pressed`、`aria-selected`、`aria-expanded`、`aria-current`。
  - 页面装配状态：`data-state`、`data-detail-view`、`data-node-type`。
  - `hidden` 控制不参与布局/可访问性树的内容；不要用 inline `display` 模拟。
- `.active`、`.selected` 等旧类只作为兼容选择器；新逻辑以 ARIA/data 属性为状态源。

## 3. 样式体系

样式从 `src/renderer/styles/index.css` 单入口加载，按以下职责拆分：

- `tokens.css`：颜色、字号、间距、圆角、阴影、z-index、动效。
- `base.css`：reset、基础元素和通用可访问性样式。
- `primitives.css`：button、input、badge、dialog、notice 等共享 primitive。
- `shell.css`：应用壳、工具栏、过滤器、主区域和响应式切换。
- `packet-list.css`、`packet-detail.css`、`overlays.css`：功能组件样式。

约束：

- 颜色只能在 `tokens.css` 定义；组件使用 `var(--ui-*)`，不得新增裸 hex/rgb/hsl 等值。
- 间距、字号、圆角和层级优先使用 Token。只有与数据直接相关的连续值可以动态计算。
- TypeScript 禁止 `.style.width`、`.style.display`、`style` attribute 等直接写入。
- 动态几何值通过局部 CSS custom property 传递，例如 `--packet-row-top`、
  `--waterfall-width`、`--timing-width`；custom property 必须以 `--` 开头。
- 禁止常规 `!important`。唯一白名单是 `prefers-reduced-motion` 中覆盖第三方/既有动效的全局降级。
- 图标从 `src/renderer/ui/icons.ts` 获取，不复制散落的 SVG 字符串。

## 4. 交互与键盘契约

### Dialog

- 使用 `createDialogShell()`、`confirmDialog()`、`promptDialog()`；禁止浏览器原生
  `alert()`、`confirm()`、`prompt()`。
- 使用原生 `<dialog>`，提供可访问名称。打开后聚焦首个可操作项，关闭后恢复触发元素焦点。
- `Escape` 关闭；非阻断流程默认允许点击 backdrop 关闭。高风险流程按调用方需求禁用 backdrop。

### Tabs

- 容器使用 `role="tablist"`，按钮使用 `role="tab"`，内容使用 `role="tabpanel"`。
- `aria-controls` / `aria-labelledby` 必须互相对应，只允许当前 tab 的 `tabIndex=0`。
- 支持 `ArrowLeft`、`ArrowRight`、`Home`、`End`，切换后同步选择状态和焦点。

### Packet grid

- 列表使用 `grid` / `row` / `columnheader` / `gridcell`，排序列同步 `aria-sort`。
- 行选择和分组展开分别使用 `aria-selected`、`aria-expanded`；焦点与选择状态相互独立。
- 数据行使用 roving tabindex，任意时刻最多一个可见行 `tabIndex=0`；`ArrowUp` / `ArrowDown`、
  `Home` / `End` 只移动焦点，`Enter` / `Space` 才激活当前行。
- `aria-rowcount` 包含表头行；表头 `aria-rowindex=1`，数据行从 2 开始连续编号。
- 虚拟化回收的行必须 `hidden`，滚动窗口变化后同步 tab stop、`aria-rowcount` 和
  `aria-rowindex`。

### Tree

- JSON 预览使用 `tree` / `treeitem` / `group`，维护 `aria-level` 和 `aria-expanded`。
- 使用 roving tabindex；支持 `ArrowUp`、`ArrowDown`、`ArrowLeft`、`ArrowRight`、`Home`、`End`。
- 折叠节点的子项必须 `hidden`，不能继续进入键盘序列。

### Menu

- 上下文菜单使用 `role="menu"` 和真实 `button[role="menuitem"]`。
- 打开时聚焦首项；支持 `ArrowUp`、`ArrowDown`、`Home`、`End`、`Escape`；关闭后恢复焦点。
- 分隔符使用 `role="separator"`，不进入焦点序列。

## 5. 布局与响应式

- Electron 窗口和 `#app` 的最小尺寸统一为 `900 × 640`。
- `900–1099px`：选择请求后详情替换列表，详情头显示“返回列表”按钮。
- `>=1100px`：请求列表与详情左右分屏；未选择请求时列表占满主区域。
- 主区域及其直接子项必须设置正确的 `min-width: 0` / `min-height: 0`，滚动由功能容器负责，
  不允许页面 body 出现双滚动条。
- 工具栏和过滤器在最小宽度下必须保持主要操作可用；次级横向选项可在自身容器滚动。
- 数据表横向滚动时表头和数据列必须同步；PacketList 容器宽度 `<974px` 时隐藏逐请求
  Waterfall 列，但顶部总览和时间选区必须保留，名称、状态、方法、类型、大小和耗时保持可见。
- Waterfall 时间轨道支持 `Enter` / `Space` 创建全范围选区并聚焦起点手柄；首尾手柄使用
  `role="slider"`，支持 `ArrowLeft` / `ArrowRight` 微调、`Shift` + 方向键大步调整、`Escape`
  清除。鼠标同时支持创建、调整、平移和双击重置。
- 所有新增状态都应考虑 loading、empty、error、disabled、focus-visible 和 reduced-motion。

## 6. 测试与门禁

- DOM/键盘行为使用 Vitest + jsdom 测试，至少覆盖角色、ARIA 状态、焦点移动、关闭后焦点恢复。
- 核心组件使用 `axe-core`；jsdom 不提供可靠的绘制信息，因此自动测试禁用
  `color-contrast`，颜色对比仍需人工检查。
- `npm run lint:ui` 检查原生 dialog、HTML 字符串注入、直接 style 写入、裸颜色和非白名单
  `!important`；它已包含在 `npm run lint` 中。
- 不使用截图测试作为门禁。涉及布局或视觉的改动需在真实 Electron 窗口检查最小尺寸、
  `1099/1100px` 断点、长 URL/Header/Body、键盘焦点和各平台字体渲染。

## 7. 提交检查清单

- [ ] 不可信内容全部通过安全 DOM API 渲染；未新增 `innerHTML` 路径。
- [ ] 使用现有 primitive、Icon Registry、Token 和状态属性。
- [ ] 鼠标、键盘、焦点恢复、loading/empty/error 状态完整。
- [ ] `900 × 640`、`1099px`、`1100px` 布局已检查。
- [ ] 已补充相关 Vitest 和 axe 测试。
- [ ] 已执行 `npm test`、`npm run typecheck`、`npm run lint`、`npm run build`。
