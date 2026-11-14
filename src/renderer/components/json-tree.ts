/**
 * Collapsible JSON tree used by the detail panel Preview tab.
 * Captured values are rendered through textContent only.
 */

import { i18n } from '../i18n'
import { openContextMenu, type ContextMenuItem } from '../ui/context-menu'

const MAX_NODES = 5000
const IDENTIFIER_PATTERN = /^[\p{ID_Start}_$][\p{ID_Continue}$\u200c\u200d]*$/u
const ARRAY_INDEX_PATTERN = /^\d+$/

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

interface JsonNodeContext {
  path: string | undefined
  value: JsonValue
  container: boolean
}

export function renderJsonTree(value: unknown, expandDepth = 1): HTMLElement {
  const root = document.createElement('div')
  root.className = 'json-tree'
  root.setAttribute('role', 'tree')
  root.setAttribute('aria-label', 'JSON response')

  const budget = { remaining: MAX_NODES }
  const contexts = new WeakMap<HTMLElement, JsonNodeContext>()
  root.appendChild(buildNode(undefined, value as JsonValue, 0, expandDepth, budget, contexts))

  if (budget.remaining <= 0) {
    const note = document.createElement('div')
    note.className = 'json-tree-truncated'
    note.textContent = `… truncated at ${MAX_NODES} nodes`
    root.appendChild(note)
  }

  const firstItem = root.querySelector<HTMLElement>('[role="treeitem"]')
  if (firstItem) firstItem.tabIndex = 0
  root.addEventListener('contextmenu', (event) => {
    const row = closestTreeItem(event.target, root)
    if (!row) return
    event.preventDefault()
    openJsonNodeMenu(root, row, contexts, event.clientX, event.clientY)
  })
  root.addEventListener('keydown', (event) => {
    const row = closestTreeItem(event.target, root)
    if (!row) return
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      event.preventDefault()
      event.stopPropagation()
      openJsonNodeMenu(root, row, contexts, 0, 0)
      return
    }
    handleTreeKeydown(event, root, row)
  })
  return root
}

/** Whether at least one expandable JSON node is currently collapsed. */
export function hasCollapsedJsonTreeNodes(tree: HTMLElement): boolean {
  return tree.querySelector('.json-row-expandable[aria-expanded="false"]') !== null
}

/** Expand or collapse every container node, including lazily built descendants. */
export function setJsonTreeExpanded(tree: HTMLElement, expanded: boolean): void {
  if (!expanded) {
    const rows = tree.querySelectorAll<HTMLElement>('.json-row-expandable[aria-expanded="true"]')
    rows.forEach((row) => row.click())
    return
  }

  const roots = tree.querySelectorAll<HTMLElement>(':scope > .json-node > .json-row-expandable')
  roots.forEach(expandJsonSubtree)
}

function isContainer(value: JsonValue): value is JsonValue[] | { [key: string]: JsonValue } {
  return value !== null && typeof value === 'object'
}

function buildNode(
  key: string | undefined,
  value: JsonValue,
  depth: number,
  expandDepth: number,
  budget: { remaining: number },
  contexts: WeakMap<HTMLElement, JsonNodeContext>,
  path?: string
): HTMLElement {
  const node = document.createElement('div')
  node.className = 'json-node'
  node.setAttribute('role', 'none')
  if (budget.remaining <= 0) return node
  budget.remaining -= 1

  if (!isContainer(value)) {
    const row = leafRow(key, value, depth)
    contexts.set(row, { path, value, container: false })
    node.appendChild(row)
    return node
  }

  const isArray = Array.isArray(value)
  const entries: Array<[string, JsonValue]> = isArray
    ? value.map((entry, index) => [String(index), entry])
    : Object.entries(value)

  const row = document.createElement('button')
  row.type = 'button'
  row.className = 'json-row json-row-expandable'
  row.setAttribute('role', 'treeitem')
  row.setAttribute('aria-level', String(depth + 1))
  row.tabIndex = -1
  contexts.set(row, { path, value, container: true })

  const toggle = document.createElement('span')
  toggle.className = 'json-toggle'
  toggle.setAttribute('aria-hidden', 'true')
  const label = document.createElement('span')
  label.className = 'json-row-content'
  if (key !== undefined) {
    const keyElement = document.createElement('span')
    keyElement.className = 'json-key'
    keyElement.textContent = key
    label.append(keyElement, document.createTextNode(': '))
  }
  const summary = document.createElement('span')
  summary.className = 'json-summary'
  const brace = isArray ? ['[', ']'] : ['{', '}']
  summary.textContent = `${brace[0]}${entries.length}${brace[1]}`
  label.appendChild(summary)
  row.append(toggle, label)
  node.appendChild(row)

  const children = document.createElement('div')
  children.className = 'json-children'
  children.setAttribute('role', 'group')
  node.appendChild(children)

  let built = false
  const buildChildren = (): void => {
    if (built) return
    built = true
    for (const [childKey, childValue] of entries) {
      children.appendChild(
        buildNode(
          childKey,
          childValue,
          depth + 1,
          expandDepth,
          budget,
          contexts,
          appendJsonPath(path, childKey)
        )
      )
      if (budget.remaining <= 0) break
    }
  }

  const setExpanded = (expanded: boolean): void => {
    if (expanded) buildChildren()
    row.setAttribute('aria-expanded', String(expanded))
    children.hidden = !expanded
  }

  setExpanded(depth < expandDepth)
  row.addEventListener('click', () => {
    setExpanded(row.getAttribute('aria-expanded') !== 'true')
  })
  return node
}

