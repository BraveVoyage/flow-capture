import { i18n } from '../i18n'
import { createDialogShell, type DialogShell } from '../ui/dialog'

export interface SendRequestDialogOptions {
  onClose: () => void
  onSent: (message: string) => void
}

/**
 * Modal that accepts a pasted curl command, asks the main process to execute
 * it, and reports the outcome. The resulting packet reaches the request list
 * through the regular proxy:new-packet batch event.
 */
export class SendRequestDialog {
  private readonly shell: DialogShell
  private readonly textarea: HTMLTextAreaElement
  private readonly errorLine: HTMLParagraphElement
  private readonly sendButton: HTMLButtonElement
  private sending = false

  constructor(options: SendRequestDialogOptions) {
    this.shell = createDialogShell({
      title: i18n.t('sendRequest.title'),
      className: 'send-request-dialog',
      onClose: options.onClose
    })

    const field = document.createElement('label')
    field.className = 'ui-field'
    const labelText = document.createElement('span')
    labelText.className = 'ui-field__label'
    labelText.textContent = i18n.t('sendRequest.label')
    this.textarea = document.createElement('textarea')
    this.textarea.className = 'ui-input send-request-dialog__input'
    this.textarea.rows = 6
    this.textarea.placeholder = i18n.t('sendRequest.placeholder')
    this.textarea.autofocus = true
    this.textarea.spellcheck = false
    field.append(labelText, this.textarea)

    this.errorLine = document.createElement('p')
    this.errorLine.className = 'send-request-dialog__error'
    this.errorLine.setAttribute('role', 'alert')
    this.errorLine.hidden = true

    this.shell.content.append(field, this.errorLine)

    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.className = 'ui-button'
    cancel.textContent = i18n.t('sendRequest.cancel')
    cancel.addEventListener('click', () => this.shell.close())

    this.sendButton = document.createElement('button')
    this.sendButton.type = 'button'
    this.sendButton.className = 'ui-button ui-button--primary'
    this.sendButton.textContent = i18n.t('sendRequest.send')
    this.sendButton.addEventListener('click', () => void this.submit(options.onSent))

    this.shell.footer.hidden = false
    this.shell.footer.append(cancel, this.sendButton)
  }

  show(returnFocus?: HTMLElement | null): void {
    this.shell.show(returnFocus)
  }

  close(): void {
    this.shell.close()
  }

  private async submit(onSent: (message: string) => void): Promise<void> {
    if (this.sending) return
    const command = this.textarea.value.trim()
    if (!command) {
      this.showError(i18n.t('sendRequest.failed'))
      this.textarea.focus()
      return
    }

    this.sending = true
    this.errorLine.hidden = true
    this.sendButton.disabled = true
    this.sendButton.textContent = i18n.t('sendRequest.sending')
    try {
      const result = await window.api.proxy.sendRequest(command)
      if (result.success) {
        this.shell.close()
        onSent(i18n.t('sendRequest.sent'))
      } else {
        this.showError(result.error)
      }
    } catch (error) {
      console.error('Failed to send request:', error)
      const detail = error instanceof Error ? error.message : String(error)
      this.showError(`${i18n.t('sendRequest.failed')}: ${detail}`)
    } finally {
      this.sending = false
      this.sendButton.disabled = false
      this.sendButton.textContent = i18n.t('sendRequest.send')
    }
  }

  private showError(message: string): void {
    this.errorLine.textContent = message
    this.errorLine.hidden = false
  }
}
