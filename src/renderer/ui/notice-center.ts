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

  constructor() {
    this.container = document.createElement('section')
    this.container.className = 'ui-notice-center'
    this.container.setAttribute('aria-label', 'Notifications')
    document.body.appendChild(this.container)
  }

  show(message: string, kind: NoticeKind = 'info'): void {
    const existing = this.entries.get(message)
    if (existing) {
      existing.count += 1
      existing.text.textContent = existing.count > 1 ? `${message} (×${existing.count})` : message
      this.scheduleAutoDismiss(existing)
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
  }

  destroy(): void {
    for (const entry of this.entries.values()) {
      if (entry.timeout !== null) window.clearTimeout(entry.timeout)
    }
    this.entries.clear()
    this.container.remove()
  }
}
