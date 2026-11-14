# Renderer UI / DOM Guidelines

This document defines the DOM, styling, interaction, and accessibility constraints for `src/renderer/`. The Renderer uses Vanilla TypeScript; new UI should reuse existing primitives and must not introduce a parallel component system.

## 1. Security boundaries

- URLs, headers, bodies, WebSocket payloads, device names, and app names are all untrusted input.
- Use `textContent`, `createTextNode()`, property setters, and typed DOM APIs by default; do not build untrusted HTML through template strings.
- `outerHTML`, `insertAdjacentHTML()`, `document.write()`, and non-allowlisted `innerHTML` writes are forbidden.
- The only `innerHTML` allowlist is `PacketDetail` writing the return value of `Prism.highlight()` into a newly created `<code>`; input must not bypass Prism or reuse that path to render arbitrary HTML.
- The Renderer must not access Node/Electron APIs directly; it uses only the minimal interface exposed by Preload through `window.api`.
- External links continue to use controlled protocols; new windows must set `noopener,noreferrer`.

## 2. Structure and naming

- Prefer semantic elements: `main` for the page body, correctly leveled headings for titles, `button` for actions, `label` for fields, `table` for key-value data, and `ol` for steps.
- Add ARIA only when native semantics are insufficient; do not simulate buttons, tabs, or menu items with `div`.
- Shared primitives use the `ui-*` prefix and `block__element--modifier`, e.g. `ui-dialog__footer`, `ui-button--danger`.
- Feature components keep stable block names: `packet-*`, `detail-*`, `filter-*`, `ws-*`. Do not introduce class names that only describe color or position.
- Use semantic attributes for stable state:
  - Control toggle state: `aria-pressed`, `aria-selected`, `aria-expanded`, `aria-current`.
  - Page assembly state: `data-state`, `data-detail-view`, `data-node-type`.
  - `hidden` controls content that does not participate in layout/accessibility tree; do not simulate it with inline `display`.
- Legacy classes such as `.active` and `.selected` remain only as compatibility selectors; new logic uses ARIA/data attributes as the state source.

## 3. Styling system

Styles load from the single entry `src/renderer/styles/index.css` and are split by responsibility:

- `tokens.css`: colors, font sizes, spacing, radii, shadows, z-index, motion.
- `base.css`: reset, base elements, and shared accessibility styles.
- `primitives.css`: shared primitives such as button, input, badge, dialog, and notice.
- `shell.css`: app shell, toolbar, filters, main area, and responsive switching.
- `packet-list.css`, `packet-detail.css`, `overlays.css`: feature component styles.

Constraints:

- Colors may only be defined in `tokens.css`; components use `var(--ui-*)` and must not add raw hex/rgb/hsl values.
- Prefer tokens for spacing, font sizes, radii, and layering. Only continuous values directly tied to data may be computed dynamically.
- TypeScript must not write `.style.width`, `.style.display`, the `style` attribute, or similar directly.
- Pass dynamic geometry through local CSS custom properties, e.g. `--packet-row-top`, `--waterfall-width`, `--timing-width`; custom properties must start with `--`.
- Regular `!important` is forbidden. The only allowlist is the global fallback in `prefers-reduced-motion` that overrides third-party/existing motion.
- Get icons from `src/renderer/ui/icons.ts`; do not copy scattered SVG strings.

## 4. Interaction and keyboard contracts

### Dialog

- Use `createDialogShell()`, `confirmDialog()`, and `promptDialog()`; native browser `alert()`, `confirm()`, and `prompt()` are forbidden.
- Use a native `<dialog>` with an accessible name. Focus the first actionable item on open and restore focus to the trigger on close.
- `Escape` closes; non-blocking flows allow closing by clicking the backdrop by default. High-risk flows disable the backdrop as required by the caller.

### Tabs

- The container uses `role="tablist"`, buttons use `role="tab"`, and content uses `role="tabpanel"`.
- `aria-controls` / `aria-labelledby` must correspond to each other, and only the current tab may have `tabIndex=0`.
- Support `ArrowLeft`, `ArrowRight`, `Home`, and `End`, syncing selection state and focus after switching.

