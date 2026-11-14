// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest'
import { DetailFocusManager } from './detail-focus'

function mediaQuery(matches: boolean): MediaQueryList {
  return { matches } as MediaQueryList
}

async function flushFocus(): Promise<void> {
  await Promise.resolve()
}

describe('DetailFocusManager', () => {
  beforeEach(() => {
    document.body.replaceChildren()
  })

  it('moves focus into compact details and restores the originating list row', async () => {
    const listContainer = document.createElement('div')
    const row = document.createElement('div')
    row.tabIndex = 0
    listContainer.appendChild(row)

    const detailContainer = document.createElement('div')
    const backButton = document.createElement('button')
    backButton.className = 'detail-back-btn'
    detailContainer.appendChild(backButton)
    document.body.append(listContainer, detailContainer)

    row.focus()
    const focus = new DetailFocusManager(mediaQuery(true), listContainer, detailContainer)

    expect(focus.captureBeforeOpen()).toBe(true)
    focus.focusDetail()
    await flushFocus()
    expect(document.activeElement).toBe(backButton)

    focus.restoreAfterClose()
    await flushFocus()
    expect(document.activeElement).toBe(row)
  })

  it('does not move focus for the side-by-side detail layout', async () => {
    const listContainer = document.createElement('div')
    const row = document.createElement('div')
    row.tabIndex = 0
    listContainer.appendChild(row)

    const detailContainer = document.createElement('div')
    const backButton = document.createElement('button')
    backButton.className = 'detail-back-btn'
    detailContainer.appendChild(backButton)
    document.body.append(listContainer, detailContainer)

    row.focus()
    const focus = new DetailFocusManager(mediaQuery(false), listContainer, detailContainer)

    expect(focus.captureBeforeOpen()).toBe(false)
    expect(document.activeElement).toBe(row)

    focus.restoreAfterClose()
    await flushFocus()
    expect(document.activeElement).toBe(row)
  })
})
