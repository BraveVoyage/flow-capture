/** Unified certificate setup for this computer and LAN devices. */

import QRCode from 'qrcode'
import type { ProxyStatus } from '../../main/types/proxy'
import { createDialogShell, type DialogShell } from '../ui/dialog'

type SetupTab = 'local' | 'lan'
type Platform = 'macos' | 'windows' | 'linux' | 'unknown'

const HTTPS_TEST_URL = 'https://www.google.com'

export class CertWizard {
  private readonly shell: DialogShell
  private activeTab: SetupTab = 'local'
  private certPath: string | null = null
  private status: ProxyStatus | null = null
  private loading = true
  private error: string | null = null

  constructor(onClose: () => void, initialStatus?: ProxyStatus) {
    this.status = initialStatus ?? null
    this.shell = createDialogShell({
      title: 'Certificate Setup',
      className: 'cert-wizard-dialog',
      onClose
    })
    this.shell.dialog.classList.add('cert-wizard-overlay')
    this.shell.content.classList.add('cert-wizard')
    this.render()
    this.shell.show()
    void this.load()
  }

  getElement(): HTMLElement {
    return this.shell.dialog
  }

  private async load(): Promise<void> {
    this.loading = true
    this.error = null
    this.render()
    try {
      const prepared = await window.api.proxy.prepareCert()
      if (!prepared.success) throw new Error(prepared.error)
      this.certPath = prepared.data
      const status = await window.api.proxy.getStatus()
      if (!status.success) throw new Error(status.error)
      this.status = status.data
    } catch (error) {
      this.error = error instanceof Error ? error.message : 'Certificate setup is unavailable.'
    } finally {
      this.loading = false
      this.render()
    }
  }

  private render(): void {
    const tabs: { id: SetupTab; label: string }[] = [
      { id: 'local', label: 'This Computer' },
      { id: 'lan', label: 'LAN Devices' }
    ]
    const tabList = document.createElement('div')
    tabList.className = 'ui-segmented certificate-setup-tabs'
    tabList.setAttribute('role', 'tablist')
    tabList.setAttribute('aria-label', 'Certificate setup target')
    const selectTab = (id: SetupTab, restoreFocus: boolean): void => {
      this.activeTab = id
      this.render()
      if (restoreFocus) {
        queueMicrotask(() =>
          this.shell.content
            .querySelector<HTMLButtonElement>(`#certificate-setup-tab-${id}`)
            ?.focus()
        )
      }
    }
    tabs.forEach((_, index) => tabList.appendChild(this.createTab(tabs, index, selectTab)))

    const content = document.createElement('div')
    content.className = 'certificate-setup-content'
    content.setAttribute('role', 'tabpanel')
    content.id = 'certificate-setup-panel'
    content.setAttribute('aria-labelledby', `certificate-setup-tab-${this.activeTab}`)

    if (this.loading) {
      const loading = document.createElement('p')
      loading.className = 'certificate-setup-state'
      loading.setAttribute('role', 'status')
      loading.textContent = 'Preparing the Flow Capture CA…'
      content.appendChild(loading)
    } else if (this.error) {
      content.appendChild(this.createCallout('warning-box', 'Setup unavailable:', this.error))
      const retry = this.createButton('Retry', true)
      retry.addEventListener('click', () => void this.load())
      content.appendChild(retry)
    } else if (this.activeTab === 'local') {
      content.appendChild(this.renderLocalSetup())
    } else {
      content.appendChild(this.renderLanSetup())
    }

    this.shell.content.replaceChildren(tabList, content)
    this.shell.footer.hidden = false
    const close = this.createButton('Close', true)
    close.addEventListener('click', this.shell.close)
    this.shell.footer.replaceChildren(close)
  }

