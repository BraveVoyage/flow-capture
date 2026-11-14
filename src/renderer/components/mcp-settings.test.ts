// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { McpSettings } from './mcp-settings'
import { confirmDialog } from '../ui/dialog'
import { formatA11yViolations, runA11y } from '../test/a11y'

vi.mock('../ui/dialog', () => ({ confirmDialog: vi.fn() }))

const running = {
  enabled: true,
  running: true,
  port: 17888,
  endpoint: 'http://127.0.0.1:17888/mcp'
}

function installApi(): Record<string, ReturnType<typeof vi.fn>> {
  const api = {
    getStatus: vi.fn().mockResolvedValue({ success: true, data: running }),
    setEnabled: vi.fn().mockResolvedValue({ success: true, data: running }),
    setPort: vi.fn().mockResolvedValue({ success: true, data: running }),
    getConnectionConfig: vi.fn().mockImplementation(async (transport) => ({
      success: true,
      data: JSON.stringify({ transport, token: 'secret' })
    })),
    rotateToken: vi.fn().mockResolvedValue({ success: true, data: null }),
    testConnection: vi.fn().mockResolvedValue({ success: true, data: { toolCount: 6 } })
  }
  ;(window as never as { api: { mcp: typeof api } }).api = { mcp: api }
  return api
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('McpSettings', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    vi.clearAllMocks()
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) }
    })
  })

  it('loads and copies HTTP/stdio configurations', async () => {
    const api = installApi()
    const panel = new McpSettings(vi.fn())
    document.body.appendChild(panel.getElement())
    await panel.load()
    await flush()
    expect(
      panel.getElement().querySelector<HTMLTextAreaElement>('#setting-mcp-config')!.value
    ).toContain('http')

    panel.getElement().querySelector<HTMLSelectElement>('#setting-mcp-transport')!.value = 'stdio'
    panel
      .getElement()
      .querySelector<HTMLSelectElement>('#setting-mcp-transport')!
      .dispatchEvent(new Event('change'))
    await flush()
    expect(api.getConnectionConfig).toHaveBeenLastCalledWith('stdio')
    panel.getElement().querySelector<HTMLButtonElement>('#setting-mcp-copy')!.click()
    await flush()
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining('stdio'))
  })

  it('applies enable, port, connection test, and confirmed token rotation', async () => {
    const api = installApi()
    const onStatus = vi.fn()
    const panel = new McpSettings(onStatus)
    document.body.appendChild(panel.getElement())
    await panel.load()
    await flush()

    panel.getElement().querySelector<HTMLButtonElement>('#setting-mcp-test')!.click()
    await flush()
    expect(onStatus).toHaveBeenCalledWith('MCP connection succeeded with 6 read-only tools.', false)

    const port = panel.getElement().querySelector<HTMLInputElement>('#setting-mcp-port')!
    port.value = '19000'
    panel.getElement().querySelector<HTMLButtonElement>('#setting-mcp-apply-port')!.click()
    await flush()
    expect(api.setPort).toHaveBeenCalledWith(19000)

    vi.mocked(confirmDialog).mockResolvedValue(true)
    panel.getElement().querySelector<HTMLButtonElement>('#setting-mcp-rotate')!.click()
    await flush()
    expect(api.rotateToken).toHaveBeenCalled()
    expect(api.getConnectionConfig).toHaveBeenCalled()
  })

  it('rejects an invalid port locally and has no accessibility violations', async () => {
    const api = installApi()
    const onStatus = vi.fn()
    const panel = new McpSettings(onStatus)
    document.body.appendChild(panel.getElement())
    await panel.load()
    await flush()
    const port = panel.getElement().querySelector<HTMLInputElement>('#setting-mcp-port')!
    port.value = '0'
    panel.getElement().querySelector<HTMLButtonElement>('#setting-mcp-apply-port')!.click()
    expect(api.setPort).not.toHaveBeenCalled()
    expect(onStatus).toHaveBeenCalledWith(expect.stringContaining('between 1 and 65535'), true)

    const results = await runA11y(panel.getElement())
    expect(results.violations, formatA11yViolations(results)).toEqual([])
  })
})
