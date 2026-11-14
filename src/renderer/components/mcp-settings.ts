import { confirmDialog } from '../ui/dialog'
import type { McpStatus, McpTransport } from '../../main/types/mcp'

export class McpSettings {
  private readonly element: HTMLElement
  private status: McpStatus = {
    enabled: false,
    running: false,
    port: 17888,
    endpoint: 'http://127.0.0.1:17888/mcp'
  }
  private transport: McpTransport = 'http'
  private configRequest = 0

  constructor(private readonly onStatus: (message: string, isError: boolean) => void) {
    this.element = this.render()
    this.wire()
    this.updateControls()
  }

  getElement(): HTMLElement {
    return this.element
  }

  async load(): Promise<void> {
    try {
      const response = await window.api.mcp.getStatus()
      if (!response.success) throw new Error(response.error)
      this.applyStatus(response.data)
    } catch (error) {
      this.onStatus(errorMessage(error, 'Failed to load MCP settings.'), true)
      this.updateControls()
    }
  }

  private render(): HTMLElement {
    const section = document.createElement('section')
    section.className = 'settings-section mcp-settings'
    const heading = document.createElement('h3')
    heading.textContent = 'Model Context Protocol'
    section.appendChild(heading)

    const enabled = document.createElement('input')
    enabled.type = 'checkbox'
    enabled.id = 'setting-mcp-enabled'
    enabled.className = 'settings-toggle'
    section.appendChild(
      this.createRow(
        'Enable MCP',
        'Allow AI clients on this computer to read retained requests, responses, and WebSocket messages. Read-only; independent of proxy and LAN Access.',
        enabled
      )
    )

    const port = document.createElement('input')
    port.type = 'number'
    port.id = 'setting-mcp-port'
    port.className = 'settings-number'
    port.min = '1'
    port.max = '65535'
    port.step = '1'
    port.setAttribute('aria-label', 'Loopback port')
    port.value = String(this.status.port)
    const applyPort = document.createElement('button')
    applyPort.type = 'button'
    applyPort.id = 'setting-mcp-apply-port'
    applyPort.className = 'ui-button'
    applyPort.textContent = 'Apply Port'
    const portControl = document.createElement('div')
    portControl.className = 'mcp-port-control'
    portControl.append(port, applyPort)
    section.appendChild(
      this.createRow(
        'Loopback port',
        'The server always binds 127.0.0.1 and never follows LAN Access.',
        portControl
      )
    )

    const status = document.createElement('p')
    status.id = 'setting-mcp-status'
    status.className = 'settings-row-desc mcp-status'
    status.setAttribute('role', 'status')
    const endpoint = document.createElement('code')
    endpoint.id = 'setting-mcp-endpoint'
    endpoint.className = 'mcp-endpoint'
    const statusContent = document.createElement('div')
    statusContent.append(status, endpoint)
    section.appendChild(this.createRow('Server status', '', statusContent))

    const transport = document.createElement('select')
    transport.id = 'setting-mcp-transport'
    transport.className = 'settings-select'
    for (const [value, label] of [
      ['http', 'Streamable HTTP'],
      ['stdio', 'stdio (universal)']
    ] as const) {
      const option = document.createElement('option')
      option.value = value
      option.textContent = label
      transport.appendChild(option)
    }
    section.appendChild(
      this.createRow(
        'Client configuration',
        'Choose the transport supported by your MCP client. The app does not modify third-party configuration files.',
        transport
      )
    )

    const config = document.createElement('textarea')
    config.id = 'setting-mcp-config'
    config.className = 'mcp-config'
    config.readOnly = true
    config.rows = 14
    config.spellcheck = false
    config.setAttribute('aria-label', 'MCP client configuration JSON')
    section.appendChild(config)

    const warning = document.createElement('p')
    warning.className = 'settings-row-desc'
    warning.textContent =
      'The configuration contains a full-access local token. Captured cookies, authorization headers, and bodies are sensitive; do not share this configuration.'
    section.appendChild(warning)

    const copy = this.button('setting-mcp-copy', 'Copy Config')
    const test = this.button('setting-mcp-test', 'Test Connection')
    const rotate = this.button('setting-mcp-rotate', 'Rotate Token')
    rotate.classList.add('ui-button--danger')
    const actions = document.createElement('div')
    actions.className = 'mcp-actions'
    actions.append(copy, test, rotate)
    section.appendChild(actions)
    return section
  }

  private wire(): void {
    this.query<HTMLInputElement>('#setting-mcp-enabled').addEventListener(
      'change',
      async (event) => {
        const checkbox = event.currentTarget as HTMLInputElement
        const enabled = checkbox.checked
        checkbox.disabled = true
        try {
          const response = await window.api.mcp.setEnabled(enabled)
          if (!response.success) throw new Error(response.error)
          this.applyStatus(response.data)
          this.onStatus(
            response.data.running
              ? 'MCP is running.'
              : response.data.error || (enabled ? 'MCP did not start.' : 'MCP is disabled.'),
            Boolean(response.data.error)
          )
        } catch (error) {
          checkbox.checked = !enabled
          this.onStatus(errorMessage(error, 'Failed to change MCP state.'), true)
        } finally {
          checkbox.disabled = false
        }
      }
    )

    this.query<HTMLButtonElement>('#setting-mcp-apply-port').addEventListener('click', async () => {
      const input = this.query<HTMLInputElement>('#setting-mcp-port')
      const port = Number(input.value)
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        input.value = String(this.status.port)
        this.onStatus('Enter a whole port number between 1 and 65535.', true)
        return
      }
      const button = this.query<HTMLButtonElement>('#setting-mcp-apply-port')
      button.disabled = true
      try {
        const response = await window.api.mcp.setPort(port)
        if (!response.success) throw new Error(response.error)
        this.applyStatus(response.data)
        this.onStatus(response.data.error || 'MCP port updated.', Boolean(response.data.error))
      } catch (error) {
        input.value = String(this.status.port)
        this.onStatus(errorMessage(error, 'Failed to update MCP port.'), true)
      } finally {
        button.disabled = false
      }
    })

