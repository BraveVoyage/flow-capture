// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FilterBar } from './filter-bar'
import { i18n } from '../i18n'

describe('FilterBar', () => {
  beforeEach(async () => {
    document.body.innerHTML = ''
    vi.useFakeTimers()
    await i18n.loadLocale('en')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('provides explicit labels for filter controls and resource types', () => {
    const filterBar = new FilterBar(vi.fn())
    document.body.appendChild(filterBar.getElement())

    const url = filterBar.getElement().querySelector<HTMLInputElement>('#filter-url')!
    const method = filterBar.getElement().querySelector<HTMLSelectElement>('#filter-method')!
    const resourceTypes = filterBar.getElement().querySelector<HTMLElement>('.filter-bar__types')!

    expect(filterBar.getElement().querySelector('label[for="filter-url"]')?.textContent).toBe('URL')
    expect(filterBar.getElement().querySelector('label[for="filter-method"]')?.textContent).toBe(
      'Method'
    )
    expect(url.getAttribute('aria-label')).toBeNull()
    expect(method.title).toBe('')
    expect(resourceTypes.getAttribute('role')).toBe('group')
    expect(resourceTypes.getAttribute('aria-label')).toBe('Resource type')
    expect(
      Array.from(resourceTypes.querySelectorAll<HTMLButtonElement>('.type-chip')).map(
        (chip) => chip.textContent
      )
    ).toEqual([
      'All',
      'Fetch/XHR',
      'Doc',
      'CSS',
      'JS',
      'Font',
      'Img',
      'Media',
      'Manifest',
      'Socket',
      'Wasm',
      'Other'
    ])
  })

  it('debounces URL filter input and reads the method field', () => {
    const onFilter = vi.fn()
    const filterBar = new FilterBar(onFilter)
    document.body.appendChild(filterBar.getElement())

    const url = filterBar.getElement().querySelector<HTMLInputElement>('#filter-url')!
    const method = filterBar.getElement().querySelector<HTMLSelectElement>('#filter-method')!

    expect(filterBar.getElement().querySelector('#filter-status-min')).toBeNull()
    expect(filterBar.getElement().querySelector('#filter-status-max')).toBeNull()

    url.value = 'api -localhost'
    url.dispatchEvent(new Event('input', { bubbles: true }))
    vi.advanceTimersByTime(299)
    expect(onFilter).not.toHaveBeenCalled()

    method.value = 'POST'
    vi.advanceTimersByTime(1)

    expect(onFilter).toHaveBeenCalledWith({
      urlPattern: 'api -localhost',
      method: 'POST'
    })
  })

  it('emits view, group, and resource-type changes', () => {
    const onViewModeChange = vi.fn()
    const onGroupByChange = vi.fn()
    const onTypeChange = vi.fn()
    const filterBar = new FilterBar(vi.fn(), {
      onViewModeChange,
      onGroupByChange,
      onTypeChange
    })
    document.body.appendChild(filterBar.getElement())

    filterBar
      .getElement()
      .querySelector<HTMLButtonElement>('.view-toggle-btn[data-view="group"]')!
      .click()
    const groupSelect = filterBar.getElement().querySelector<HTMLSelectElement>('#filter-group-by')!
    groupSelect.value = 'device-app-domain'
    groupSelect.dispatchEvent(new Event('change', { bubbles: true }))
    filterBar
      .getElement()
      .querySelector<HTMLButtonElement>('.type-chip[data-type="socket"]')!
      .click()

    expect(onViewModeChange).toHaveBeenCalledWith('group')
    expect(onGroupByChange).toHaveBeenCalledWith('device-app-domain')
    expect(onTypeChange).toHaveBeenCalledWith('socket')
    expect(groupSelect.parentElement?.hidden).toBe(false)
  })

  it('shows image and media preview actions only for their matching filters', () => {
    const onPreviewImages = vi.fn()
    const onPreviewMedia = vi.fn()
    const filterBar = new FilterBar(vi.fn(), { onPreviewImages, onPreviewMedia })
    document.body.appendChild(filterBar.getElement())

    const imageButton = filterBar
      .getElement()
      .querySelector<HTMLButtonElement>('.preview-images-btn')!
    const mediaButton = filterBar
      .getElement()
      .querySelector<HTMLButtonElement>('.preview-media-btn')!
    expect(imageButton.classList.contains('preview-resource-btn')).toBe(true)
    expect(mediaButton.classList.contains('preview-resource-btn')).toBe(true)
    expect(imageButton.hidden).toBe(true)
    expect(mediaButton.hidden).toBe(true)

    filterBar.getElement().querySelector<HTMLButtonElement>('.type-chip[data-type="img"]')!.click()
    expect(imageButton.hidden).toBe(false)
    expect(mediaButton.hidden).toBe(true)
    imageButton.click()
    expect(onPreviewImages).toHaveBeenCalledTimes(1)

    filterBar
      .getElement()
      .querySelector<HTMLButtonElement>('.type-chip[data-type="media"]')!
      .click()
    expect(imageButton.hidden).toBe(true)
    expect(mediaButton.hidden).toBe(false)
    mediaButton.click()
    expect(onPreviewMedia).toHaveBeenCalledTimes(1)

    filterBar.getElement().querySelector<HTMLButtonElement>('.type-chip[data-type="xhr"]')!.click()
    expect(imageButton.hidden).toBe(true)
    expect(mediaButton.hidden).toBe(true)

    filterBar.resetFilters()
    expect(imageButton.hidden).toBe(true)
    expect(mediaButton.hidden).toBe(true)
  })

  it('clears server and client-side filters', () => {
    const onFilter = vi.fn()
    const onTypeChange = vi.fn()
    const filterBar = new FilterBar(onFilter, { onTypeChange })
    document.body.appendChild(filterBar.getElement())

    filterBar.setUrlFilter('example.com')
    filterBar.getElement().querySelector<HTMLButtonElement>('.type-chip[data-type="xhr"]')!.click()
    filterBar.getElement().querySelector<HTMLButtonElement>('.clear-filters-btn')!.click()

    expect(filterBar.getCurrentFilter()).toEqual({})
    expect(onTypeChange).toHaveBeenLastCalledWith(null)
    expect(onFilter).toHaveBeenLastCalledWith({})
    expect(
      filterBar
        .getElement()
        .querySelector<HTMLButtonElement>('.type-chip[data-type=""]')!
        .getAttribute('aria-pressed')
    ).toBe('true')
  })
  it('focuses the URL filter and cancels pending input when resetting', () => {
    const onFilter = vi.fn()
    const onTypeChange = vi.fn()
    const filterBar = new FilterBar(onFilter, { onTypeChange })
    document.body.appendChild(filterBar.getElement())
    const url = filterBar.getElement().querySelector<HTMLInputElement>('#filter-url')!
    const method = filterBar.getElement().querySelector<HTMLSelectElement>('#filter-method')!

    url.value = 'pending.example'
    url.dispatchEvent(new Event('input', { bubbles: true }))
    method.value = 'POST'
    filterBar.getElement().querySelector<HTMLButtonElement>('.type-chip[data-type="xhr"]')!.click()

    filterBar.focusUrlFilter()
    expect(document.activeElement).toBe(url)
    expect(url.selectionStart).toBe(0)
    expect(url.selectionEnd).toBe(url.value.length)

    filterBar.resetFilters()
    vi.runAllTimers()

    expect(filterBar.getCurrentFilter()).toEqual({})
    expect(onFilter).toHaveBeenLastCalledWith({})
    expect(onFilter).not.toHaveBeenCalledWith({ urlPattern: 'pending.example', method: 'POST' })
    expect(onTypeChange).toHaveBeenLastCalledWith(null)
  })
})
