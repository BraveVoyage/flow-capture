// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsPanel } from './settings-panel'

const firstRule = {
  id: 'rule-1',
  name: 'Example API',
  enabled: true,
  matcher: { type: 'exact' as const, value: 'example.com' },
  scripts: {
    httpRequest: 'return JSON.parse(context.body)',
    httpResponse: '',
    websocketSent: 'return context.body',
    websocketReceived: ''
  }
}
const secondRule = {
  id: 'rule-2',
  name: 'Socket',
  enabled: false,
  matcher: { type: 'regex' as const, value: '(^|\\.)socket\\.test$' },
  scripts: {
    httpRequest: '',
    httpResponse: '',
    websocketSent: '',
    websocketReceived: 'return context.body'
  }
}

interface TestApi {
  mediaPreview: {
    getSettings: ReturnType<typeof vi.fn>
    setMemoryLimit: ReturnType<typeof vi.fn>
    setStreamLarge: ReturnType<typeof vi.fn>
  }
  bodyProcessor: {
    getConfig: ReturnType<typeof vi.fn>
    saveConfig: ReturnType<typeof vi.fn>
    test: ReturnType<typeof vi.fn>
  }
  logs: {
    getSettings: ReturnType<typeof vi.fn>
    getDir: ReturnType<typeof vi.fn>
    setPersist: ReturnType<typeof vi.fn>
    setRetention: ReturnType<typeof vi.fn>
    getStorageStatus: ReturnType<typeof vi.fn>
    setMediaBodies: ReturnType<typeof vi.fn>
    setMaxDiskUsage: ReturnType<typeof vi.fn>
    reveal: ReturnType<typeof vi.fn>
  }
  mcp: {
    getStatus: ReturnType<typeof vi.fn>
    setEnabled: ReturnType<typeof vi.fn>
    setPort: ReturnType<typeof vi.fn>
    getConnectionConfig: ReturnType<typeof vi.fn>
    rotateToken: ReturnType<typeof vi.fn>
    testConnection: ReturnType<typeof vi.fn>
  }
}

