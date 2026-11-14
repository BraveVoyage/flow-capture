/**
 * Device & application classification.
 *
 * A proxy can only observe the network: the client's source IP (the TCP peer)
 * and the request's `User-Agent` / target host. It cannot see the remote OS
 * process. So device/app identity here is BEST-EFFORT and heuristic — a
 * `User-Agent` can be spoofed, shared across apps (e.g. WebViews), or generic
 * (`okhttp`, `CFNetwork`). The results are meant for grouping, not attribution.
 *
 * Identity is derived purely from `PacketMetadata`, so this module stays a set
 * of pure functions the renderer can call freely while (re)building the tree.
 * Results are memoized by (clientIp, user-agent, fallback-host) since identity
 * depends only on those.
 */

import { PacketMetadata } from '../../main/types/proxy'
import { getHeader, parseUrl } from './http-utils'

export type DeviceType = 'ios' | 'android' | 'desktop' | 'unknown'

export interface PacketIdentity {
  /** Grouping key for the device. The raw client IP, with loopback normalized. */
  deviceId: string
  deviceType: DeviceType
  /** Auto-derived human label, e.g. "iPhone · iOS 17.4", "Pixel 7 · Android 14". */
  deviceLabel: string
  deviceIcon: string
  /** Grouping key for the app within a device. Stable for the same app. */
  appId: string
  /** Auto-derived human label, e.g. "WeChat (iOS)", "Unknown app (okhttp)". */
  appLabel: string
}

const LOCALHOST_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost'])

/** Known native-app User-Agent tokens → friendly display names. Extend freely. */
const KNOWN_APP_NAMES: Record<string, string> = {
  WeChat: 'WeChat',
  MicroMessenger: 'WeChat',
  MQQ: 'QQ',
  QQ: 'QQ',
  Alipay: 'Alipay',
  AlipayClient: 'Alipay',
  TikTok: 'TikTok',
  'com.ss.iphone': 'Douyin',
  Instagram: 'Instagram',
  Twitter: 'Twitter',
  WhatsApp: 'WhatsApp'
}

const CLASSIFY_CACHE_LIMIT = 10_000
const memo = new Map<string, PacketIdentity>()

export function classify(packet: PacketMetadata): PacketIdentity {
  const ua = getHeader(packet.requestHeaders, 'user-agent') ?? ''
  const host = parseUrl(packet.url).hostname
  const rawIp = packet.clientIp || ''
  const deviceId = LOCALHOST_IPS.has(rawIp) ? 'localhost' : rawIp || 'unknown'

  const cacheKey = `${deviceId}\u0000${ua}\u0000${host}`
  const cached = memo.get(cacheKey)
  if (cached) return cached

  const device = classifyDevice(ua, deviceId)
  const app = classifyApp(ua, host)

  const identity: PacketIdentity = { deviceId, ...device, ...app }
  // Evict the oldest entry when over the cap (Map preserves insertion order).
  if (memo.size >= CLASSIFY_CACHE_LIMIT) {
    const oldest = memo.keys().next().value
    if (oldest !== undefined) memo.delete(oldest)
  }
  memo.set(cacheKey, identity)
  return identity
}

