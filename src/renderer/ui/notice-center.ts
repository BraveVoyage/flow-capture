import { createIconButton } from './icons'

export type NoticeKind = 'info' | 'error'

const MAX_NOTICES = 5
const INFO_AUTO_DISMISS_MS = 5000

interface NoticeEntry {
  message: string
  kind: NoticeKind
  count: number
  element: HTMLElement
  text: HTMLElement
  timeout: number | null
}

export class NoticeCenter {
  private readonly container: HTMLElement
  private readonly entries = new Map<string, NoticeEntry>()
  private popoverOpen = false
  private readonly handleDialogToggle = (event: Event): void => {
    const target = event.target
    if (target instanceof HTMLDialogElement && target.open && this.entries.size > 0) {
      this.showInTopLayer()
    }
  }

  constructor() {
    this.container = document.createElement('section')
    this.container.className = 'ui-notice-center'
    this.container.popover = 'manual'
    this.container.setAttribute('aria-label', 'Notifications')
    document.body.appendChild(this.container)
    document.addEventListener('toggle', this.handleDialogToggle, true)
  }

  show(message: string, kind: NoticeKind = 'info'): void {
    const existing = this.entries.get(message)
    if (existing) {
      existing.count += 1
      existing.text.textContent = existing.count > 1 ? `${message} (×${existing.count})` : message
      this.scheduleAutoDismiss(existing)
      this.showInTopLayer()
      return
    }

    const notice = document.createElement('div')
    notice.className = 'ui-notice'
    notice.dataset.kind = kind
    notice.setAttribute('role', kind === 'error' ? 'alert' : 'status')

    const text = document.createElement('p')
    text.className = 'ui-notice__message'
    text.textContent = message
    const entry: NoticeEntry = {
      message,
      kind,
      count: 1,
      element: notice,
      text,
      timeout: null
    }
    const close = createIconButton('close', 'Dismiss notification')
    close.classList.add('ui-notice__close')
    close.addEventListener('click', () => this.dismiss(entry))
    notice.append(text, close)
    this.container.appendChild(notice)

    this.entries.set(message, entry)
    this.scheduleAutoDismiss(entry)

    // Evict the oldest notices once the cap is exceeded so errors cannot stack
    // without bound.
    while (this.entries.size > MAX_NOTICES) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.dismiss(this.entries.get(oldest)!)
    }
    this.showInTopLayer()
  }

  private showInTopLayer(): void {
    if (typeof this.container.showPopover !== 'function') return
    if (this.popoverOpen) this.container.hidePopover()
    this.container.showPopover()
    this.popoverOpen = true
  }

  private hideFromTopLayer(): void {
    if (!this.popoverOpen) return
    this.container.hidePopover()
    this.popoverOpen = false
  }

  private scheduleAutoDismiss(entry: NoticeEntry): void {
    if (entry.kind !== 'info') return
    if (entry.timeout !== null) window.clearTimeout(entry.timeout)
    entry.timeout = window.setTimeout(() => this.dismiss(entry), INFO_AUTO_DISMISS_MS)
  }

  private dismiss(entry: NoticeEntry): void {
    if (entry.timeout !== null) window.clearTimeout(entry.timeout)
    entry.timeout = null
    entry.element.remove()
    this.entries.delete(entry.message)
    if (this.entries.size === 0) this.hideFromTopLayer()
  }

  destroy(): void {
    for (const entry of this.entries.values()) {
      if (entry.timeout !== null) window.clearTimeout(entry.timeout)
    }
    this.entries.clear()
    document.removeEventListener('toggle', this.handleDialogToggle, true)
    this.hideFromTopLayer()
    this.container.remove()
  }
}