function leafRow(key: string | undefined, value: JsonValue, depth: number): HTMLElement {
  const row = document.createElement('div')
  row.className = 'json-row'
  row.setAttribute('role', 'treeitem')
  row.setAttribute('aria-level', String(depth + 1))
  row.tabIndex = -1

  const gutter = document.createElement('span')
  gutter.className = 'json-toggle json-toggle-empty'
  gutter.setAttribute('aria-hidden', 'true')
  const content = document.createElement('span')
  content.className = 'json-row-content'
  row.append(gutter, content)

  if (key !== undefined) {
    const keyElement = document.createElement('span')
    keyElement.className = 'json-key'
    keyElement.textContent = key
    content.append(keyElement, document.createTextNode(': '))
  }

  const valueElement = document.createElement('span')
  if (value === null) {
    valueElement.className = 'json-value json-null'
    valueElement.textContent = 'null'
  } else if (typeof value === 'string') {
    valueElement.className = 'json-value json-string'
    valueElement.textContent = JSON.stringify(value)
  } else if (typeof value === 'number') {
    valueElement.className = 'json-value json-number'
    valueElement.textContent = String(value)
  } else {
    valueElement.className = 'json-value json-boolean'
    valueElement.textContent = String(value)
  }
  content.appendChild(valueElement)
  return row
}

function closestTreeItem(target: EventTarget | null, tree: HTMLElement): HTMLElement | null {
  if (!(target instanceof Element)) return null
  const row = target.closest<HTMLElement>('[role="treeitem"]')
  return row && tree.contains(row) ? row : null
}

function openJsonNodeMenu(
  tree: HTMLElement,
  row: HTMLElement,
  contexts: WeakMap<HTMLElement, JsonNodeContext>,
  x: number,
  y: number
): void {
  const context = contexts.get(row)
  if (!context) return

  setTreeFocus(tree, row)
  const items: ContextMenuItem[] = [
    {
      label: i18n.t('packet.detail.copyValue'),
      action: () => copyJsonValue(context.value)
    }
  ]

  if (context.path !== undefined) {
    items.push({
      label: i18n.t('packet.detail.copyPropertyPath'),
      action: () => copyText(context.path!)
    })
  }

  if (context.container) {
    items.push(
      { type: 'separator' },
      {
        label: i18n.t('packet.detail.expandRecursively'),
        action: () => expandJsonSubtree(row)
      },
      {
        label: i18n.t('packet.detail.collapseChildren'),
        action: () => collapseJsonChildren(row)
      }
    )
  }

  openContextMenu({
    x,
    y,
    items,
    ariaLabel: i18n.t('packet.detail.jsonActions'),
    returnFocus: row,
    anchor: row
  })
}

function copyJsonValue(value: JsonValue): void {
  const text = isContainer(value) ? JSON.stringify(value, null, 2) : String(value)
  copyText(text)
}

function copyText(text: string): void {
  void navigator.clipboard.writeText(text).catch(() => undefined)
}

function appendJsonPath(parentPath: string | undefined, name: string): string {
  const parent = parentPath ?? ''
  if (ARRAY_INDEX_PATTERN.test(name)) return `${parent}[${name}]`
  if (IDENTIFIER_PATTERN.test(name)) return parent ? `${parent}.${name}` : name
  return `${parent}[${JSON.stringify(name)}]`
}

function directExpandableChildren(row: HTMLElement): HTMLElement[] {
  const children = row.parentElement?.querySelector<HTMLElement>(':scope > .json-children')
  if (!children) return []
  return Array.from(children.children)
    .map((node) => node.querySelector<HTMLElement>(':scope > .json-row-expandable'))
    .filter((child): child is HTMLElement => child !== null)
}

function expandJsonSubtree(rootRow: HTMLElement): void {
  const queue = [rootRow]
  for (let index = 0; index < queue.length; index++) {
    const row = queue[index]
    if (row.getAttribute('aria-expanded') === 'false') row.click()
    queue.push(...directExpandableChildren(row))
  }
}

function collapseJsonChildren(rootRow: HTMLElement): void {
  const queue = directExpandableChildren(rootRow)
  for (let index = 0; index < queue.length; index++) {
    const row = queue[index]
    queue.push(...directExpandableChildren(row))
    if (row.getAttribute('aria-expanded') === 'true') row.click()
  }
}

function setTreeFocus(tree: HTMLElement, row: HTMLElement): void {
  tree.querySelectorAll<HTMLElement>('[role="treeitem"]').forEach((item) => {
    item.tabIndex = item === row ? 0 : -1
  })
  row.focus()
}

function handleTreeKeydown(event: KeyboardEvent, tree: HTMLElement, target: HTMLElement): void {
  const visibleItems = Array.from(tree.querySelectorAll<HTMLElement>('[role="treeitem"]')).filter(
    (item) => !item.closest<HTMLElement>('[role="group"][hidden]')
  )
  const index = visibleItems.indexOf(target)
  let next: HTMLElement | undefined

  if (event.key === 'ArrowDown') next = visibleItems[index + 1]
  else if (event.key === 'ArrowUp') next = visibleItems[index - 1]
  else if (event.key === 'Home') next = visibleItems[0]
  else if (event.key === 'End') next = visibleItems.at(-1)
  else if (event.key === 'ArrowRight') {
    if (target.getAttribute('aria-expanded') === 'false') target.click()
    else next = visibleItems[index + 1]
  } else if (event.key === 'ArrowLeft') {
    if (target.getAttribute('aria-expanded') === 'true') target.click()
    else {
      const parentGroup = target.parentElement?.parentElement?.closest<HTMLElement>('.json-node')
      next = parentGroup?.querySelector<HTMLElement>(':scope > [role="treeitem"]') ?? undefined
    }
  } else return

  event.preventDefault()
  if (next) setTreeFocus(tree, next)
}
