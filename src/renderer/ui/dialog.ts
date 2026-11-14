import { createIconButton } from './icons'

export interface DialogShellOptions {
  title: string
  labelledBy?: string
  className?: string
  closeOnBackdrop?: boolean
  onClose: () => void
}

export interface DialogShell {
  dialog: HTMLDialogElement
  header: HTMLElement
  title: HTMLHeadingElement
  content: HTMLElement
  footer: HTMLElement
  close: () => void
  show: (returnFocus?: HTMLElement | null) => void
}

let dialogId = 0

export function createDialogShell(options: DialogShellOptions): DialogShell {
  const dialog = document.createElement('dialog')
  dialog.className = `ui-dialog ${options.className ?? ''}`.trim()

  const surface = document.createElement('div')
  surface.className = 'ui-dialog__surface'

  const header = document.createElement('header')
  header.className = 'ui-dialog__header'
  const title = document.createElement('h2')
  title.className = 'ui-dialog__title'
  title.id = options.labelledBy ?? `dialog-title-${++dialogId}`
  title.textContent = options.title
  dialog.setAttribute('aria-labelledby', title.id)

  const closeButton = createIconButton('close', 'Close')
  closeButton.classList.add('ui-dialog__close')
  header.append(title, closeButton)

  const content = document.createElement('div')
  content.className = 'ui-dialog__content'
  const footer = document.createElement('footer')
  footer.className = 'ui-dialog__footer'
  footer.hidden = true
  surface.append(header, content, footer)
  dialog.appendChild(surface)

  let returnFocus: HTMLElement | null = null
  let closed = false
  const close = (): void => {
    if (closed) return
    closed = true
    if (dialog.open && typeof dialog.close === 'function') dialog.close()
    else dialog.removeAttribute('open')
    dialog.remove()
    options.onClose()
    returnFocus?.focus()
  }

  closeButton.addEventListener('click', close)
  dialog.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') event.stopPropagation()
  })
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault()
    close()
  })
  dialog.addEventListener('click', (event) => {
    if (options.closeOnBackdrop !== false && event.target === dialog) close()
  })

  return {
    dialog,
    header,
    title,
    content,
    footer,
    close,
    show(focusTarget = document.activeElement as HTMLElement | null): void {
      returnFocus = focusTarget
      document.body.appendChild(dialog)
      if (typeof dialog.showModal === 'function') dialog.showModal()
      else dialog.setAttribute('open', '')
      queueMicrotask(() => {
        const target = dialog.querySelector<HTMLElement>(
          '[autofocus], button, input, select, textarea'
        )
        target?.focus()
      })
    }
  }
}

export async function confirmDialog(message: string, title = 'Confirm'): Promise<boolean> {
  return await new Promise((resolve) => {
    let settled = false
    const finish = (value: boolean): void => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const shell = createDialogShell({
      title,
      className: 'ui-dialog--small',
      onClose: () => finish(false)
    })
    const text = document.createElement('p')
    text.className = 'ui-dialog__message'
    text.textContent = message
    shell.content.appendChild(text)

    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.className = 'ui-button'
    cancel.textContent = 'Cancel'
    const confirm = document.createElement('button')
    confirm.type = 'button'
    confirm.className = 'ui-button ui-button--danger'
    confirm.textContent = 'Confirm'
    confirm.autofocus = true
    shell.footer.hidden = false
    shell.footer.append(cancel, confirm)
    cancel.addEventListener('click', shell.close)
    confirm.addEventListener('click', () => {
      finish(true)
      shell.close()
    })
    shell.show()
  })
}

export async function promptDialog(
  title: string,
  initialValue: string,
  returnFocus?: HTMLElement | null
): Promise<string | null> {
  return await new Promise((resolve) => {
    let value: string | null = null
    const shell = createDialogShell({
      title,
      className: 'ui-dialog--small',
      onClose: () => resolve(value)
    })
    const label = document.createElement('label')
    label.className = 'ui-field'
    const labelText = document.createElement('span')
    labelText.className = 'ui-field__label'
    labelText.textContent = title
    const input = document.createElement('input')
    input.className = 'ui-input'
    input.value = initialValue
    input.autofocus = true
    label.append(labelText, input)
    shell.content.appendChild(label)

    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.className = 'ui-button'
    cancel.textContent = 'Cancel'
    const save = document.createElement('button')
    save.type = 'button'
    save.className = 'ui-button ui-button--primary'
    save.textContent = 'Save'
    shell.footer.hidden = false
    shell.footer.append(cancel, save)
    cancel.addEventListener('click', shell.close)
    const submit = (): void => {
      value = input.value
      shell.close()
    }
    save.addEventListener('click', submit)
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') submit()
    })
    shell.show(returnFocus)
  })
}