### Packet grid

- The list uses `grid` / `row` / `columnheader` / `gridcell`, and sorted columns sync `aria-sort`.
- Row selection and group expansion use `aria-selected` and `aria-expanded` respectively; focus and selection state are independent.
- Data rows use roving tabindex with at most one visible row at `tabIndex=0` at any time; `ArrowUp` / `ArrowDown`, `Home` / `End` only move focus, and `Enter` / `Space` activate the current row.
- `aria-rowcount` includes the header row; the header has `aria-rowindex=1`, and data rows are numbered consecutively from 2.
- Rows recycled by virtualization must be `hidden`, and tab stops, `aria-rowcount`, and `aria-rowindex` must be synced after the scroll window changes.

### Tree

- JSON preview uses `tree` / `treeitem` / `group`, maintaining `aria-level` and `aria-expanded`.
- Use roving tabindex; support `ArrowUp`, `ArrowDown`, `ArrowLeft`, `ArrowRight`, `Home`, and `End`.
- Children of collapsed nodes must be `hidden` and must not remain in the keyboard sequence.

### Menu

- Context menus use `role="menu"` and real `button[role="menuitem"]` elements.
- Focus the first item on open; support `ArrowUp`, `ArrowDown`, `Home`, `End`, and `Escape`; restore focus on close.
- Separators use `role="separator"` and do not enter the focus sequence.

## 5. Layout and responsiveness

- The minimum size for the Electron window and `#app` is `900 × 640`.
- `900–1099px`: after selecting a request, details replace the list, and the detail header shows a "Back to request list" button.
- `>=1100px`: request list and details are split left/right; with no request selected, the list fills the main area.
- The main area and its direct children must set the correct `min-width: 0` / `min-height: 0`; scrolling is owned by feature containers, and the page body must not develop double scrollbars.
- Toolbars and filters must keep primary actions usable at the minimum width; secondary horizontal options may scroll within their own container.
- When the data table scrolls horizontally, headers and data columns must stay in sync; when the PacketList container is `<974px` wide, the per-request Waterfall column is hidden, but the top overview and time selection must remain, and name, status, method, type, size, and duration stay visible.
- The Waterfall time track supports `Enter` / `Space` to create a full-range selection and focus the start handle; start/end handles use `role="slider"` and support `ArrowLeft` / `ArrowRight` for fine adjustment, `Shift` + arrow keys for larger steps, and `Escape` to clear. The mouse also supports creating, adjusting, panning, and double-click reset.
- Every new state should account for loading, empty, error, disabled, focus-visible, and reduced-motion.

## 6. Testing and gates

- DOM/keyboard behavior is tested with Vitest + jsdom, covering at least roles, ARIA state, focus movement, and focus restoration after close.
- Core components use `axe-core`; jsdom does not provide reliable paint information, so automated tests disable `color-contrast`, and color contrast still requires manual review.
- `npm run lint:ui` checks for native dialogs, HTML string injection, direct style writes, raw colors, and non-allowlisted `!important`; it is already included in `npm run lint`.
- Screenshot tests are not used as a gate. Changes involving layout or visuals must be checked in a real Electron window for minimum size, the `1099/1100px` breakpoint, long URLs/headers/bodies, keyboard focus, and font rendering on each platform.

## 7. Pre-submit checklist

- [ ] All untrusted content is rendered through safe DOM APIs; no new `innerHTML` path was added.
- [ ] Existing primitives, the Icon Registry, tokens, and state attributes are used.
- [ ] Mouse, keyboard, focus restoration, and loading/empty/error states are complete.
- [ ] Layouts at `900 × 640`, `1099px`, and `1100px` have been checked.
- [ ] Relevant Vitest and axe tests have been added.
- [ ] `npm test`, `npm run typecheck`, `npm run lint`, and `npm run build` have been run.