function classifyDevice(
  ua: string,
  deviceId: string
): Pick<PacketIdentity, 'deviceType' | 'deviceLabel' | 'deviceIcon'> {
  if (deviceId === 'localhost') {
    return { deviceType: 'desktop', deviceLabel: 'Localhost', deviceIcon: '💻' }
  }

  // iOS — UA exposes the OS version but not the exact model (always "iPhone"/"iPad").
  if (/\b(iPhone|iPad|iPod)\b/.test(ua) || /CPU (iPhone )?OS/.test(ua)) {
    const model = /\biPad\b/.test(ua) ? 'iPad' : /\biPod\b/.test(ua) ? 'iPod' : 'iPhone'
    const osVer = (ua.match(/OS (\d+[_\d]*)/)?.[1] || '').replace(/_/g, '.')
    const label = osVer ? `${model} · iOS ${osVer}` : model
    return { deviceType: 'ios', deviceLabel: label, deviceIcon: '📱' }
  }

  // Android — UA usually carries both version and a device model.
  if (/\bAndroid\b/.test(ua)) {
    const osVer = ua.match(/Android\s+([\d.]+)/)?.[1] || ''
    // Model sits before "Build/" in app UAs, or after the version in browser UAs.
    const model = (
      ua.match(/;\s*([^;)]+?)\s+Build\//)?.[1] ||
      ua.match(/;\s*([^;)]+)\)/)?.[1] ||
      ''
    )
      .replace(/^[a-z]{2}-[a-z]{2};?\s*/i, '') // strip a leading locale like "zh-cn;"
      .trim()
    const parts = [model || 'Android', osVer ? `Android ${osVer}` : ''].filter(Boolean).join(' · ')
    return { deviceType: 'android', deviceLabel: parts, deviceIcon: '🤖' }
  }

  // Desktop browsers / generic clients.
  if (/\b(Macintosh|Mac OS X)\b/.test(ua)) {
    return { deviceType: 'desktop', deviceLabel: 'Mac', deviceIcon: '💻' }
  }
  if (/\bWindows\b/.test(ua)) {
    return { deviceType: 'desktop', deviceLabel: 'Windows', deviceIcon: '💻' }
  }
  if (/\b(X11|Linux)\b/.test(ua)) {
    return { deviceType: 'desktop', deviceLabel: 'Linux', deviceIcon: '💻' }
  }

  return { deviceType: 'unknown', deviceLabel: 'Unknown device', deviceIcon: '❓' }
}

function classifyApp(ua: string, host: string): Pick<PacketIdentity, 'appId' | 'appLabel'> {
  const trimmed = ua.trim()

  if (trimmed) {
    // Browsers first — their UAs also contain "AppName/version" tokens that we
    // must not mistake for a native app.
    const browser = detectBrowser(trimmed)
    if (browser) return { appId: `browser:${browser}`, appLabel: browser }

    // Generic HTTP stacks carry no app identity — fall back to the host below.
    const generic =
      /^(okhttp|Dalvik|CFNetwork|Go-http-client|python-requests|curl|axios|node-fetch|Java)\b/i.exec(
        trimmed
      )
    if (!generic) {
      // Native app: the leading "AppName/version" token is the app.
      const token = trimmed.match(/^([A-Za-z0-9._-]+)\//)?.[1]
      if (token) {
        const friendly = friendlyAppName(token)
        const platform = /CFNetwork|iOS|iPhone|iPad/.test(trimmed)
          ? 'iOS'
          : /Android|okhttp|Dalvik/.test(trimmed)
            ? 'Android'
            : ''
        const label = platform ? `${friendly} (${platform})` : friendly
        return { appId: `app:${token.toLowerCase()}`, appLabel: label }
      }
    }

    if (generic) {
      // Surface the stack name but subdivide by host so different services on
      // the same generic client don't all collapse together.
      const stack = generic[1].toLowerCase()
      return {
        appId: `host:${host || 'unknown'}`,
        appLabel: host ? `Unknown app (${stack}) · ${host}` : `Unknown app (${stack})`
      }
    }
  }

  // No / unrecognized UA → subdivide by destination host.
  return {
    appId: `host:${host || 'unknown'}`,
    appLabel: host ? `Unknown app · ${host}` : 'Unknown app'
  }
}

function detectBrowser(ua: string): string | null {
  if (/\bEdg(A|iOS)?\//.test(ua)) return 'Edge'
  if (/\b(CriOS|Chrome)\//.test(ua)) return 'Chrome'
  if (/\b(FxiOS|Firefox)\//.test(ua)) return 'Firefox'
  // Safari must be checked last: Chrome/Edge UAs also contain "Safari".
  if (/\bVersion\/[\d.]+.*Safari\//.test(ua) || /\bSafari\//.test(ua)) return 'Safari'
  return null
}

function friendlyAppName(token: string): string {
  // Exact match first, then a case-insensitive / prefix scan over known names.
  if (KNOWN_APP_NAMES[token]) return KNOWN_APP_NAMES[token]
  const lower = token.toLowerCase()
  for (const key in KNOWN_APP_NAMES) {
    if (key.toLowerCase() === lower || lower.startsWith(key.toLowerCase())) {
      return KNOWN_APP_NAMES[key]
    }
  }
  return token
}

/** Clear the memo (e.g. after the user renames/merges devices isn't needed —
 * identity is independent of names — but exposed for tests / hot paths). */
export function clearClassifyCache(): void {
  memo.clear()
}
