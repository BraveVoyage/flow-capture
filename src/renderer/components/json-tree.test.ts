// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '../i18n'
import { hasCollapsedJsonTreeNodes, renderJsonTree, setJsonTreeExpanded } from './json-tree'

function press(target: HTMLElement, key: string): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
}

function openMenu(row: HTMLElement): void {
  row.dispatchEvent(
    new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 20,
      clientY: 30
    })
  )
}

function menuLabels(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).map(
    (item) => item.textContent ?? ''
  )
}

function clickMenuItem(label: string): void {
  const item = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
    (candidate) => candidate.textContent === label
  )
  expect(item).toBeDefined()
  item!.click()
}

function rowForKey(tree: HTMLElement, key: string, occurrence = 0): HTMLElement {
  const keys = Array.from(tree.querySelectorAll<HTMLElement>('.json-key')).filter(
    (candidate) => candidate.textContent === key
  )
  const row = keys[occurrence]?.closest<HTMLElement>('[role="treeitem"]')
  expect(row).not.toBeNull()
  return row!
}

describe('renderJsonTree', () => {
  beforeEach(async () => {
    document.body.replaceChildren()
    await i18n.loadLocale('en')
  })

  it('renders semantic tree roles and keeps captured values as text', () => {
    const tree = renderJsonTree({ '<img src=x onerror=alert(1)>': '<script>alert(1)</script>' })
    document.body.appendChild(tree)

    expect(tree.getAttribute('role')).toBe('tree')
    expect(tree.querySelector('[role="group"]')).not.toBeNull()
    expect(tree.querySelectorAll('[role="treeitem"]')).toHaveLength(2)
    expect(tree.querySelector('img')).toBeNull()
    expect(tree.querySelector('script')).toBeNull()
    expect(tree.textContent).toContain('<script>alert(1)</script>')
  })

  it('groups long keys and values into shrinkable row content', () => {
    const key = 'long-key-'.repeat(40)
    const value = '0123456789abcdef'.repeat(80)
    const tree = renderJsonTree({ [key]: value })
    document.body.appendChild(tree)

    const leafRow = tree.querySelector<HTMLElement>('.json-row:not(.json-row-expandable)')!
    const content = leafRow.querySelector<HTMLElement>(':scope > .json-row-content')!

    expect(content.querySelector('.json-key')?.textContent).toBe(key)
    expect(content.querySelector('.json-value')?.textContent).toBe(JSON.stringify(value))
    expect(leafRow.textContent).toContain(`${key}: `)
  })

  it('expands and collapses all lazily built container nodes', () => {
    const tree = renderJsonTree({ parent: { nested: { child: 1 } }, list: [{ value: 2 }] }, 0)
    document.body.appendChild(tree)

    expect(hasCollapsedJsonTreeNodes(tree)).toBe(true)
    expect(tree.querySelectorAll('.json-row-expandable')).toHaveLength(1)

    setJsonTreeExpanded(tree, true)

    const expandedRows = Array.from(tree.querySelectorAll<HTMLElement>('.json-row-expandable'))
    expect(expandedRows).toHaveLength(5)
    expect(expandedRows.every((row) => row.getAttribute('aria-expanded') === 'true')).toBe(true)
    expect(hasCollapsedJsonTreeNodes(tree)).toBe(false)

    setJsonTreeExpanded(tree, false)

    expect(expandedRows.every((row) => row.getAttribute('aria-expanded') === 'false')).toBe(true)
    expect(
      Array.from(tree.querySelectorAll<HTMLElement>('[role="group"]')).every(
        (group) => group.hidden
      )
    ).toBe(true)
    expect(hasCollapsedJsonTreeNodes(tree)).toBe(true)
  })

  it('supports expand, collapse, parent navigation, and roving focus', () => {
    const tree = renderJsonTree({ parent: { child: 1 }, sibling: 2 }, 0)
    document.body.appendChild(tree)

    const root = tree.querySelector<HTMLElement>('[role="treeitem"]')!
    expect(root.tabIndex).toBe(0)
    expect(root.getAttribute('aria-expanded')).toBe('false')

    root.focus()
    press(root, 'ArrowRight')
    expect(root.getAttribute('aria-expanded')).toBe('true')

    press(root, 'ArrowRight')
    const parent = document.activeElement as HTMLElement
    expect(parent.textContent).toContain('parent')
    expect(parent.tabIndex).toBe(0)
    expect(root.tabIndex).toBe(-1)

    press(parent, 'ArrowRight')
    expect(parent.getAttribute('aria-expanded')).toBe('true')
    press(parent, 'ArrowRight')
    const child = document.activeElement as HTMLElement
    expect(child.textContent).toContain('child')

    press(child, 'ArrowLeft')
    expect(document.activeElement).toBe(parent)
    press(parent, 'ArrowLeft')
    expect(parent.getAttribute('aria-expanded')).toBe('false')

    press(parent, 'ArrowDown')
    expect((document.activeElement as HTMLElement).textContent).toContain('sibling')
    press(document.activeElement as HTMLElement, 'Home')
    expect(document.activeElement).toBe(root)
    press(root, 'End')
    expect((document.activeElement as HTMLElement).textContent).toContain('sibling')
  })
  it('copies primitive values and formats object values independently of expansion state', () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    })
    const value = {
      text: 'hello',
      count: 3,
      enabled: true,
      empty: null,
      nested: { value: 1 }
    }
    const tree = renderJsonTree(value, 0)
    document.body.appendChild(tree)

    const root = tree.querySelector<HTMLElement>('[role="treeitem"]')!
    openMenu(root)
    expect(menuLabels()).not.toContain('Copy property path')
    clickMenuItem('Copy value')
    expect(writeText).toHaveBeenLastCalledWith(JSON.stringify(value, null, 2))

    setJsonTreeExpanded(tree, true)
    for (const [key, expected] of [
      ['text', 'hello'],
      ['count', '3'],
      ['enabled', 'true'],
      ['empty', 'null']
    ]) {
      openMenu(rowForKey(tree, key))
      clickMenuItem('Copy value')
      expect(writeText).toHaveBeenLastCalledWith(expected)
    }
  })

  it('copies the complete source object when rendered nodes are truncated', () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    })
    const value = Array.from({ length: 5_100 }, (_, index) => index)
    const tree = renderJsonTree(value, 1)
    document.body.appendChild(tree)

    expect(tree.querySelector('.json-tree-truncated')).not.toBeNull()
    openMenu(tree.querySelector<HTMLElement>('[role="treeitem"]')!)
    clickMenuItem('Copy value')
    expect(writeText).toHaveBeenLastCalledWith(JSON.stringify(value, null, 2))
  })

  it('copies Chrome-style property paths for objects, arrays, numeric keys, and escaped keys', () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    })
    const tree = renderJsonTree(
      {
        user: { name: 'Ada' },
        items: [{ id: 7 }],
        '0': 'numeric',
        'a.b': true,
        'with "quote"': false,
        café: 'world'
      },
      10
    )
    document.body.appendChild(tree)

    for (const [row, expected] of [
      [rowForKey(tree, 'name'), 'user.name'],
      [rowForKey(tree, 'id'), 'items[0].id'],
      [rowForKey(tree, '0'), '[0]'],
      [rowForKey(tree, 'a.b'), '["a.b"]'],
      [rowForKey(tree, 'with "quote"'), '["with \\"quote\\""]'],
      [rowForKey(tree, 'café'), 'café']
    ] as const) {
      openMenu(row)
      clickMenuItem('Copy property path')
      expect(writeText).toHaveBeenLastCalledWith(expected)
    }
  })

  it('recursively expands only the selected subtree and collapses its descendants', () => {
    const tree = renderJsonTree(
      {
        target: { nested: { deep: 1 } },
        sibling: { nested: { deep: 2 } }
      },
      1
    )
    document.body.appendChild(tree)

    const target = rowForKey(tree, 'target')
    const sibling = rowForKey(tree, 'sibling')
    expect(target.getAttribute('aria-expanded')).toBe('false')
    expect(sibling.getAttribute('aria-expanded')).toBe('false')

    openMenu(target)
    expect(menuLabels()).toEqual([
      'Copy value',
      'Copy property path',
      'Expand recursively',
      'Collapse children'
    ])
    clickMenuItem('Expand recursively')

    const nested = rowForKey(tree, 'nested')
    expect(target.getAttribute('aria-expanded')).toBe('true')
    expect(nested.getAttribute('aria-expanded')).toBe('true')
    expect(sibling.getAttribute('aria-expanded')).toBe('false')

    openMenu(target)
    clickMenuItem('Collapse children')
    expect(target.getAttribute('aria-expanded')).toBe('true')
    expect(nested.getAttribute('aria-expanded')).toBe('false')
    expect(sibling.getAttribute('aria-expanded')).toBe('false')
  })

  it('opens the node menu from the keyboard, restores focus, and ignores tree whitespace', () => {
    const tree = renderJsonTree({ value: 1 }, 1)
    document.body.appendChild(tree)
    const valueRow = rowForKey(tree, 'value')
    valueRow.focus()

    const keyboardEvent = new KeyboardEvent('keydown', {
      key: 'F10',
      shiftKey: true,
      bubbles: true,
      cancelable: true
    })
    valueRow.dispatchEvent(keyboardEvent)
    expect(keyboardEvent.defaultPrevented).toBe(true)
    expect(document.activeElement?.getAttribute('role')).toBe('menuitem')

    document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    )
    expect(document.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(valueRow)

    const whitespaceEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    tree.dispatchEvent(whitespaceEvent)
    expect(whitespaceEvent.defaultPrevented).toBe(false)
    expect(document.querySelector('[role="menu"]')).toBeNull()
  })
})
