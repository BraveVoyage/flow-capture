export class DetailFocusManager {
  private returnFocus: HTMLElement | null = null

  constructor(
    private readonly compactDetailQuery: MediaQueryList,
    private readonly listContainer: HTMLElement,
    private readonly detailContainer: HTMLElement
  ) {}

  captureBeforeOpen(): boolean {
    const activeElement = document.activeElement
    const shouldMoveFocus =
      this.compactDetailQuery.matches &&
      activeElement instanceof HTMLElement &&
      this.listContainer.contains(activeElement)

    this.returnFocus = shouldMoveFocus ? activeElement : null
    return shouldMoveFocus
  }

  focusDetail(): void {
    queueMicrotask(() => {
      this.detailContainer.querySelector<HTMLButtonElement>('.detail-back-btn')?.focus()
    })
  }

  restoreAfterClose(): void {
    const returnFocus = this.returnFocus
    this.returnFocus = null
    if (!returnFocus?.isConnected) return

    queueMicrotask(() => returnFocus.focus())
  }
}
