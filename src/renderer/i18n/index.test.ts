import { beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n } from './index'

describe('i18n', () => {
  beforeEach(async () => {
    await i18n.loadLocale('en')
  })

  it('loads the English locale and resolves nested keys', () => {
    expect(i18n.getLocale()).toBe('en')
    expect(i18n.t('app.title')).toBe('Flow Capture')
    expect(i18n.t('app.status.running')).toBe('Running')
  })

  it('returns the key itself for unknown keys', () => {
    expect(i18n.t('no.such.key')).toBe('no.such.key')
  })

  it('interpolates {placeholder} parameters', () => {
    expect(i18n.t('packet.list.waterfallAllRequests', { count: '3' })).toBe('3 requests')
  })

  it('renders an intentional empty-string parameter as empty', () => {
    expect(i18n.t('packet.list.waterfallAllRequests', { count: '' })).toBe(' requests')
  })

  it('leaves placeholders without a matching parameter untouched', () => {
    expect(i18n.t('packet.list.waterfallAllRequests')).toBe('{count} requests')
    expect(i18n.t('packet.list.waterfallAllRequests', { other: 'x' })).toBe('{count} requests')
  })

  it('falls back to English when a locale fails to load', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await i18n.loadLocale('xx-missing')
    expect(i18n.getLocale()).toBe('en')
    expect(i18n.t('app.title')).toBe('Flow Capture')
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})
