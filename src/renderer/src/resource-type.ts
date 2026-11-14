/**
 * Resource-type classification, modeled on Chrome DevTools' Network "Type"
 * column and its filter chips.
 *
 * A proxy only sees the request line, headers and (lazily) bodies. Chrome can
 * tag a request by its initiator (script/img/css element); we cannot. So the
 * type here is BEST-EFFORT, derived from the response `Content-Type` first and
 * the URL extension as a fallback. It is meant for at-a-glance grouping and
 * filtering, not exact attribution.
 *
 * Pure functions only — the renderer calls `classifyResourceType` freely while
 * (re)building the list. Results are memoized by (protocol, content-type, url)
 * since the type depends only on those.
 */

import { PacketMetadata } from '../../main/types/proxy'
import { getHeader, parseUrl } from './http-utils'

/** Chrome-aligned resource categories. `xhr` covers Fetch/XHR (JSON/XML/API). */
export type ResourceType =
  | 'doc'
  | 'css'
  | 'js'
  | 'xhr'
  | 'font'
  | 'img'
  | 'media'
  | 'manifest'
  | 'socket'
  | 'wasm'
  | 'other'

/** A filter chip in the toolbar. `all` is a pseudo-type that disables filtering. */
export interface ResourceTypeFilter {
  /** `null` = the "All" chip. */
  type: ResourceType | null
  /** i18n key for the chip label. */
  i18nKey: string
}

/** Short fixed labels for the in-row Type badge (conventional, not localized). */
export const RESOURCE_TYPE_LABELS: Record<ResourceType, string> = {
  doc: 'Doc',
  css: 'CSS',
  js: 'JS',
  xhr: 'XHR',
  font: 'Font',
  img: 'Img',
  media: 'Media',
  manifest: 'Manifest',
  socket: 'Socket',
  wasm: 'Wasm',
  other: 'Other'
}

/** Toolbar filter chips, in display order (mirrors Chrome's grouping). */
export const RESOURCE_TYPE_FILTERS: ResourceTypeFilter[] = [
  { type: null, i18nKey: 'resourceType.all' },
  { type: 'xhr', i18nKey: 'resourceType.xhr' },
  { type: 'doc', i18nKey: 'resourceType.doc' },
  { type: 'css', i18nKey: 'resourceType.css' },
  { type: 'js', i18nKey: 'resourceType.js' },
  { type: 'font', i18nKey: 'resourceType.font' },
  { type: 'img', i18nKey: 'resourceType.img' },
  { type: 'media', i18nKey: 'resourceType.media' },
  { type: 'manifest', i18nKey: 'resourceType.manifest' },
  { type: 'socket', i18nKey: 'resourceType.socket' },
  { type: 'wasm', i18nKey: 'resourceType.wasm' },
  { type: 'other', i18nKey: 'resourceType.other' }
]

/** Normalize a Content-Type to its bare lowercased MIME (drops `; charset=…`). */
export function mimeOf(contentType: string | undefined): string {
  return (contentType ?? '').split(';')[0].trim().toLowerCase()
}

/**
 * Whether a Content-Type denotes JSON, including structured-suffix types like
 * `application/vnd.api+json`. Single source of truth shared by the list type
 * classifier and the detail-pane body formatter, so a `+json` body that the list
 * tags as JSON is also pretty-printed in the detail view.
 */
export function isJsonContentType(contentType: string | undefined): boolean {
  return /json|\+json/.test(mimeOf(contentType))
}

/** Whether a Content-Type denotes XML, including `+xml` suffix types. */
export function isXmlContentType(contentType: string | undefined): boolean {
  return /xml|\+xml/.test(mimeOf(contentType))
}

const RESOURCE_TYPE_CACHE_LIMIT = 10_000
const memo = new Map<string, ResourceType>()

/** Path extension (lowercased, no dot), ignoring query/hash. */
function extensionOf(url: string): string {
  // pathSearch falls back to the raw url for unparseable inputs; strip query.
  const pathSearch = parseUrl(url).pathSearch
  const q = pathSearch.indexOf('?')
  const path = q >= 0 ? pathSearch.slice(0, q) : pathSearch
  const dot = path.lastIndexOf('.')
  const slash = path.lastIndexOf('/')
  if (dot < 0 || dot < slash) return ''
  return path.slice(dot + 1).toLowerCase()
}

function fromContentType(ct: string): ResourceType | null {
  if (!ct) return null
  // Strip parameters like "; charset=utf-8" and normalize.
  const mime = ct.split(';')[0].trim().toLowerCase()
  if (!mime) return null

  if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'doc'
  if (mime === 'text/css') return 'css'
  if (/javascript|ecmascript/.test(mime)) return 'js'
  if (mime === 'application/manifest+json' || mime === 'text/cache-manifest') return 'manifest'
  if (mime === 'application/wasm') return 'wasm'
  if (mime.startsWith('image/')) return 'img'
  if (mime.startsWith('audio/') || mime.startsWith('video/')) return 'media'
  if (mime.startsWith('font/') || /(font-woff|font-sfnt|vnd\.ms-fontobject|x-font)/.test(mime)) {
    return 'font'
  }
  if (/json|\+json|xml|\+xml|x-www-form-urlencoded|grpc|protobuf|x-protobuf/.test(mime)) {
    return 'xhr'
  }
  if (mime === 'text/plain') return 'xhr'
  return null
}

const EXT_MAP: Record<string, ResourceType> = {
  html: 'doc',
  htm: 'doc',
  css: 'css',
  js: 'js',
  mjs: 'js',
  cjs: 'js',
  webmanifest: 'manifest',
  manifest: 'manifest',
  json: 'xhr',
  xml: 'xhr',
  wasm: 'wasm',
  woff: 'font',
  woff2: 'font',
  ttf: 'font',
  otf: 'font',
  eot: 'font',
  png: 'img',
  jpg: 'img',
  jpeg: 'img',
  gif: 'img',
  webp: 'img',
  svg: 'img',
  ico: 'img',
  bmp: 'img',
  avif: 'img',
  mp4: 'media',
  webm: 'media',
  mov: 'media',
  m4v: 'media',
  ogv: 'media',
  mp3: 'media',
  wav: 'media',
  ogg: 'media',
  m4a: 'media',
  aac: 'media',
  flac: 'media',
  opus: 'media',
  m3u8: 'media'
}

/**
 * Classify a packet into a Chrome-style resource type. Response Content-Type
 * wins; URL extension is the fallback; otherwise `other`.
 */
export function classifyResourceType(packet: PacketMetadata): ResourceType {
  if (packet.protocolType === 'websocket') return 'socket'

  const ct = getHeader(packet.responseHeaders, 'content-type') ?? ''
  const cacheKey = `${ct}|${packet.url}`
  const cached = memo.get(cacheKey)
  if (cached) return cached

  const byCt = fromContentType(ct)
  const type = byCt ?? EXT_MAP[extensionOf(packet.url)] ?? 'other'

  // Evict the oldest entry when over the cap (Map preserves insertion order).
  if (memo.size >= RESOURCE_TYPE_CACHE_LIMIT) {
    const oldest = memo.keys().next().value
    if (oldest !== undefined) memo.delete(oldest)
  }
  memo.set(cacheKey, type)
  return type
}

/** Clear the memo (exposed for tests / hot paths). */
export function clearResourceTypeCache(): void {
  memo.clear()
}
