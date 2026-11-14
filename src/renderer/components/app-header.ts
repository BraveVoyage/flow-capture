/** Application toolbar: capture lifecycle, proxy settings and global actions. */

import { CaptureHealth, DEFAULT_PROXY_PORT } from '../../main/types/proxy'
import { i18n } from '../i18n'
import { confirmDialog } from '../ui/dialog'
import { createIcon, createIconButton } from '../ui/icons'

export class AppHeader {
  private readonly container: HTMLElement
  private readonly toggleButton: HTMLButtonElement
  private isRunning = false
  private startCallback: (() => void) | null = null
  private stopCallback: (() => void) | null = null
  private readonly portInput: HTMLInputElement
  private readonly statusLabel: HTMLSpanElement
  private readonly healthBadge: HTMLSpanElement
  private readonly lanIpLabel: HTMLSpanElement
  private readonly localCaptureCheckbox: HTMLInputElement
  private readonly localHttpsInterceptCheckbox: HTMLInputElement
  private readonly lanAccessCheckbox: HTMLInputElement
  private readonly lanHttpsInterceptCheckbox: HTMLInputElement
  private readonly certificateButton: HTMLButtonElement
  private certificateCallback: (() => void) | null = null
  private readonly sendRequestButton: HTMLButtonElement
  private sendRequestCallback: (() => void) | null = null
  private readonly clearAllButton: HTMLButtonElement
  private clearAllCallback: (() => void) | null = null
  private readonly settingsButton: HTMLButtonElement
  private settingsCallback: (() => void) | null = null

