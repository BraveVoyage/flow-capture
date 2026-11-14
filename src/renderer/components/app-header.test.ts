// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AppHeader } from './app-header'
import { i18n } from '../i18n'

describe('AppHeader', () => {
  beforeEach(async () => {
    document.body.innerHTML = ''
    await i18n.loadLocale('en')
    ;(window as never as { api: { proxy: { getLanIp: ReturnType<typeof vi.fn> } } }).api = {
      proxy: {
        getLanIp: vi.fn().mockResolvedValue({ success: true, data: '192.168.1.10' })
      }
    }
  })

  it('toggles between start and stop callbacks based on running state', () => {
    const header = new AppHeader()
    document.body.appendChild(header.getElement())
    const start = vi.fn()
    const stop = vi.fn()
    header.onStart(start)
    header.onStop(stop)
    const toggle = header.getElement().querySelector<HTMLButtonElement>('#toggle-btn')!

    expect(toggle.classList.contains('capture-toggle-btn')).toBe(true)
    expect(toggle.querySelector('.capture-toggle-icon')?.getAttribute('viewBox')).toBe('0 0 24 24')
    expect(toggle.querySelector('.capture-toggle-label')?.textContent).toBe('Start')
    toggle.click()
    header.setRunning(true)
    expect(toggle.classList.contains('capture-toggle-btn')).toBe(true)
    expect(toggle.querySelector('.capture-toggle-icon')?.getAttribute('viewBox')).toBe('0 0 24 24')
    expect(toggle.querySelector('.capture-toggle-label')?.textContent).toBe('Stop')
    toggle.click()

    expect(start).toHaveBeenCalledTimes(1)
    expect(stop).toHaveBeenCalledTimes(1)
    expect(header.getElement().querySelector<HTMLInputElement>('#port-input')!.disabled).toBe(true)
    expect(header.getElement().querySelector('#status-label')?.textContent).toBe('Running')
  })

  it('uses meaningful group semantics and renders translated global actions', () => {
    const header = new AppHeader()
    const toolbar = header.getElement().querySelector<HTMLElement>('.toolbar')!
    const groups = Array.from(header.getElement().querySelectorAll<HTMLElement>('.toolbar-group'))
    const clear = header.getElement().querySelector<HTMLButtonElement>('.clear-all-btn')!

    expect(toolbar.getAttribute('role')).toBe('group')
    expect(groups.every((group) => group.getAttribute('role') === 'group')).toBe(true)
    expect(clear.textContent).toBe('Clear All Requests')
    expect(clear.textContent).not.toMatch(/^[a-z]+\.[a-z]+$/i)
    expect(
      header.getElement().querySelector('#lan-ip-value')?.getAttribute('aria-labelledby')
    ).toBe('lan-ip-label')
  })

  it('presents the proxy endpoint in LAN IP then port order', () => {
    const header = new AppHeader()
    const endpointGroup = header
      .getElement()
      .querySelector<HTMLElement>('.toolbar-group[aria-label="Proxy endpoint"]')!

    const fields = Array.from(
      endpointGroup.querySelectorAll<HTMLElement>(':scope > .proxy-endpoint-field')
    )
    const lanIpLabel = endpointGroup.querySelector('#lan-ip-label')!
    const lanIpValue = endpointGroup.querySelector('#lan-ip-value')!
    const portLabel = endpointGroup.querySelector('label[for="port-input"]')!
    const portInput = endpointGroup.querySelector('#port-input')!

    expect(fields).toHaveLength(2)
    expect(Array.from(endpointGroup.children)).toEqual(fields)
    expect(Array.from(fields[0].children)).toEqual([lanIpLabel, lanIpValue])
    expect(Array.from(fields[1].children)).toEqual([portLabel, portInput])
  })

  it('renders separate local and LAN HTTPS/WSS controls', () => {
    const header = new AppHeader()
    const localLabel = header
      .getElement()
      .querySelector<HTMLLabelElement>('label[for="local-https-intercept-checkbox"]')!
    const lanLabel = header
      .getElement()
      .querySelector<HTMLLabelElement>('label[for="lan-https-intercept-checkbox"]')!

    expect(localLabel.textContent).toBe('Local HTTPS/WSS')
    expect(localLabel.title).toContain('this computer')
    expect(lanLabel.textContent).toBe('LAN HTTPS/WSS')
    expect(lanLabel.title).toContain('LAN devices')
  })

  it('falls back to the default port when the input is empty or invalid', () => {
    const header = new AppHeader()
    const input = header.getElement().querySelector<HTMLInputElement>('#port-input')!

    input.value = ''
    expect(header.getPort()).toBe(8888)
    input.value = '9443'
    expect(header.getPort()).toBe(9443)
  })

  it('loads LAN IP and renders N/A on failure', async () => {
    const header = new AppHeader()
    document.body.appendChild(header.getElement())

    await header.loadLanIp()
    expect(header.getElement().querySelector('#lan-ip-value')?.textContent).toBe('192.168.1.10')

    const win = window as never as { api: { proxy: { getLanIp: ReturnType<typeof vi.fn> } } }
    win.api.proxy.getLanIp.mockRejectedValueOnce(new Error('offline'))
    await header.loadLanIp()
    expect(header.getElement().querySelector('#lan-ip-value')?.textContent).toBe('N/A')
  })

  it('emits local, scoped HTTPS, LAN, certificate, clear-all, and settings callbacks', async () => {
    const header = new AppHeader()
    document.body.appendChild(header.getElement())
    const local = vi.fn()
    const localHttps = vi.fn()
    const lanHttps = vi.fn()
    const lan = vi.fn()
    const certificate = vi.fn()
    const clear = vi.fn()
    const settings = vi.fn()
    const sendRequest = vi.fn()
    header.onLocalCaptureChange(local)
    header.onLocalHttpsInterceptChange(localHttps)
    header.onLanHttpsInterceptChange(lanHttps)
    header.onLanAccessChange(lan)
    header.onOpenCertificateSetup(certificate)
    header.onClearAll(clear)
    header.onOpenSettings(settings)
    header.onSendRequest(sendRequest)

    const localCheckbox = header
      .getElement()
      .querySelector<HTMLInputElement>('#local-capture-checkbox')!
    localCheckbox.checked = true
    localCheckbox.dispatchEvent(new Event('change', { bubbles: true }))

    const localHttpsCheckbox = header
      .getElement()
      .querySelector<HTMLInputElement>('#local-https-intercept-checkbox')!
    localHttpsCheckbox.checked = true
    localHttpsCheckbox.dispatchEvent(new Event('change', { bubbles: true }))

    const lanHttpsCheckbox = header
      .getElement()
      .querySelector<HTMLInputElement>('#lan-https-intercept-checkbox')!
    lanHttpsCheckbox.checked = true
    lanHttpsCheckbox.dispatchEvent(new Event('change', { bubbles: true }))

    const lanCheckbox = header.getElement().querySelector<HTMLInputElement>('#lan-access-checkbox')!
    lanCheckbox.checked = true
    lanCheckbox.dispatchEvent(new Event('change', { bubbles: true }))

    header.getElement().querySelector<HTMLButtonElement>('.certificate-setup-btn')!.click()
    header.getElement().querySelector<HTMLButtonElement>('.clear-all-btn')!.click()
    document.body.querySelector<HTMLButtonElement>('.ui-dialog__footer .ui-button--danger')!.click()
    header.getElement().querySelector<HTMLButtonElement>('.settings-btn')!.click()
    header.getElement().querySelector<HTMLButtonElement>('.send-request-btn')!.click()

    await vi.waitFor(() => expect(clear).toHaveBeenCalled())
    expect(local).toHaveBeenCalledWith(true)
    expect(localHttps).toHaveBeenCalledWith(true)
    expect(lanHttps).toHaveBeenCalledWith(true)
    expect(lan).toHaveBeenCalledWith(true)
    expect(certificate).toHaveBeenCalled()
    expect(settings).toHaveBeenCalled()
    expect(sendRequest).toHaveBeenCalled()
  })
  it('exposes native-menu triggers through the existing toolbar behavior', async () => {
    const header = new AppHeader()
    document.body.appendChild(header.getElement())
    const start = vi.fn()
    const clear = vi.fn()
    header.onStart(start)
    header.onClearAll(clear)

    header.toggleCapture()
    header.requestClearAll()
    document.body.querySelector<HTMLButtonElement>('.ui-dialog__footer .ui-button--danger')!.click()

    await vi.waitFor(() => expect(clear).toHaveBeenCalledTimes(1))
    expect(start).toHaveBeenCalledTimes(1)
  })
})
