// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CertWizard } from './cert-wizard'

vi.mock('qrcode', () => ({
  default: { toDataURL: vi.fn().mockResolvedValue('data:image/png;base64,qr') }
}))

const readyStatus = {
  isRunning: true,
  port: 8888,
  capturedCount: 0,
  localHttpsIntercept: false,
  lanHttpsIntercept: true,
  allowLanAccess: true,
  captureLocalTraffic: true,
  localCaptureActive: true,
  lanOnboarding: {
    state: 'ready' as const,
    proxyHost: '192.168.1.10',
    proxyPort: 8888,
    setupUrl: 'http://192.168.1.10:43000/token/',
    certificateFingerprint: 'AA:BB:CC'
  }
}

describe('CertWizard', () => {
  beforeEach(() => {
    document.body.replaceChildren()
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) }
    })
    window.api = {
      proxy: {
        prepareCert: vi.fn().mockResolvedValue({ success: true, data: '/tmp/ca.pem' }),
        getStatus: vi.fn().mockResolvedValue({ success: true, data: readyStatus }),
        installCert: vi.fn().mockResolvedValue({
          success: true,
          data: { message: 'Certificate installed.' }
        }),
        revealCert: vi.fn().mockResolvedValue({ success: true, data: null })
      }
    } as never
    vi.stubGlobal('open', vi.fn())
  })

  it('prepares the CA, installs it locally, tests HTTPS, and closes', async () => {
    const onClose = vi.fn()
    const wizard = new CertWizard(onClose)
    const dialog = wizard.getElement()

    await vi.waitFor(() => {
      expect(dialog.querySelector('.cert-path')?.textContent).toBe('/tmp/ca.pem')
    })

    dialog.querySelector<HTMLButtonElement>('#cert-auto-install')!.click()
    await vi.waitFor(() => {
      expect(dialog.querySelector('#cert-install-status')?.textContent).toBe(
        'Certificate installed.'
      )
    })

    dialog.querySelector<HTMLButtonElement>('#test-https')!.click()
    expect(window.open).toHaveBeenCalledWith(
      'https://www.google.com',
      '_blank',
      'noopener,noreferrer'
    )

    dialog.querySelector<HTMLButtonElement>('.ui-dialog__footer .ui-button--primary')!.click()
    expect(dialog.isConnected).toBe(false)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('shows the LAN endpoint, QR setup page, fingerprint, and copies the URL', async () => {
    const wizard = new CertWizard(() => {})
    const dialog = wizard.getElement()

    await vi.waitFor(() => {
      expect(dialog.querySelector('.cert-path')?.textContent).toBe('/tmp/ca.pem')
    })
    const tabs = dialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')
    tabs[1].click()

    await vi.waitFor(() => {
      expect(dialog.textContent).toContain('192.168.1.10:8888')
      expect(dialog.textContent).toContain('AA:BB:CC')
      expect(dialog.querySelector<HTMLImageElement>('.certificate-setup-qr')?.src).toBe(
        'data:image/png;base64,qr'
      )
    })

    dialog.querySelector<HTMLButtonElement>('.certificate-setup-lan-grid .ui-button')!.click()
    await vi.waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('http://192.168.1.10:43000/token/')
    })
  })

  it('wires tabs with matching ARIA references, roving tabindex, and keyboard navigation', async () => {
    const wizard = new CertWizard(() => {})
    const dialog = wizard.getElement()

    await vi.waitFor(() => {
      expect(dialog.querySelector('.cert-path')?.textContent).toBe('/tmp/ca.pem')
    })

    const getTabs = (): HTMLButtonElement[] =>
      Array.from(dialog.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    const getPanel = (): HTMLElement => dialog.querySelector<HTMLElement>('[role="tabpanel"]')!

    const [local, lan] = getTabs()
    expect(local.getAttribute('aria-controls')).toBe(getPanel().id)
    expect(lan.getAttribute('aria-controls')).toBe(getPanel().id)
    expect(getPanel().getAttribute('aria-labelledby')).toBe(local.id)
    expect(getTabs().map((tab) => tab.tabIndex)).toEqual([0, -1])

    local.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    await vi.waitFor(() => {
      expect(getTabs()[1].getAttribute('aria-selected')).toBe('true')
    })
    expect(getTabs().map((tab) => tab.tabIndex)).toEqual([-1, 0])
    expect(getPanel().getAttribute('aria-labelledby')).toBe(getTabs()[1].id)
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(getTabs()[1])
    })

    getTabs()[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    await vi.waitFor(() => {
      expect(getTabs()[0].getAttribute('aria-selected')).toBe('true')
    })

    getTabs()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    await vi.waitFor(() => {
      expect(getTabs()[1].getAttribute('aria-selected')).toBe('true')
    })

    getTabs()[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    await vi.waitFor(() => {
      expect(getTabs()[0].getAttribute('aria-selected')).toBe('true')
    })

    getTabs()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
    await vi.waitFor(() => {
      expect(getTabs()[1].getAttribute('aria-selected')).toBe('true')
    })
  })
})