  constructor() {
    this.container = document.createElement('header')
    this.container.className = 'app-header'

    const toolbar = document.createElement('div')
    toolbar.className = 'toolbar'
    toolbar.setAttribute('role', 'group')
    toolbar.setAttribute('aria-label', 'Capture controls')

    const captureGroup = this.createGroup('Capture')
    const endpointGroup = this.createGroup('Proxy endpoint')
    const optionsGroup = this.createGroup('Capture options')
    const statusGroup = this.createGroup('Capture status', 'toolbar-group--status')
    const actionsGroup = this.createGroup('Global actions')

    this.toggleButton = document.createElement('button')
    this.toggleButton.type = 'button'
    this.toggleButton.id = 'toggle-btn'
    this.toggleButton.className = 'ui-button ui-button--primary capture-toggle-btn'
    this.updateToggleButtonUI()
    this.toggleButton.addEventListener('click', () => {
      if (this.isRunning) this.stopCallback?.()
      else this.startCallback?.()
    })
    captureGroup.appendChild(this.toggleButton)

    const portLabel = document.createElement('label')
    portLabel.textContent = 'Port'
    portLabel.htmlFor = 'port-input'
    this.portInput = document.createElement('input')
    this.portInput.className = 'ui-input'
    this.portInput.type = 'number'
    this.portInput.id = 'port-input'
    this.portInput.value = String(DEFAULT_PROXY_PORT)
    this.portInput.min = '1'
    this.portInput.max = '65535'

    const lanIpText = document.createElement('span')
    lanIpText.id = 'lan-ip-label'
    lanIpText.className = 'ui-field__label'
    lanIpText.textContent = 'LAN IP'
    this.lanIpLabel = document.createElement('span')
    this.lanIpLabel.id = 'lan-ip-value'
    this.lanIpLabel.className = 'lan-ip-value'
    this.lanIpLabel.setAttribute('aria-labelledby', lanIpText.id)
    this.lanIpLabel.setAttribute('aria-live', 'polite')
    const lanEndpointField = document.createElement('div')
    lanEndpointField.className = 'proxy-endpoint-field'
    lanEndpointField.append(lanIpText, this.lanIpLabel)

    const portEndpointField = document.createElement('div')
    portEndpointField.className = 'proxy-endpoint-field'
    portEndpointField.append(portLabel, this.portInput)

    // Present the proxy endpoint in host:port order. The LAN IP is the value
    // users need first when configuring another device; the editable port is
    // secondary endpoint detail.
    endpointGroup.append(lanEndpointField, portEndpointField)

    this.localCaptureCheckbox = this.createCheckbox(
      optionsGroup,
      'local-capture-checkbox',
      'This Computer',
      'Automatically route this computer through Flow Capture while capture is running.',
      'local-capture-control'
    )
    this.localHttpsInterceptCheckbox = this.createCheckbox(
      optionsGroup,
      'local-https-intercept-checkbox',
      'Local HTTPS/WSS',
      'Decrypt HTTPS and WSS only for proxy connections from this computer through loopback.',
      'local-https-intercept-control'
    )
    this.lanAccessCheckbox = this.createCheckbox(
      optionsGroup,
      'lan-access-checkbox',
      'LAN Access',
      'Expose the unauthenticated proxy to the local network. A running listener restarts immediately.',
      'lan-access-control'
    )
    this.lanHttpsInterceptCheckbox = this.createCheckbox(
      optionsGroup,
      'lan-https-intercept-checkbox',
      'LAN HTTPS/WSS',
      'Decrypt HTTPS and WSS only for LAN devices after they trust the Flow Capture CA.',
      'lan-https-intercept-control'
    )

    this.healthBadge = document.createElement('span')
    this.healthBadge.className = 'capture-health-badge'
    this.healthBadge.hidden = true
    this.healthBadge.setAttribute('role', 'status')
    this.statusLabel = document.createElement('span')
    this.statusLabel.id = 'status-label'
    this.statusLabel.className = 'status-label'
    this.statusLabel.dataset.state = 'stopped'
    this.statusLabel.setAttribute('role', 'status')
    this.statusLabel.setAttribute('aria-live', 'polite')
    this.statusLabel.textContent = 'Stopped'
    statusGroup.append(this.healthBadge, this.statusLabel)

    this.certificateButton = document.createElement('button')
    this.certificateButton.type = 'button'
    this.certificateButton.className = 'ui-button certificate-setup-btn'
    this.certificateButton.textContent = 'Certificate Setup…'
    this.certificateButton.addEventListener('click', () => this.certificateCallback?.())

    this.clearAllButton = document.createElement('button')
    this.clearAllButton.type = 'button'
    this.clearAllButton.className = 'ui-button ui-button--danger clear-all-btn'
    this.clearAllButton.append(
      createIcon('trash'),
      document.createTextNode(i18n.t('actions.clearAll'))
    )
    this.clearAllButton.addEventListener('click', async () => {
      if (await confirmDialog(i18n.t('actions.confirmClear'), i18n.t('actions.clearAll'))) {
        this.clearAllCallback?.()
      }
    })

    this.sendRequestButton = createIconButton('send', i18n.t('sendRequest.openDialog'))
    this.sendRequestButton.classList.add('send-request-btn')
    this.sendRequestButton.addEventListener('click', () => this.sendRequestCallback?.())

    this.settingsButton = createIconButton('settings', 'Settings')
    this.settingsButton.classList.add('settings-btn')
    this.settingsButton.addEventListener('click', () => this.settingsCallback?.())
    actionsGroup.append(
      this.sendRequestButton,
      this.certificateButton,
      this.clearAllButton,
      this.settingsButton
    )

    toolbar.append(captureGroup, endpointGroup, optionsGroup, statusGroup, actionsGroup)
    this.container.appendChild(toolbar)
  }

  private createGroup(label: string, extraClass = ''): HTMLElement {
    const group = document.createElement('div')
    group.className = `toolbar-group ${extraClass}`.trim()
    group.setAttribute('role', 'group')
    group.setAttribute('aria-label', label)
    return group
  }

  private createCheckbox(
    parent: HTMLElement,
    id: string,
    labelText: string,
    description: string,
    className: string
  ): HTMLInputElement {
    const wrapper = document.createElement('div')
    wrapper.className = className
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.id = id
    const descriptionId = `${id}-description`
    checkbox.setAttribute('aria-describedby', descriptionId)
    const label = document.createElement('label')
    label.htmlFor = id
    label.textContent = labelText
    label.title = description
    const descriptionElement = document.createElement('span')
    descriptionElement.id = descriptionId
    descriptionElement.className = 'ui-visually-hidden'
    descriptionElement.textContent = description
    wrapper.append(checkbox, label, descriptionElement)
    parent.appendChild(wrapper)
    return checkbox
  }

  getElement(): HTMLElement {
    return this.container
  }

  onStart(callback: () => void): void {
    this.startCallback = callback
  }

  onStop(callback: () => void): void {
    this.stopCallback = callback
  }