  private createTab(
    tabs: { id: SetupTab; label: string }[],
    index: number,
    selectTab: (id: SetupTab, restoreFocus: boolean) => void
  ): HTMLButtonElement {
    const tab = tabs[index]
    const button = document.createElement('button')
    button.type = 'button'
    button.id = `certificate-setup-tab-${tab.id}`
    button.className = 'ui-segmented__item'
    button.setAttribute('role', 'tab')
    button.setAttribute('aria-selected', String(this.activeTab === tab.id))
    button.setAttribute('aria-controls', 'certificate-setup-panel')
    button.tabIndex = this.activeTab === tab.id ? 0 : -1
    button.textContent = tab.label
    button.addEventListener('click', () => selectTab(tab.id, false))
    button.addEventListener('keydown', (event) => {
      let nextIndex: number | null = null
      if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length
      else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length
      else if (event.key === 'Home') nextIndex = 0
      else if (event.key === 'End') nextIndex = tabs.length - 1
      if (nextIndex === null) return
      event.preventDefault()
      selectTab(tabs[nextIndex].id, true)
    })
    return button
  }

  private renderLocalSetup(): HTMLElement {
    const section = this.createSection('Trust the CA on this computer')
    const description = document.createElement('p')
    description.textContent =
      'Install and trust the Flow Capture CA before enabling “Local HTTPS/WSS” for this computer.'

    const path = document.createElement('code')
    path.className = 'cert-path'
    path.textContent = this.certPath ?? 'CA path unavailable'

    const actions = document.createElement('div')
    actions.className = 'certificate-setup-actions'
    const install = this.createButton('Install Automatically', true)
    install.id = 'cert-auto-install'
    const reveal = this.createButton('Show Certificate File')
    const status = document.createElement('span')
    status.id = 'cert-install-status'
    status.className = 'install-status'
    status.setAttribute('role', 'status')
    status.setAttribute('aria-live', 'polite')
    actions.append(install, reveal, status)

    install.addEventListener('click', async () => {
      install.disabled = true
      status.textContent = 'Installing…'
      status.dataset.state = 'pending'
      try {
        const result = await window.api.proxy.installCert()
        status.textContent = result.success ? result.data.message : result.error
        status.dataset.state = result.success ? 'success' : 'error'
        status.setAttribute('role', result.success ? 'status' : 'alert')
      } catch {
        status.textContent = 'Installation failed. Use the certificate file for manual setup.'
        status.dataset.state = 'error'
        status.setAttribute('role', 'alert')
      } finally {
        install.disabled = false
      }
    })

    reveal.addEventListener('click', async () => {
      const result = await window.api.proxy.revealCert()
      if (!result.success) {
        status.textContent = result.error
        status.dataset.state = 'error'
        status.setAttribute('role', 'alert')
      }
    })

    const platform = this.detectPlatform()
    const manual = document.createElement('p')
    manual.className = 'certificate-setup-note'
    manual.textContent = this.localTrustInstruction(platform)

    const test = this.createButton('Test HTTPS Connection')
    test.id = 'test-https'
    test.addEventListener('click', () => {
      window.open(HTTPS_TEST_URL, '_blank', 'noopener,noreferrer')
    })

    section.append(description, path, actions, manual, test)
    return section
  }

