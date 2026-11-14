// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openContextMenu } from './context-menu'

describe('openContextMenu', () => {
  beforeEach(() => {
    document.body.replaceChildren()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('renders an accessible keyboard menu, invokes actions, and restores focus', () => {
    const trigger = document.createElement('button')
    document.body.appendChild(trigger)
    trigger.focus()
    const firstAction = vi.fn()
    const lastAction = vi.fn()

    openContextMenu({
      x: 20,
      y: 30,
      ariaLabel: 'Node actions',
      returnFocus: trigger,
      items: [
        { label: 'First', action: firstAction },
        { type: 'separator' },
        { label: 'Last', action: lastAction }
      ]
    })

    const menu = document.querySelector<HTMLElement>('[role="menu"]')!
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    expect(menu.getAttribute('aria-label')).toBe('Node actions')
    expect(menu.querySelector('[role="separator"]')).not.toBeNull()
    expect(document.activeElement).toBe(items[0])

    items[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    expect(document.activeElement).toBe(items[1])
    items[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    expect(document.activeElement).toBe(items[0])
    items[0].click()

    expect(firstAction).toHaveBeenCalledWith(trigger)
    expect(lastAction).not.toHaveBeenCalled()
    expect(document.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('clamps to the viewport and closes on outside interaction or viewport changes', () => {
    vi.stubGlobal('innerWidth', 300)
    vi.stubGlobal('innerHeight', 200)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.classList.contains('context-menu')) {
        return DOMRect.fromRect({ x: 280, y: 190, width: 100, height: 80 })
      }
      return DOMRect.fromRect()
    })

    const firstClosed = vi.fn()
    const first = openContextMenu({
      x: 280,
      y: 190,
      ariaLabel: 'First menu',
      items: [{ label: 'Action', action: vi.fn() }],
      onClose: firstClosed
    })
    expect(first.element.style.getPropertyValue('--menu-x')).toBe('190px')
    expect(first.element.style.getPropertyValue('--menu-y')).toBe('110px')

    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(firstClosed).toHaveBeenCalledOnce()
    expect(document.querySelector('[role="menu"]')).toBeNull()

    const secondClosed = vi.fn()
    openContextMenu({
      x: 20,
      y: 30,
      ariaLabel: 'Second menu',
      items: [{ label: 'Action', action: vi.fn() }],
      onClose: secondClosed
    })
    window.dispatchEvent(new Event('resize'))
    expect(secondClosed).toHaveBeenCalledOnce()
    expect(document.querySelector('[role="menu"]')).toBeNull()
  })

  it('replaces an existing menu and closes on Tab without stealing focus', () => {
    const trigger = document.createElement('button')
    document.body.appendChild(trigger)
    trigger.focus()
    const firstClosed = vi.fn()

    openContextMenu({
      x: 20,
      y: 30,
      ariaLabel: 'First menu',
      items: [{ label: 'First', action: vi.fn() }],
      onClose: firstClosed
    })
    openContextMenu({
      x: 40,
      y: 50,
      ariaLabel: 'Second menu',
      items: [{ label: 'Second', action: vi.fn() }]
    })

    expect(firstClosed).toHaveBeenCalledOnce()
    expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1)
    const item = document.querySelector<HTMLButtonElement>('[role="menuitem"]')!
    item.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    expect(document.querySelector('[role="menu"]')).toBeNull()
  })
})
