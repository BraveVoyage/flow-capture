// @vitest-environment jsdom

import { describe, expect, it } from 'vitest'
import { formatBytes, formatDuration, getHeader, parseUrl, statusClass } from './http-utils'

describe('http-utils', () => {
  it('looks up headers case-insensitively', () => {
    expect(getHeader({ 'Content-Type': 'application/json' }, 'content-type')).toBe(
      'application/json'
    )
    expect(getHeader(undefined, 'content-type')).toBeUndefined()
  })

  it('formats sizes, status classes, and durations', () => {
    expect(formatBytes(null)).toBe('—')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1536)).toBe('1.5 kB')
    expect(formatBytes(2 * 1024 * 1024)).toBe('2.0 MB')
    expect(statusClass(404)).toBe('status-4')
    expect(statusClass()).toBe('status-unknown')
    expect(formatDuration(999.4)).toBe('999 ms')
    expect(formatDuration(1500)).toBe('1.50 s')
  })

  it('parses absolute URLs and falls back for invalid inputs', () => {
    expect(parseUrl('https://example.com:9443/a/b?x=1')).toEqual({
      host: 'example.com:9443',
      hostname: 'example.com',
      pathSearch: '/a/b?x=1'
    })
    expect(parseUrl('not a url')).toEqual({
      host: '',
      hostname: '',
      pathSearch: 'not a url'
    })
  })
})