function installApi(): TestApi {
  const api = {
    mediaPreview: {
      getSettings: vi.fn().mockResolvedValue({
        success: true,
        data: {
          mediaPreviewMemoryLimitMiB: 20,
          streamLargeMediaPreviews: true,
          maxFileBytes: 2 * 1024 * 1024 * 1024,
          maxSessionBytes: 5 * 1024 * 1024 * 1024
        }
      }),
      setMemoryLimit: vi.fn().mockImplementation(async (value) => ({
        success: true,
        data: {
          mediaPreviewMemoryLimitMiB: value,
          streamLargeMediaPreviews: true,
          maxFileBytes: 2 * 1024 * 1024 * 1024,
          maxSessionBytes: 5 * 1024 * 1024 * 1024
        }
      })),
      setStreamLarge: vi.fn().mockImplementation(async (enabled) => ({
        success: true,
        data: {
          mediaPreviewMemoryLimitMiB: 20,
          streamLargeMediaPreviews: enabled,
          maxFileBytes: 2 * 1024 * 1024 * 1024,
          maxSessionBytes: 5 * 1024 * 1024 * 1024
        }
      }))
    },
    bodyProcessor: {
      getConfig: vi.fn().mockResolvedValue({
        success: true,
        data: { enabled: true, rules: [firstRule, secondRule], revision: 2 }
      }),
      saveConfig: vi.fn().mockImplementation(async (config) => ({
        success: true,
        data: { ...config, revision: 3 }
      })),
      test: vi.fn().mockResolvedValue({
        success: true,
        data: {
          matched: true,
          applied: true,
          body: '{"ok":true}',
          ruleId: 'rule-1',
          ruleName: 'Example API',
          revision: 0
        }
      })
    },
    logs: {
      getSettings: vi.fn().mockResolvedValue({
        success: true,
        data: {
          persistLogs: true,
          logRetentionDays: 14,
          persistMediaBodies: false,
          maxLogDiskUsageMiB: 1024
        }
      }),
      getDir: vi.fn().mockResolvedValue({ success: true, data: '/tmp/captures' }),
      getStorageStatus: vi.fn().mockResolvedValue({
        success: true,
        data: { usedBytes: 256 * 1024 * 1024, quotaBytes: 1024 * 1024 * 1024 }
      }),
      setPersist: vi.fn().mockResolvedValue({ success: true, data: null }),
      setRetention: vi.fn().mockResolvedValue({ success: true, data: null }),
      setMediaBodies: vi.fn().mockResolvedValue({ success: true, data: null }),
      setMaxDiskUsage: vi.fn().mockResolvedValue({
        success: true,
        data: { usedBytes: 128 * 1024 * 1024, quotaBytes: 512 * 1024 * 1024 }
      }),
      reveal: vi.fn().mockResolvedValue({ success: true, data: null })
    },
    mcp: {
      getStatus: vi.fn().mockResolvedValue({
        success: true,
        data: {
          enabled: false,
          running: false,
          port: 17888,
          endpoint: 'http://127.0.0.1:17888/mcp'
        }
      }),
      setEnabled: vi.fn(),
      setPort: vi.fn(),
      getConnectionConfig: vi.fn().mockResolvedValue({ success: true, data: '{}' }),
      rotateToken: vi.fn(),
      testConnection: vi.fn()
    }
  }
  ;(window as never as { api: typeof api }).api = api
  return api
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function openProcessorTab(panel: SettingsPanel): void {
  panel.getElement().querySelector<HTMLButtonElement>('#settings-tab-processor')!.click()
}

describe('SettingsPanel', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      }))
    })
    if (!Range.prototype.getClientRects) {
      Range.prototype.getClientRects = () => [] as unknown as DOMRectList
    }
    if (!Range.prototype.getBoundingClientRect) {
      Range.prototype.getBoundingClientRect = () => new DOMRect()
    }
    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class {
        observe(): void {
          return undefined
        }
        unobserve(): void {
          return undefined
        }
        disconnect(): void {
          return undefined
        }
      }
    }
  })

  it('loads persisted settings, logs directory, rules, and CodeMirror editor', async () => {
    installApi()
    const panel = new SettingsPanel(vi.fn())
    document.body.appendChild(panel.getElement())

    await flush()

    expect(
      panel.getElement().querySelector<HTMLSelectElement>('#setting-media-preview-memory')!.value
    ).toBe('20')
    expect(
      panel.getElement().querySelector<HTMLInputElement>('#setting-media-preview-stream')!.checked
    ).toBe(true)
    expect(panel.getElement().querySelector<HTMLInputElement>('#setting-persist')!.checked).toBe(
      true
    )
    expect(panel.getElement().querySelector<HTMLInputElement>('#setting-retention')!.value).toBe(
      '14'
    )
    expect(
      panel.getElement().querySelector<HTMLInputElement>('#setting-media-bodies')!.checked
    ).toBe(false)
    expect(
      panel.getElement().querySelector<HTMLInputElement>('#setting-max-disk-usage')!.value
    ).toBe('1024')
    expect(panel.getElement().querySelector('#setting-storage-usage')?.textContent).toBe(
      '256.0 MB / 1024.0 MB'
    )
    expect(panel.getElement().querySelector('#setting-dir')?.textContent).toBe('/tmp/captures')
    expect(panel.getElement().querySelectorAll('.settings-status')).toHaveLength(0)

    const logsTab = panel.getElement().querySelector<HTMLButtonElement>('#settings-tab-logs')!
    const processorTab = panel
      .getElement()
      .querySelector<HTMLButtonElement>('#settings-tab-processor')!
    expect(logsTab.getAttribute('aria-selected')).toBe('true')
    expect(logsTab.tabIndex).toBe(0)
    expect(panel.getElement().querySelector<HTMLElement>('#settings-panel-logs')!.hidden).toBe(
      false
    )
    expect(panel.getElement().querySelector<HTMLElement>('#settings-panel-processor')!.hidden).toBe(
      true
    )

    logsTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    expect(processorTab.getAttribute('aria-selected')).toBe('true')
    expect(processorTab.tabIndex).toBe(0)
    expect(document.activeElement).toBe(processorTab)
    expect(panel.getElement().querySelector<HTMLElement>('#settings-panel-logs')!.hidden).toBe(true)
    expect(panel.getElement().querySelector<HTMLElement>('#settings-panel-processor')!.hidden).toBe(
      false
    )

    expect(panel.getElement().querySelector<HTMLInputElement>('#processor-enabled')!.checked).toBe(
      true
    )
    expect(panel.getElement().querySelector('label[for="processor-enabled"]')?.textContent).toBe(
      'Body Processor'
    )
    expect(
      panel.getElement().querySelector('.body-processor-settings .settings-row-desc')?.textContent
    ).toContain('The first enabled matching rule is applied.')
    expect(panel.getElement().querySelectorAll('.processor-rule-item')).toHaveLength(2)
    expect(panel.getElement().querySelector('.processor-rule-name')?.textContent).toBe(
      'Example API'
    )
    expect(panel.getElement().querySelector('.cm-content')?.textContent).toBe(
      'return JSON.parse(context.body)'
    )
  })

  it('keeps rules visible but inactive while the body processor is disabled', async () => {
    const api = installApi()
    const panel = new SettingsPanel(vi.fn())
    document.body.appendChild(panel.getElement())
    await flush()
    openProcessorTab(panel)

    const processorEnabled = panel
      .getElement()
      .querySelector<HTMLInputElement>('#processor-enabled')!
    const workspace = panel.getElement().querySelector<HTMLElement>('#processor-workspace')!

    expect(workspace.hidden).toBe(false)

    processorEnabled.checked = false
    processorEnabled.dispatchEvent(new Event('change', { bubbles: true }))
    expect(workspace.hidden).toBe(false)
    await flush()

    expect(api.bodyProcessor.saveConfig).toHaveBeenLastCalledWith({
      enabled: false,
      rules: [firstRule, secondRule]
    })

    processorEnabled.checked = true
    processorEnabled.dispatchEvent(new Event('change', { bubbles: true }))
    expect(workspace.hidden).toBe(false)
    await flush()

    expect(api.bodyProcessor.saveConfig).toHaveBeenLastCalledWith({
      enabled: true,
      rules: [firstRule, secondRule]
    })
    expect(
      panel
        .getElement()
        .querySelector<HTMLInputElement>(
          '.processor-rule-item[data-rule-id="rule-1"] .processor-rule-enabled'
        )!.checked
    ).toBe(true)
    expect(
      panel
        .getElement()
        .querySelector<HTMLInputElement>(
          '.processor-rule-item[data-rule-id="rule-2"] .processor-rule-enabled'
        )!.checked
    ).toBe(false)
  })

  it('saves valid log changes and rejects invalid numeric limits locally', async () => {
    const api = installApi()
    const onStatus = vi.fn()
    const panel = new SettingsPanel(vi.fn(), vi.fn(), onStatus)
    document.body.appendChild(panel.getElement())
    await flush()

    const persist = panel.getElement().querySelector<HTMLInputElement>('#setting-persist')!
    persist.checked = false
    persist.dispatchEvent(new Event('change', { bubbles: true }))

    const mediaBodies = panel.getElement().querySelector<HTMLInputElement>('#setting-media-bodies')!
    mediaBodies.checked = true
    mediaBodies.dispatchEvent(new Event('change', { bubbles: true }))

    const retention = panel.getElement().querySelector<HTMLInputElement>('#setting-retention')!
    retention.value = '30'
    retention.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    retention.value = '30.5'
    retention.dispatchEvent(new Event('change', { bubbles: true }))

    const maxDiskUsage = panel
      .getElement()
      .querySelector<HTMLInputElement>('#setting-max-disk-usage')!
    maxDiskUsage.value = '512'
    maxDiskUsage.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()

    expect(api.logs.setPersist).toHaveBeenCalledWith(false)
    expect(api.logs.setMediaBodies).toHaveBeenCalledWith(true)
    expect(api.logs.setRetention).toHaveBeenCalledWith(30)
    expect(api.logs.setMaxDiskUsage).toHaveBeenCalledWith(512)
    expect(retention.value).toBe('30')
    expect(maxDiskUsage.value).toBe('512')
    expect(panel.getElement().querySelector('#setting-storage-usage')?.textContent).toBe(
      '128.0 MB / 512.0 MB'
    )

    maxDiskUsage.value = '99'
    maxDiskUsage.dispatchEvent(new Event('change', { bubbles: true }))

    expect(api.logs.setMaxDiskUsage).toHaveBeenCalledTimes(1)
    expect(maxDiskUsage.value).toBe('512')
    expect(onStatus).toHaveBeenLastCalledWith('Enter a whole number between 100 and 102400.', true)
    expect(panel.getElement().querySelectorAll('.settings-status')).toHaveLength(0)
  })

  it('updates media preview settings for future traffic and rolls controls back on failure', async () => {
    const api = installApi()
    const onStatus = vi.fn()
    const panel = new SettingsPanel(vi.fn(), vi.fn(), onStatus)
    document.body.appendChild(panel.getElement())
    await flush()

    const memory = panel
      .getElement()
      .querySelector<HTMLSelectElement>('#setting-media-preview-memory')!
    memory.value = '50'
    memory.dispatchEvent(new Event('change'))
    await flush()

    expect(api.mediaPreview.setMemoryLimit).toHaveBeenCalledWith(50)
    expect(memory.value).toBe('50')
    expect(onStatus).toHaveBeenLastCalledWith(
      'Media inline preview limit updated for future traffic.',
      false
    )

    api.mediaPreview.setMemoryLimit.mockResolvedValueOnce({
      success: false,
      error: 'memory update failed',
      code: 'TEST_FAILURE'
    })
    memory.value = '10'
    memory.dispatchEvent(new Event('change'))
    await flush()

    expect(memory.value).toBe('50')
    expect(onStatus).toHaveBeenLastCalledWith('memory update failed', true)

    const stream = panel
      .getElement()
      .querySelector<HTMLInputElement>('#setting-media-preview-stream')!
    stream.checked = false
    stream.dispatchEvent(new Event('change'))
    await flush()
    expect(api.mediaPreview.setStreamLarge).toHaveBeenCalledWith(false)
    expect(stream.checked).toBe(false)

    api.mediaPreview.setStreamLarge.mockResolvedValueOnce({
      success: false,
      error: 'stream update failed',
      code: 'TEST_FAILURE'
    })
    stream.checked = true
    stream.dispatchEvent(new Event('change'))
    await flush()

    expect(stream.checked).toBe(false)
    expect(onStatus).toHaveBeenLastCalledWith('stream update failed', true)
  })

  it('loads Logs and Processor independently when one tab fails', async () => {
    const api = installApi()
    api.logs.getSettings.mockRejectedValueOnce(new Error('Logs unavailable'))
    const onStatus = vi.fn()
    const panel = new SettingsPanel(vi.fn(), vi.fn(), onStatus)
    document.body.appendChild(panel.getElement())
    await flush()

    expect(onStatus).toHaveBeenCalledWith('Failed to load log settings.', true)
    expect(panel.getElement().querySelector('#setting-dir')?.textContent).toBe('Unavailable')

    openProcessorTab(panel)
    expect(panel.getElement().querySelectorAll('.processor-rule-item')).toHaveLength(2)
  })

  it('adds, deletes, edits, enables, and keyboard-reorders rules', async () => {
    installApi()
    const panel = new SettingsPanel(vi.fn())
    document.body.appendChild(panel.getElement())
    await flush()
    openProcessorTab(panel)

    panel.getElement().querySelector<HTMLButtonElement>('#processor-rule-add')!.click()
    await flush()
    expect(panel.getElement().querySelectorAll('.processor-rule-item')).toHaveLength(3)

    const name = panel.getElement().querySelector<HTMLInputElement>('#processor-rule-name')!
    name.value = 'New Rule'
    name.dispatchEvent(new Event('input', { bubbles: true }))
    const matcherType = panel
      .getElement()
      .querySelector<HTMLSelectElement>('#processor-rule-match-type')!
    matcherType.value = 'regex'
    matcherType.dispatchEvent(new Event('change', { bubbles: true }))
    const matcher = panel
      .getElement()
      .querySelector<HTMLInputElement>('#processor-rule-match-value')!
    matcher.value = 'new\\.test$'
    matcher.dispatchEvent(new Event('input', { bubbles: true }))

    const selected = panel
      .getElement()
      .querySelector<HTMLElement>('.processor-rule-item.is-selected')!
    const enabled = selected.querySelector<HTMLInputElement>('.processor-rule-enabled')!
    enabled.checked = true
    enabled.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()

    panel
      .getElement()
      .querySelector<HTMLButtonElement>('.processor-rule-item.is-selected .processor-rule-grip')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    await flush()
    expect(panel.getElement().querySelector('#processor-order-status')?.textContent).toContain(
      'priority 2'
    )

    expect(
      panel.getElement().querySelector('.processor-rule-item.is-selected .processor-rule-delete')
    ).toBeNull()
    panel.getElement().querySelector<HTMLButtonElement>('#processor-rule-delete')!.click()
    await flush()
    expect(panel.getElement().querySelectorAll('.processor-rule-item')).toHaveLength(2)
  })

  it('tests HTTP and Socket samples and saves the selected rule', async () => {
    const api = installApi()
    const onSaved = vi.fn()
    const panel = new SettingsPanel(vi.fn(), onSaved)
    document.body.appendChild(panel.getElement())
    await flush()
    openProcessorTab(panel)

    panel.getElement().querySelector<HTMLButtonElement>('#processor-test')!.click()
    await flush()
    expect(api.bodyProcessor.test).toHaveBeenLastCalledWith({
      rule: firstRule,
      context: {
        transport: 'http',
        direction: 'request',
        body: '{}',
        bodyEncoding: 'utf8',
        url: 'https://example.com/api',
        method: 'POST',
        status: 200,
        requestHeaders: { 'content-type': 'application/json' },
        responseHeaders: { 'content-type': 'application/json' }
      }
    })
    expect(panel.getElement().querySelector('#processor-test-output')?.textContent).toBe(
      '{"ok":true}'
    )

    panel.getElement().querySelector<HTMLButtonElement>('#processor-tab-websocketSent')!.click()
    await flush()
    panel.getElement().querySelector<HTMLButtonElement>('#processor-test')!.click()
    await flush()
    expect(api.bodyProcessor.test).toHaveBeenLastCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          transport: 'websocket',
          direction: 'sent',
          bodyEncoding: 'utf8',
          websocket: expect.objectContaining({ opcode: 'text' })
        })
      })
    )

    expect(panel.getElement().querySelector('#processor-save')).toBeNull()
    const actions = panel.getElement().querySelector('.processor-rule-editor-actions')!
    expect(actions.querySelector('#processor-rule-save')).not.toBeNull()
    expect(actions.querySelector('#processor-rule-delete')).not.toBeNull()

    panel.getElement().querySelector<HTMLButtonElement>('#processor-rule-save')!.click()
    await flush()
    expect(api.bodyProcessor.saveConfig).toHaveBeenCalledWith({
      enabled: true,
      rules: [firstRule, secondRule]
    })
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  it('does not persist drafts from other rules when saving the selected rule', async () => {
    const api = installApi()
    const panel = new SettingsPanel(vi.fn())
    document.body.appendChild(panel.getElement())
    await flush()
    openProcessorTab(panel)

    const firstName = panel.getElement().querySelector<HTMLInputElement>('#processor-rule-name')!
    firstName.value = 'Unsaved draft'
    firstName.dispatchEvent(new Event('input', { bubbles: true }))
    expect(panel.getElement().querySelector('#processor-rule-save-state')?.textContent).toBe(
      'Unsaved changes'
    )
    expect(
      panel
        .getElement()
        .querySelector('.processor-rule-item[data-rule-id="rule-1"] .processor-rule-dirty')
        ?.textContent
    ).toBe('Unsaved')

    panel
      .getElement()
      .querySelector<HTMLButtonElement>(
        '.processor-rule-item[data-rule-id="rule-2"] .processor-rule-select'
      )!
      .click()
    const secondName = panel.getElement().querySelector<HTMLInputElement>('#processor-rule-name')!
    secondName.value = 'Saved Socket'
    secondName.dispatchEvent(new Event('input', { bubbles: true }))

    panel.getElement().querySelector<HTMLButtonElement>('#processor-rule-save')!.click()
    await flush()

    expect(api.bodyProcessor.saveConfig).toHaveBeenCalledWith({
      enabled: true,
      rules: [firstRule, { ...secondRule, name: 'Saved Socket' }]
    })
    expect(panel.getElement().querySelector('#processor-rule-save-state')?.textContent).toBe('')
    expect(
      panel
        .getElement()
        .querySelector('.processor-rule-item[data-rule-id="rule-1"] .processor-rule-dirty')
        ?.textContent
    ).toBe('Unsaved')
  })

  it('saves enabled state immediately without clearing form drafts', async () => {
    const api = installApi()
    const panel = new SettingsPanel(vi.fn())
    document.body.appendChild(panel.getElement())
    await flush()
    openProcessorTab(panel)

    const name = panel.getElement().querySelector<HTMLInputElement>('#processor-rule-name')!
    name.value = 'Unsaved name'
    name.dispatchEvent(new Event('input', { bubbles: true }))

    const enabled = panel
      .getElement()
      .querySelector<HTMLInputElement>(
        '.processor-rule-item[data-rule-id="rule-1"] .processor-rule-enabled'
      )!
    enabled.checked = false
    enabled.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()

    expect(api.bodyProcessor.saveConfig).toHaveBeenCalledWith({
      enabled: true,
      rules: [{ ...firstRule, enabled: false }, secondRule]
    })
    expect(panel.getElement().querySelector('#processor-rule-save-state')?.textContent).toBe(
      'Unsaved changes'
    )
    expect(
      panel
        .getElement()
        .querySelector('.processor-rule-item[data-rule-id="rule-1"] .processor-rule-dirty')
        ?.textContent
    ).toBe('Unsaved')
  })

  it('does not mark a rule dirty when only enabled state changes', async () => {
    const api = installApi()
    const panel = new SettingsPanel(vi.fn())
    document.body.appendChild(panel.getElement())
    await flush()
    openProcessorTab(panel)

    const enabled = panel
      .getElement()
      .querySelector<HTMLInputElement>(
        '.processor-rule-item[data-rule-id="rule-1"] .processor-rule-enabled'
      )!
    enabled.checked = false
    enabled.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()

    expect(api.bodyProcessor.saveConfig).toHaveBeenCalledTimes(1)
    expect(panel.getElement().querySelector('#processor-rule-save-state')?.textContent).toBe('')
    expect(
      panel
        .getElement()
        .querySelector('.processor-rule-item[data-rule-id="rule-1"] .processor-rule-dirty')
        ?.textContent
    ).toBe('')
  })

  it('validates exact hostnames and regular expressions before saving', async () => {
    const api = installApi()
    const panel = new SettingsPanel(vi.fn())
    document.body.appendChild(panel.getElement())
    await flush()
    openProcessorTab(panel)

    const matcher = panel
      .getElement()
      .querySelector<HTMLInputElement>('#processor-rule-match-value')!
    matcher.value = 'https://example.com/path'
    matcher.dispatchEvent(new Event('input', { bubbles: true }))
    expect(matcher.getAttribute('aria-invalid')).toBe('true')
    expect(panel.getElement().querySelector('#processor-rule-match-status')?.textContent).toContain(
      'without a scheme'
    )

    panel.getElement().querySelector<HTMLButtonElement>('#processor-rule-save')!.click()
    await flush()
    expect(api.bodyProcessor.saveConfig).not.toHaveBeenCalled()

    const matcherType = panel
      .getElement()
      .querySelector<HTMLSelectElement>('#processor-rule-match-type')!
    matcherType.value = 'regex'
    matcherType.dispatchEvent(new Event('change', { bubbles: true }))
    matcher.value = '['
    matcher.dispatchEvent(new Event('input', { bubbles: true }))
    expect(matcher.getAttribute('aria-invalid')).toBe('true')
    expect(panel.getElement().querySelector('#processor-rule-match-status')?.textContent).toContain(
      'Invalid regular expression'
    )

    matcher.value = '(^|\\.)example\\.com$'
    matcher.dispatchEvent(new Event('input', { bubbles: true }))
    expect(matcher.getAttribute('aria-invalid')).toBe('false')
    expect(
      panel.getElement().querySelector<HTMLElement>('#processor-rule-match-status')?.hidden
    ).toBe(true)
  })

  it('closes from the close button and invokes onClose once', async () => {
    installApi()
    const onClose = vi.fn()
    const panel = new SettingsPanel(onClose)
    document.body.appendChild(panel.getElement())

    panel.getElement().querySelector<HTMLButtonElement>('.ui-dialog__close')!.click()

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(document.body.contains(panel.getElement())).toBe(false)
  })
})
