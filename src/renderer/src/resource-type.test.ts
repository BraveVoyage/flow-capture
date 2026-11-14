import { beforeEach, describe, expect, it } from 'vitest'
import {
  classifyResourceType,
  clearResourceTypeCache,
  isJsonContentType,
  isXmlContentType,
  mimeOf,
  RESOURCE_TYPE_FILTERS,
  RESOURCE_TYPE_LABELS
} from './resource-type'
import { PacketMetadata } from '../../main/types/proxy'

function packet(overrides: Partial<PacketMetadata> = {}): PacketMetadata {
  return {
    id: 'p1',
    timestamp: 0,
    method: 'GET',
    url: 'https://example.com/app.js',
    statusCode: 200,
    requestHeaders: {},
    duration: 1,
    ...overrides
  }
}

describe('resource-type', () => {
  beforeEach(() => clearResourceTypeCache())

  it('uses the current Chrome-aligned filter order and labels', () => {
    expect(RESOURCE_TYPE_FILTERS.map(({ type }) => type)).toEqual([
      null,
      'xhr',
      'doc',
      'css',
      'js',
      'font',
      'img',
      'media',
      'manifest',
      'socket',
      'wasm',
      'other'
    ])
    expect(RESOURCE_TYPE_LABELS.manifest).toBe('Manifest')
    expect(RESOURCE_TYPE_LABELS.socket).toBe('Socket')
  })

  it('normalizes structured content types', () => {
    expect(mimeOf('Application/JSON; charset=utf-8')).toBe('application/json')
    expect(isJsonContentType('application/vnd.api+json')).toBe(true)
    expect(isXmlContentType('application/rss+xml')).toBe(true)
  })

  it('classifies by response content-type before URL extension', () => {
    expect(
      classifyResourceType(
        packet({
          url: 'https://example.com/download.bin',
          responseHeaders: { 'content-type': 'text/css; charset=utf-8' }
        })
      )
    ).toBe('css')
  })

  it('falls back to URL extension and groups WebSocket traffic under Socket', () => {
    expect(classifyResourceType(packet({ url: 'https://example.com/image.avif' }))).toBe('img')
    expect(classifyResourceType(packet({ url: 'https://example.com/audio.flac' }))).toBe('media')
    expect(classifyResourceType(packet({ url: 'https://example.com/video.m4v' }))).toBe('media')
    expect(
      classifyResourceType(packet({ protocolType: 'websocket', url: 'wss://example.com/ws' }))
    ).toBe('socket')
    expect(classifyResourceType(packet({ url: 'not a url' }))).toBe('other')
  })

  it('recognizes manifests before the generic JSON/XHR rule', () => {
    expect(
      classifyResourceType(
        packet({
          url: 'https://example.com/app.json',
          responseHeaders: { 'content-type': 'application/manifest+json; charset=utf-8' }
        })
      )
    ).toBe('manifest')
    expect(
      classifyResourceType(packet({ responseHeaders: { 'content-type': 'text/cache-manifest' } }))
    ).toBe('manifest')
    expect(classifyResourceType(packet({ url: 'https://example.com/app.webmanifest' }))).toBe(
      'manifest'
    )
    expect(classifyResourceType(packet({ url: 'https://example.com/offline.manifest' }))).toBe(
      'manifest'
    )
  })

  it('treats JSON, XML, protobuf and text responses as XHR-style traffic', () => {
    for (const contentType of [
      'application/json',
      'application/problem+json',
      'application/xml',
      'application/grpc',
      'application/x-protobuf',
      'text/plain'
    ]) {
      expect(
        classifyResourceType(packet({ responseHeaders: { 'content-type': contentType } }))
      ).toBe('xhr')
    }
  })
})
