import { beforeEach, describe, expect, it, vi } from 'vitest'

interface MockWindow {
  options: Record<string, unknown>
  isDestroyed: ReturnType<typeof vi.fn>
  show: ReturnType<typeof vi.fn>
  focus: ReturnType<typeof vi.fn>
  destroy: ReturnType<typeof vi.fn>
  once: ReturnType<typeof vi.fn>
  loadURL: ReturnType<typeof vi.fn>
  webContents: { setWindowOpenHandler: ReturnType<typeof vi.fn> }
}

const state = vi.hoisted(() => ({
  focusedWindow: undefined as { isDestroyed: () => boolean } | undefined,
  instances: [] as MockWindow[],
  projectIcon: {
    toDataURL: vi.fn(() => 'data:image/png;base64,project-icon')
  }
}))

vi.mock('electron', () => {
  const BrowserWindow = vi.fn(function (options: Record<string, unknown>) {
    const instance: MockWindow = {
      options,
      isDestroyed: vi.fn(() => false),
      show: vi.fn(),
      focus: vi.fn(),
      destroy: vi.fn(),
      once: vi.fn(),
      loadURL: vi.fn(() => Promise.resolve()),
      webContents: { setWindowOpenHandler: vi.fn() }
    }
    state.instances.push(instance)
    return instance
  })
  Object.assign(BrowserWindow, {
    getFocusedWindow: vi.fn(() => state.focusedWindow)
  })

  return {
    app: { getVersion: vi.fn(() => '1.2.3') },
    BrowserWindow,
    nativeImage: { createFromPath: vi.fn(() => state.projectIcon) }
  }
})

import { BrowserWindow, nativeImage } from 'electron'
import { showAboutDialog } from './about-dialog'

function decodeLoadedPage(window: MockWindow): string {
  const url = window.loadURL.mock.calls[0][0] as string
  return decodeURIComponent(url.slice(url.indexOf(',') + 1))
}

describe('showAboutDialog', () => {
  beforeEach(() => {
    state.focusedWindow = undefined
    state.instances = []
    vi.clearAllMocks()
  })

  it('renders the project icon and horizontally centered content', () => {
    const parent = { isDestroyed: () => false }

    showAboutDialog('/resources/icon.png', parent)

    expect(nativeImage.createFromPath).toHaveBeenCalledWith('/resources/icon.png')
    expect(BrowserWindow).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'About Flow Capture',
        width: 300,
        height: 260,
        parent,
        modal: true,
        resizable: false,
        webPreferences: expect.objectContaining({ sandbox: true, nodeIntegration: false })
      })
    )

    const page = decodeLoadedPage(state.instances[0])
    expect(page).toContain('align-items: center; text-align: center;')
    expect(page).toContain('<img src="data:image/png;base64,project-icon"')
    expect(page).toContain('<p>Version 1.2.3</p>')
  })

  it('does not attach the dialog to a destroyed window', () => {
    showAboutDialog('/resources/icon.png', { isDestroyed: () => true })

    expect(BrowserWindow).toHaveBeenCalledWith(
      expect.not.objectContaining({ parent: expect.anything(), modal: true })
    )
  })
})
