/**
 * Shared HTTP/URL helpers for the renderer.
 *
 * These were previously duplicated (with subtly different behavior) across
 * classify.ts, resource-type.ts, packet-list.ts, packet-detail.ts and
 * renderer.ts. Centralizing them keeps lookups case-insensitive and the
 * URL-parse fallback policy consistent.
 */

/**
 * Case-insensitive header lookup. The proxy lowercases header names, but be
 * defensive against mixed casing. Returns `undefined` when absent so callers
 * can distinguish "missing" from "present but empty".
 */
export function getHeader(
  headers: Record<string, string> | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined
  const lower = name.toLowerCase()
  for (const key in headers) {
    if (key.toLowerCase() === lower) return headers[key]
  }
  return undefined
}

/** Human-readable byte size. `null` (unknown size) renders as an em dash. */
export function formatBytes(bytes: number | null): string {
  if (bytes === null) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Status-code series CSS class (`status-2`, `status-4`, …; `status-unknown`). */
export function statusClass(code?: number): string {
  if (!code) return 'status-unknown'
  return `status-${Math.floor(code / 100)}`
}

/** Human-readable duration: `N ms` under a second, `X.XX s` at or above. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(2)} s`
}

/** Parsed pieces of a URL with a single, predictable fallback policy. */
export interface ParsedUrl {
  /** host incl. port, e.g. "example.com:8080". Empty when unparseable. */
  host: string
  /** hostname only, e.g. "example.com". Empty when unparseable. */
  hostname: string
  /** pathname + search, e.g. "/a/b?x=1". Falls back to the raw url. */
  pathSearch: string
}

/**
 * parseUrl is called several times per packet on every list (re)build — the
 * grouping dimensions, the flat/leaf name, the waterfall — and `new URL()` is
 * comparatively expensive. Packet URLs are immutable, so the result is memoized
 * by url string, turning a group-view rebuild from O(n) URL parses per 100ms
 * batch into O(n) cheap map hits (each distinct URL is parsed once, ever). The
 * cache is bounded so a very long session with many distinct URLs cannot grow
 * it without limit.
 */
const PARSE_CACHE_LIMIT = 20_000
const parseCache = new Map<string, ParsedUrl>()

/**
 * Parse a URL into the pieces the UI needs, with one fallback policy: if the
 * url is not absolute/valid, `host`/`hostname` are empty and `pathSearch` is
 * the original string verbatim.
 */
export function parseUrl(url: string): ParsedUrl {
  const cached = parseCache.get(url)
  if (cached) return cached

  let parsed: ParsedUrl
  try {
    const u = new URL(url)
    parsed = { host: u.host, hostname: u.hostname, pathSearch: `${u.pathname}${u.search}` }
  } catch {
    parsed = { host: '', hostname: '', pathSearch: url }
  }

  // Evict the oldest entry when over the cap (Map preserves insertion order).
  if (parseCache.size >= PARSE_CACHE_LIMIT) {
    const oldest = parseCache.keys().next().value
    if (oldest !== undefined) parseCache.delete(oldest)
  }
  parseCache.set(url, parsed)
  return parsed
}