  private renderLanSetup(): HTMLElement {
    const section = this.createSection('Connect an iPhone, iPad, or Android device')
    const onboarding = this.status?.lanOnboarding

    if (onboarding?.state === 'ready' && onboarding.setupUrl && onboarding.proxyHost) {
      const endpoint = document.createElement('p')
      endpoint.append(
        document.createTextNode('Wi-Fi proxy: '),
        this.createInlineCode(`${onboarding.proxyHost}:${onboarding.proxyPort}`)
      )

      const setupUrl = document.createElement('code')
      setupUrl.className = 'cert-path certificate-setup-url'
      setupUrl.textContent = onboarding.setupUrl

      const qr = document.createElement('img')
      qr.className = 'certificate-setup-qr'
      qr.alt = 'QR code for the Flow Capture LAN device setup page'
      void QRCode.toDataURL(onboarding.setupUrl, {
        width: 224,
        margin: 1,
        errorCorrectionLevel: 'M'
      })
        .then((url) => {
          if (qr.isConnected) qr.src = url
        })
        .catch(() => {
          qr.remove()
        })

      const copy = this.createButton('Copy Setup URL')
      const copyStatus = document.createElement('span')
      copyStatus.className = 'install-status'
      copyStatus.setAttribute('aria-live', 'polite')
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(onboarding.setupUrl!)
          copyStatus.textContent = 'Copied.'
        } catch {
          copyStatus.textContent = 'Copy failed. Select the URL manually.'
          copyStatus.dataset.state = 'error'
        }
      })

      const fingerprint = document.createElement('p')
      fingerprint.append(
        document.createTextNode('CA SHA-256 fingerprint: '),
        this.createInlineCode(onboarding.certificateFingerprint ?? 'Unavailable')
      )

      const setupGrid = document.createElement('div')
      setupGrid.className = 'certificate-setup-lan-grid'
      const details = document.createElement('div')
      details.append(endpoint, setupUrl, copy, copyStatus, fingerprint)
      setupGrid.append(qr, details)

      const instructions = document.createElement('ol')
      ;[
        'Configure the device Wi-Fi HTTP proxy with the host and port shown above.',
        'Open the setup URL or scan the QR code while connected to the same LAN.',
        'iOS/iPadOS: install the mobileconfig, then enable full trust in Certificate Trust Settings.',
        'Android: install the CRT as a CA certificate; the target app must allow user-installed CAs.',
        'Enable “LAN HTTPS/WSS” in Flow Capture and retry the request.'
      ].forEach((text) => {
        const item = document.createElement('li')
        item.textContent = text
        instructions.appendChild(item)
      })

      section.append(
        setupGrid,
        instructions,
        this.createCallout(
          'warning-box',
          'Limitations:',
          'Certificate pinning, apps that ignore the Wi-Fi proxy, and QUIC/HTTP3 traffic are not intercepted.'
        )
      )
      return section
    }

    const message =
      onboarding?.state === 'error'
        ? 'The LAN setup service could not start. Check the active network adapter and restart capture.'
        : 'Start capture and enable LAN Access to create a temporary device setup URL.'
    section.append(
      this.createCallout('info-box', 'LAN setup inactive:', message),
      this.createCallout(
        'warning-box',
        'Security:',
        'LAN Access exposes an unauthenticated proxy and MITM capability to devices that can reach this computer.'
      )
    )
    return section
  }

  private createSection(titleText: string): HTMLElement {
    const section = document.createElement('section')
    section.className = 'wizard-step certificate-setup-section'
    const title = document.createElement('h3')
    title.textContent = titleText
    section.appendChild(title)
    return section
  }

  private createInlineCode(text: string): HTMLElement {
    const code = document.createElement('code')
    code.textContent = text
    return code
  }

  private createCallout(className: string, label: string, message: string): HTMLElement {
    const callout = document.createElement('div')
    callout.className = className
    const strong = document.createElement('strong')
    strong.textContent = label
    callout.append(strong, document.createTextNode(` ${message}`))
    return callout
  }

  private createButton(label: string, primary = false): HTMLButtonElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = primary ? 'ui-button ui-button--primary' : 'ui-button'
    button.textContent = label
    return button
  }

  private detectPlatform(): Platform {
    const platform = navigator.platform.toLowerCase()
    if (platform.includes('mac')) return 'macos'
    if (platform.includes('win')) return 'windows'
    if (platform.includes('linux')) return 'linux'
    return 'unknown'
  }

  private localTrustInstruction(platform: Platform): string {
    switch (platform) {
      case 'macos':
        return 'If automatic installation is unavailable, import the CA into Keychain Access and set it to Always Trust.'
      case 'windows':
        return 'If automatic installation is unavailable, import the CA into Trusted Root Certification Authorities for the current user.'
      case 'linux':
        return 'Import the CA into the system trust store and, where needed, the browser-specific certificate store.'
      default:
        return 'Import the CA into the operating system or browser trust store and explicitly trust it.'
    }
  }
}
