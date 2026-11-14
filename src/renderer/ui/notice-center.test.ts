// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NoticeCenter } from './notice-center'

function noticeMessages(): string[] {
  return Array.from(document.querySelectorAll('.ui-notice__message')).map(
    (el) => el.textContent ?? ''
  )
}

describe('NoticeCenter', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('deduplicates repeated messages and shows a repeat count', () => {
    const center = new NoticeCenter()
    center.show('Proxy started')
    center.show('Proxy started')
    center.show('Proxy started')

    expect(noticeMessages()).toEqual(['Proxy started (×3)'])
    center.destroy()
  })

  it('raises new and existing notices into the top layer above modal dialogs', () => {
    const center = new NoticeCenter()
    const container = document.querySelector<HTMLElement>('.ui-notice-center')!
    const showPopover = vi.fn()
    const hidePopover = vi.fn()
    container.showPopover = showPopover
    container.hidePopover = hidePopover

    center.show('Proxy started')
    expect(container.popover).toBe('manual')
    expect(showPopover).toHaveBeenCalledTimes(1)

    const dialog = document.createElement('dialog')
    document.body.appendChild(dialog)
    dialog.setAttribute('open', '')
    dialog.dispatchEvent(new Event('toggle'))
    expect(hidePopover).toHaveBeenCalledTimes(1)
    expect(showPopover).toHaveBeenCalledTimes(2)

    center.show('Proxy started')
    expect(hidePopover).toHaveBeenCalledTimes(2)
    expect(showPopover).toHaveBeenCalledTimes(3)
    center.destroy()
    expect(hidePopover).toHaveBeenCalledTimes(3)
  })

  it('resets the repeat count once the notice is dismissed', () => {
    const center = new NoticeCenter()
    center.show('Proxy started')
    center.show('Proxy started')
    document.querySelector<HTMLButtonElement>('.ui-notice__close')!.click()

    center.show('Proxy started')
    expect(noticeMessages()).toEqual(['Proxy started'])
    center.destroy()
  })

  it('extends the auto-dismiss window when an info notice repeats', () => {
    const center = new NoticeCenter()
    center.show('Info')
    vi.advanceTimersByTime(4000)
    center.show('Info')
    vi.advanceTimersByTime(4000)
    expect(noticeMessages()).toEqual(['Info (×2)'])
    vi.advanceTimersByTime(1000)
    expect(noticeMessages()).toEqual([])
    center.destroy()
  })

  it('still auto-dismisses info notices while keeping errors open', () => {
    const center = new NoticeCenter()
    center.show('Info')
    center.show('Failed', 'error')
    vi.advanceTimersByTime(6000)
    expect(noticeMessages()).toEqual(['Failed'])
    center.destroy()
  })

  it('evicts the oldest notices beyond the maximum count', () => {
    const center = new NoticeCenter()
    for (let i = 1; i <= 6; i += 1) center.show(`Error ${i}`, 'error')
    expect(noticeMessages()).toEqual(['Error 2', 'Error 3', 'Error 4', 'Error 5', 'Error 6'])
    center.destroy()
  })

  it('counts a repeated message as a single entry for the maximum count', () => {
    const center = new NoticeCenter()
    for (let i = 1; i <= 4; i += 1) center.show(`Error ${i}`, 'error')
    center.show('Repeated', 'error')
    center.show('Repeated', 'error')
    expect(noticeMessages()).toEqual(['Error 1', 'Error 2', 'Error 3', 'Error 4', 'Repeated (×2)'])
    center.destroy()
  })
})
