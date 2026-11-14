import { PacketFilter } from '../../main/types/proxy'
import { i18n } from '../i18n'
import type { GroupByMode, ViewMode } from './packet-list'
import { RESOURCE_TYPE_FILTERS, type ResourceType } from '../src/resource-type'

/**
 * Filter Bar — Chrome DevTools "Network" inspired toolbar.
 *  - View toggle: Flat (sortable table) vs Group (device/app/domain tree)
 *  - Group-by dimension select (group view only)
 *  - URL text filter (space-separated include / `-` exclude; server-side)
 *  - Resource-type chips (client-side, like Chrome's All / Fetch·XHR / JS / …)
 *  - HTTP method dropdown (server-side)
 */
export class FilterBar {
  private container: HTMLElement
  private onFilterChange: (filter: PacketFilter) => void
  private onGroupByChange?: (mode: GroupByMode) => void
  private onViewModeChange?: (mode: ViewMode) => void
  private onTypeChange?: (type: ResourceType | null) => void
  private onPreviewImages?: () => void
  private onPreviewMedia?: () => void
  private debounceTimer: number | null = null

  private viewMode: ViewMode = 'flat'
  private activeType: ResourceType | null = null

  // Cached references (assigned in render).
  private urlInput!: HTMLInputElement
  private methodSelect!: HTMLSelectElement
  private groupByGroup: HTMLElement | null = null
  private chipsEl: HTMLElement | null = null
  private previewImagesButton: HTMLButtonElement | null = null
  private previewMediaButton: HTMLButtonElement | null = null

  constructor(
    onFilterChange: (filter: PacketFilter) => void,
    options?: {
      onGroupByChange?: (mode: GroupByMode) => void
      onViewModeChange?: (mode: ViewMode) => void
      onTypeChange?: (type: ResourceType | null) => void
      onPreviewImages?: () => void
      onPreviewMedia?: () => void
    }
  ) {
    this.onFilterChange = onFilterChange
    this.onGroupByChange = options?.onGroupByChange
    this.onViewModeChange = options?.onViewModeChange
    this.onTypeChange = options?.onTypeChange
    this.onPreviewImages = options?.onPreviewImages
    this.onPreviewMedia = options?.onPreviewMedia
    this.container = document.createElement('section')
    this.container.className = 'filter-bar'
    this.container.setAttribute('aria-label', 'Request filters')
    this.render()
  }

  getElement(): HTMLElement {
    return this.container
  }

  private render(): void {
    this.container.replaceChildren()

    const primary = document.createElement('div')
    primary.className = 'filter-bar__primary'
    const types = document.createElement('div')
    types.className = 'filter-bar__types'
    types.setAttribute('role', 'group')
    types.setAttribute('aria-label', 'Resource type')

    primary.appendChild(this.buildViewToggle())
    this.groupByGroup = this.buildGroupBy()
    if (this.groupByGroup) primary.appendChild(this.groupByGroup)
    primary.appendChild(this.buildUrlFilter())
    primary.appendChild(this.buildMethodFilter())
    types.appendChild(this.buildTypeChips())
    if (this.onPreviewImages) {
      const previewButton = document.createElement('button')
      previewButton.type = 'button'
      previewButton.className = 'ui-button preview-resource-btn preview-images-btn'
      previewButton.textContent = i18n.t('filter.previewImages')
      previewButton.hidden = this.activeType !== 'img'
      previewButton.addEventListener('click', () => this.onPreviewImages?.())
      this.previewImagesButton = previewButton
      types.appendChild(previewButton)
    }
    if (this.onPreviewMedia) {
      const previewButton = document.createElement('button')
      previewButton.type = 'button'
      previewButton.className = 'ui-button preview-resource-btn preview-media-btn'
      previewButton.textContent = i18n.t('filter.previewMedia')
      previewButton.hidden = this.activeType !== 'media'
      previewButton.addEventListener('click', () => this.onPreviewMedia?.())
      this.previewMediaButton = previewButton
      types.appendChild(previewButton)
    }

    const clearBtn = document.createElement('button')
    clearBtn.type = 'button'
    clearBtn.className = 'ui-button clear-filters-btn'
    clearBtn.textContent = i18n.t('filter.clearFilters')
    clearBtn.addEventListener('click', () => this.resetFilters())
    primary.appendChild(clearBtn)
    this.container.append(primary, types)

    this.updateGroupByVisibility()
  }

  // --- view toggle -----------------------------------------------------------

