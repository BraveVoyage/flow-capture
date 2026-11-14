import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MenuItemConstructorOptions } from 'electron'

const state = vi.hoisted(() => ({
  template: [] as MenuItemConstructorOptions[]
}))

vi.mock('electron', () => ({
  app: { name: 'Flow Capture' },
  Menu: {
    buildFromTemplate: vi.fn((template: MenuItemConstructorOptions[]) => {
      state.template = template
      return { items: template }
    })
  }
}))

vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: false }
}))

import { buildAppMenu } from './index'

function submenu(item: MenuItemConstructorOptions | undefined): MenuItemConstructorOptions[] {
  return (item?.submenu ?? []) as MenuItemConstructorOptions[]
}

function findMenu(label: string): MenuItemConstructorOptions {
  const item = state.template.find((candidate) => candidate.label === label)
  if (!item) throw new Error(`Menu not found: ${label}`)
  return item
}

function collectRoles(items: MenuItemConstructorOptions[]): Array<string | undefined> {
  return items.flatMap((item) => [item.role, ...collectRoles(submenu(item))])
}

describe('buildAppMenu', () => {
  beforeEach(() => {
    state.template = []
    vi.clearAllMocks()
  })

  it('builds the macOS business menu and dispatches capture commands', () => {
    const onCommand = vi.fn()
    const onShowAbout = vi.fn()
    const browserWindow = { id: 1 }

    buildAppMenu(onCommand, onShowAbout, {
      isMac: true,
      isDev: false,
      appName: 'Flow Capture'
    })

    expect(state.template.map((item) => item.label ?? item.role)).toEqual([
      'Flow Capture',
      'File',
      'Edit',
      'Capture',
      'View',
      'windowMenu'
    ])
    const appItems = submenu(findMenu('Flow Capture'))
    const about = appItems.find((item) => item.label === 'About Flow Capture')!
    expect(appItems.find((item) => item.label === 'Settings…')?.accelerator).toBe(
      'CommandOrControl+,'
    )
    expect(about.role).toBeUndefined()
    ;(about.click as (...args: unknown[]) => void)({}, browserWindow)
    expect(onShowAbout).toHaveBeenCalledWith(browserWindow)

    const captureItems = submenu(findMenu('Capture'))
    const toggle = captureItems.find((item) => item.label === 'Start / Stop Capture')!
    const clear = captureItems.find((item) => item.label === 'Clear All Requests')!
    expect(toggle.accelerator).toBe('CommandOrControl+E')
    expect(clear.accelerator).toBe('CommandOrControl+K')
    ;(toggle.click as (...args: unknown[]) => void)({}, browserWindow)
    ;(clear.click as (...args: unknown[]) => void)({}, browserWindow)

    expect(onCommand).toHaveBeenNthCalledWith(1, 'toggle-capture', browserWindow)
    expect(onCommand).toHaveBeenNthCalledWith(2, 'clear-requests', browserWindow)
  })

  it('uses File/Help conventions on Windows and Linux', () => {
    const onShowAbout = vi.fn()
    const browserWindow = { id: 1 }

    buildAppMenu(vi.fn(), onShowAbout, {
      isMac: false,
      isDev: false,
      appName: 'Flow Capture'
    })

    expect(state.template.map((item) => item.label ?? item.role)).toEqual([
      'File',
      'Edit',
      'Capture',
      'View',
      'windowMenu',
      'Help'
    ])
    expect(submenu(findMenu('File')).map((item) => item.label ?? item.role)).toEqual([
      'Open Captures Folder',
      undefined,
      'Settings…',
      undefined,
      'Exit'
    ])
    const about = submenu(findMenu('Help'))[0]
    expect(about).toMatchObject({ label: 'About Flow Capture' })
    expect(about.role).toBeUndefined()
    ;(about.click as (...args: unknown[]) => void)({}, browserWindow)
    expect(onShowAbout).toHaveBeenCalledWith(browserWindow)
  })

  it('keeps reload and developer tools development-only', () => {
    buildAppMenu(vi.fn(), vi.fn(), { isMac: false, isDev: false })
    expect(collectRoles(state.template)).not.toContain('reload')
    expect(collectRoles(state.template)).not.toContain('forceReload')
    expect(collectRoles(state.template)).not.toContain('toggleDevTools')

    buildAppMenu(vi.fn(), vi.fn(), { isMac: false, isDev: true })
    expect(collectRoles(state.template)).toEqual(
      expect.arrayContaining(['reload', 'forceReload', 'toggleDevTools'])
    )
  })
})
