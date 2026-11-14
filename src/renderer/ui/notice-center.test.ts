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