    this.query<HTMLSelectElement>('#setting-mcp-transport').addEventListener('change', (event) => {
      this.transport = (event.currentTarget as HTMLSelectElement).value as McpTransport
      void this.loadConfig()
    })

    this.query<HTMLButtonElement>('#setting-mcp-copy').addEventListener('click', async () => {
      try {
        const value = this.query<HTMLTextAreaElement>('#setting-mcp-config').value
        if (!value) throw new Error('Enable MCP and load a configuration first.')
        await navigator.clipboard.writeText(value)
        this.onStatus('MCP configuration copied. Keep the token private.', false)
      } catch (error) {
        this.onStatus(errorMessage(error, 'Failed to copy MCP configuration.'), true)
      }
    })

    this.query<HTMLButtonElement>('#setting-mcp-test').addEventListener('click', async () => {
      const button = this.query<HTMLButtonElement>('#setting-mcp-test')
      button.disabled = true
      try {
        const response = await window.api.mcp.testConnection()
        if (!response.success) throw new Error(response.error)
        this.onStatus(
          `MCP connection succeeded with ${response.data.toolCount} read-only tools.`,
          false
        )
      } catch (error) {
        this.onStatus(errorMessage(error, 'MCP connection test failed.'), true)
      } finally {
        this.updateControls()
      }
    })

    this.query<HTMLButtonElement>('#setting-mcp-rotate').addEventListener('click', async () => {
      const confirmed = await confirmDialog(
        'Rotate the MCP token? Every existing HTTP and stdio client configuration will stop working until you copy the new configuration.',
        'Rotate MCP Token'
      )
      if (!confirmed) return
      const button = this.query<HTMLButtonElement>('#setting-mcp-rotate')
      button.disabled = true
      try {
        const response = await window.api.mcp.rotateToken()
        if (!response.success) throw new Error(response.error)
        await this.loadConfig()
        this.onStatus('MCP token rotated. Copy the new configuration into each client.', false)
      } catch (error) {
        this.onStatus(errorMessage(error, 'Failed to rotate MCP token.'), true)
      } finally {
        this.updateControls()
      }
    })
  }

  private applyStatus(status: McpStatus): void {
    this.status = status
    this.query<HTMLInputElement>('#setting-mcp-enabled').checked = status.enabled
    this.query<HTMLInputElement>('#setting-mcp-port').value = String(status.port)
    const statusText = status.running
      ? 'Running'
      : status.error || (status.enabled ? 'Stopped' : 'Disabled')
    this.query<HTMLElement>('#setting-mcp-status').textContent = statusText
    this.query<HTMLElement>('#setting-mcp-status').dataset.state = status.error
      ? 'error'
      : status.running
        ? 'running'
        : 'stopped'
    this.query<HTMLElement>('#setting-mcp-endpoint').textContent = status.endpoint
    this.updateControls()
    void this.loadConfig()
  }

  private updateControls(): void {
    const config = this.query<HTMLTextAreaElement>('#setting-mcp-config')
    this.query<HTMLButtonElement>('#setting-mcp-copy').disabled =
      !this.status.running || !config.value
    this.query<HTMLButtonElement>('#setting-mcp-test').disabled = !this.status.running
    this.query<HTMLButtonElement>('#setting-mcp-rotate').disabled = !this.status.running
  }

  private async loadConfig(): Promise<void> {
    const request = ++this.configRequest
    const config = this.query<HTMLTextAreaElement>('#setting-mcp-config')
    if (!this.status.running) {
      config.value = ''
      config.placeholder = 'Enable MCP to generate a client configuration.'
      this.updateControls()
      return
    }
    config.placeholder = 'Loading configuration…'
    try {
      const response = await window.api.mcp.getConnectionConfig(this.transport)
      if (!response.success) throw new Error(response.error)
      if (request !== this.configRequest) return
      config.value = response.data
    } catch (error) {
      if (request !== this.configRequest) return
      config.value = ''
      this.onStatus(errorMessage(error, 'Failed to load MCP configuration.'), true)
    } finally {
      if (request === this.configRequest) this.updateControls()
    }
  }

  private createRow(labelText: string, description: string, control: HTMLElement): HTMLElement {
    const row = document.createElement('div')
    row.className = 'settings-row'
    const main = document.createElement('div')
    main.className = 'settings-row-main'
    const label = document.createElement('label')
    label.className = 'settings-row-label'
    label.textContent = labelText
    if (control.id) label.htmlFor = control.id
    main.appendChild(label)
    if (description) {
      const descriptionElement = document.createElement('p')
      descriptionElement.className = 'settings-row-desc'
      descriptionElement.textContent = description
      main.appendChild(descriptionElement)
    }
    row.append(main, control)
    return row
  }

  private button(id: string, text: string): HTMLButtonElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.id = id
    button.className = 'ui-button'
    button.textContent = text
    return button
  }

  private query<T extends Element>(selector: string): T {
    return this.element.querySelector<T>(selector)!
  }
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}