  private buildViewToggle(): HTMLElement {
    const group = document.createElement('div')
    group.className = 'view-toggle'
    group.setAttribute('role', 'group')
    group.setAttribute('aria-label', 'Request view')

    const modes: Array<{ value: ViewMode; key: string }> = [
      { value: 'flat', key: 'view.flat' },
      { value: 'group', key: 'view.group' }
    ]
    modes.forEach(({ value, key }) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'view-toggle-btn'
      btn.textContent = i18n.t(key)
      btn.dataset.view = value
      btn.setAttribute('aria-pressed', String(this.viewMode === value))
      btn.addEventListener('click', () => {
        if (this.viewMode === value) return
        this.viewMode = value
        group.querySelectorAll('.view-toggle-btn').forEach((b) => {
          b.setAttribute('aria-pressed', String((b as HTMLElement).dataset.view === value))
        })
        this.updateGroupByVisibility()
        this.onViewModeChange?.(value)
      })
      group.appendChild(btn)
    })
    return group
  }

  private buildGroupBy(): HTMLElement | null {
    if (!this.onGroupByChange) return null
    const group = document.createElement('div')
    group.className = 'filter-group'

    const label = document.createElement('label')
    label.textContent = i18n.t('groupBy.label')
    label.htmlFor = 'filter-group-by'

    const select = document.createElement('select')
    select.id = 'filter-group-by'
    select.className = 'filter-select'

    const modes: Array<{ value: GroupByMode; key: string }> = [
      { value: 'domain', key: 'groupBy.domain' },
      { value: 'device', key: 'groupBy.device' },
      { value: 'device-app-domain', key: 'groupBy.deviceAppDomain' }
    ]
    modes.forEach((mode) => {
      const option = document.createElement('option')
      option.value = mode.value
      option.textContent = i18n.t(mode.key)
      select.appendChild(option)
    })
    select.addEventListener('change', () => {
      this.onGroupByChange?.(select.value as GroupByMode)
    })

    group.append(label, select)
    return group
  }

  private updateGroupByVisibility(): void {
    if (this.groupByGroup) {
      this.groupByGroup.hidden = this.viewMode !== 'group'
    }
  }

  // --- url filter ------------------------------------------------------------

  private buildUrlFilter(): HTMLElement {
    const group = document.createElement('div')
    group.className = 'filter-group filter-group-url'

    const label = document.createElement('label')
    label.className = 'ui-visually-hidden'
    label.htmlFor = 'filter-url'
    label.textContent = i18n.t('filter.url')

    const input = document.createElement('input')
    input.type = 'text'
    input.id = 'filter-url'
    input.placeholder = i18n.t('filter.urlPlaceholder')
    input.className = 'filter-input'
    input.addEventListener('input', () => this.handleUrlChange())
    this.urlInput = input

    group.append(label, input)
    return group
  }

  // --- type chips ------------------------------------------------------------

  private buildTypeChips(): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'type-chips'
    this.chipsEl = wrap

    RESOURCE_TYPE_FILTERS.forEach((filter) => {
      const chip = document.createElement('button')
      const isActive = filter.type === this.activeType
      chip.type = 'button'
      chip.className = 'type-chip'
      chip.textContent = i18n.t(filter.i18nKey)
      chip.dataset.type = filter.type ?? ''
      chip.setAttribute('aria-pressed', String(isActive))
      chip.addEventListener('click', () => {
        this.setActiveType(filter.type)
        this.onTypeChange?.(filter.type)
      })
      wrap.appendChild(chip)
    })
    return wrap
  }

  /** Single source of truth for which type chip is highlighted. */
  private setActiveType(type: ResourceType | null): void {
    this.activeType = type
    const key = type ?? ''
    this.chipsEl?.querySelectorAll('.type-chip').forEach((c) => {
      c.setAttribute('aria-pressed', String((c as HTMLElement).dataset.type === key))
    })
    if (this.previewImagesButton) this.previewImagesButton.hidden = type !== 'img'
    if (this.previewMediaButton) this.previewMediaButton.hidden = type !== 'media'
  }

  // --- method / status -------------------------------------------------------

  private buildMethodFilter(): HTMLElement {
    const group = document.createElement('div')
    group.className = 'filter-group'

    const label = document.createElement('label')
    label.className = 'ui-visually-hidden'
    label.htmlFor = 'filter-method'
    label.textContent = i18n.t('filter.method')

    const select = document.createElement('select')
    select.id = 'filter-method'
    select.className = 'filter-select'

    // HTTP methods only. WebSocket connections are filtered via the dedicated
    // "Socket" resource-type chip (client-side); WebSocket is not an HTTP method and the
    // server-side method validator rejects it, so it must not appear here.
    const methods = ['ALL', 'GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']
    methods.forEach((method) => {
      const option = document.createElement('option')
      option.value = method === 'ALL' ? '' : method
      option.textContent = method === 'ALL' ? i18n.t('filter.allMethods') : method
      select.appendChild(option)
    })
    select.addEventListener('change', () => this.applyFilters())
    this.methodSelect = select

    group.append(label, select)
    return group
  }

  // --- behavior --------------------------------------------------------------

  private handleUrlChange(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    this.debounceTimer = window.setTimeout(() => this.applyFilters(), 300)
  }

  private applyFilters(): void {
    this.onFilterChange(this.readFilter())
  }

  /** Focus and select the URL filter for native-menu keyboard access. */
  focusUrlFilter(): void {
    this.urlInput.focus()
    this.urlInput.select()
  }

  /** Reset all server-side and client-side request filters. */
  resetFilters(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    this.urlInput.value = ''
    this.methodSelect.value = ''
    this.setActiveType(null)
    this.onTypeChange?.(null)
    this.onFilterChange({})
  }

  getCurrentFilter(): PacketFilter {
    return this.readFilter()
  }

  /**
   * Set the URL filter text and apply it immediately (no debounce). Used by the
   * packet list's "Focus on this domain" action.
   */
  setUrlFilter(value: string): void {
    this.urlInput.value = value
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    this.applyFilters()
  }

  private readFilter(): PacketFilter {
    const filter: PacketFilter = {}

    const url = this.urlInput.value.trim()
    if (url) filter.urlPattern = url
    if (this.methodSelect.value) filter.method = this.methodSelect.value

    return filter
  }
}