  /** Trigger the same start/stop path as the visible capture button. */
  toggleCapture(): void {
    this.toggleButton.click()
  }

  /** Trigger the same confirmation flow as the visible clear-all button. */
  requestClearAll(): void {
    this.clearAllButton.click()
  }

  private updateToggleButtonUI(): void {
    const label = this.isRunning ? 'Stop' : 'Start'
    this.toggleButton.replaceChildren(
      createIcon(this.isRunning ? 'stop' : 'play', 'ui-icon capture-toggle-icon'),
      Object.assign(document.createElement('span'), {
        className: 'capture-toggle-label',
        textContent: label
      })
    )
    this.toggleButton.className = `ui-button ${this.isRunning ? 'ui-button--danger' : 'ui-button--primary'} capture-toggle-btn`
    this.toggleButton.setAttribute('aria-label', `${label} capture`)
  }

  setRunning(running: boolean): void {
    this.isRunning = running
    this.updateToggleButtonUI()
    this.portInput.disabled = running
    this.statusLabel.textContent = running ? 'Running' : 'Stopped'
    this.statusLabel.dataset.state = running ? 'running' : 'stopped'
  }

  setCaptureHealth(health: CaptureHealth): void {
    const entries = [
      ['native packets dropped', health.nativePacketsDropped],
      ['native bytes dropped', health.nativeBytesDropped],
      ['WebSocket events dropped', health.wsEventsDropped],
      ['log records dropped', health.logLinesDropped],
      ['connections rejected', health.overloadedConnections]
    ] as const
    const active = entries.filter(([, count]) => count > 0)
    this.healthBadge.hidden = active.length === 0
    this.healthBadge.textContent = active.length === 0 ? '' : 'Capture incomplete'
    this.healthBadge.title = active.map(([label, count]) => `${label}: ${count}`).join('\n')
  }

  getPort(): number {
    return parseInt(this.portInput.value) || DEFAULT_PROXY_PORT
  }

  setPort(port: number): void {
    this.portInput.value = String(port)
  }

  async loadLanIp(): Promise<void> {
    try {
      const result = await window.api.proxy.getLanIp()
      if (result.success && result.data) {
        this.lanIpLabel.textContent = result.data
        this.lanIpLabel.title = `LAN IP: ${result.data}`
      } else {
        this.lanIpLabel.textContent = 'N/A'
      }
    } catch (error) {
      console.error('Failed to get LAN IP:', error)
      this.lanIpLabel.textContent = 'N/A'
    }
  }

  onLocalCaptureChange(callback: (enabled: boolean) => void): void {
    this.localCaptureCheckbox.addEventListener('change', () => {
      callback(this.localCaptureCheckbox.checked)
    })
  }

  setLocalCapture(enabled: boolean): void {
    this.localCaptureCheckbox.checked = enabled
  }

  onLocalHttpsInterceptChange(callback: (enabled: boolean) => void): void {
    this.localHttpsInterceptCheckbox.addEventListener('change', () => {
      callback(this.localHttpsInterceptCheckbox.checked)
    })
  }

  setLocalHttpsIntercept(enabled: boolean): void {
    this.localHttpsInterceptCheckbox.checked = enabled
  }

  onLanHttpsInterceptChange(callback: (enabled: boolean) => void): void {
    this.lanHttpsInterceptCheckbox.addEventListener('change', () => {
      callback(this.lanHttpsInterceptCheckbox.checked)
    })
  }

  setLanHttpsIntercept(enabled: boolean): void {
    this.lanHttpsInterceptCheckbox.checked = enabled
  }

  onLanAccessChange(callback: (enabled: boolean) => void): void {
    this.lanAccessCheckbox.addEventListener('change', () =>
      callback(this.lanAccessCheckbox.checked)
    )
  }

  setLanAccess(enabled: boolean): void {
    this.lanAccessCheckbox.checked = enabled
  }

  onOpenCertificateSetup(callback: () => void): void {
    this.certificateCallback = callback
  }

  onSendRequest(callback: () => void): void {
    this.sendRequestCallback = callback
  }

  onClearAll(callback: () => void): void {
    this.clearAllCallback = callback
  }

  onOpenSettings(callback: () => void): void {
    this.settingsCallback = callback
  }
}
