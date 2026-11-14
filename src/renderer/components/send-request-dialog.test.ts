// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SendRequestDialog } from './send-request-dialog'
import { i18n } from '../i18n'

const sendRequest = vi.fn()

beforeEach(async () => {
  document.body.innerHTML = ''
  vi.clearAllMocks()
  await i18n.loadLocale('en')
  ;(window as never as { api: unknown }).api = { proxy: { sendRequest } }
})

function openDialog(onSent = vi.fn()): {
  dialog: SendRequestDialog
  onSent: ReturnType<typeof vi.fn>
} {
  const onClose = vi.fn()
  const dialog = new SendRequestDialog({ onClose, onSent })
  dialog.show()
  return { dialog, onSent }
}

function getElements(): {
  textarea: HTMLTextAreaElement
  cancel: HTMLButtonElement
  send: HTMLButtonElement
  error: HTMLParagraphElement
} {
  const root = document.body.querySelector('dialog.send-request-dialog')!
  const buttons = root.querySelectorAll<HTMLButtonElement>('.ui-dialog__footer .ui-button')
  return {
    textarea: root.querySelector('textarea')!,
    cancel: buttons[0],
    send: buttons[1],
    error: root.querySelector('.send-request-dialog__error')!
  }
}

describe('SendRequestDialog', () => {
  it('renders textarea plus cancel and send buttons', () => {
    openDialog()
    const { textarea, cancel, send } = getElements()
    expect(textarea.placeholder).toContain('curl')
    expect(cancel.textContent).toBe('Cancel')
    expect(send.textContent).toBe('Send')
  })

  it('cancel closes the dialog without sending', () => {
    openDialog()
    const { cancel } = getElements()
    cancel.click()
    expect(document.body.querySelector('dialog.send-request-dialog')).toBeNull()
    expect(sendRequest).not.toHaveBeenCalled()
  })

  it('sends the pasted command and closes on success', async () => {
    sendRequest.mockResolvedValue({ success: true, data: { id: 'p1' } })
    const { onSent } = openDialog()
    const { textarea, send } = getElements()
    textarea.value = 'curl http://example.com'
    send.click()

    await vi.waitFor(() =>
      expect(document.body.querySelector('dialog.send-request-dialog')).toBeNull()
    )
    expect(sendRequest).toHaveBeenCalledWith('curl http://example.com')
    expect(onSent).toHaveBeenCalled()
  })

  it('shows the error and stays open on failure', async () => {
    sendRequest.mockResolvedValue({ success: false, error: 'No URL found in curl command' })
    const { onSent } = openDialog()
    const { textarea, send, error } = getElements()
    textarea.value = 'curl'
    send.click()

    await vi.waitFor(() => expect(error.hidden).toBe(false))
    expect(error.textContent).toBe('No URL found in curl command')
    expect(document.body.querySelector('dialog.send-request-dialog')).not.toBeNull()
    expect(send.disabled).toBe(false)
    expect(onSent).not.toHaveBeenCalled()
  })

  it('shows the thrown error detail when the IPC call itself rejects', async () => {
    sendRequest.mockRejectedValue(new Error('window.api.proxy.sendRequest is not a function'))
    openDialog()
    const { textarea, send, error } = getElements()
    textarea.value = 'curl http://example.com'
    send.click()

    await vi.waitFor(() => expect(error.hidden).toBe(false))
    expect(error.textContent).toContain('Failed to send request')
    expect(error.textContent).toContain('sendRequest is not a function')
    expect(document.body.querySelector('dialog.send-request-dialog')).not.toBeNull()
  })

  it('does not call the API for an empty command', async () => {
    openDialog()
    const { send } = getElements()
    send.click()
    await Promise.resolve()
    expect(sendRequest).not.toHaveBeenCalled()
  })
})
