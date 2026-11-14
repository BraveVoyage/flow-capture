/**
 * Persistent user settings (small JSON file under the app's userData dir).
 *
 * Kept intentionally tiny and synchronous: there are only a handful of scalar
 * preferences and they are read/written rarely (on proxy start and on toggle).
 * All access is best-effort — a corrupt or unwritable file never throws into the
 * caller, it just falls back to defaults.
 */

import { app } from 'electron'
import { join } from 'path'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { DEFAULT_PROXY_PORT } from '../types/proxy'
import { DEFAULT_MCP_PORT } from '../types/mcp'
import {
  MAX_BODY_PROCESSOR_SCRIPT_BYTES,
  type BodyProcessorConfig,
  type BodyProcessorRule
} from '../types/body-processor'
import { validateBodyProcessorConfig } from '../body-processor/validation'

interface PersistedSettings {
  /**
   * Last port the proxy was started on. Restored into the UI so a chosen port
   * survives restarts; defaults to DEFAULT_PROXY_PORT on first run.
   */
  port: number
  /** Whether HTTPS interception (MITM) is enabled for loopback proxy clients. */
  localHttpsIntercept: boolean
  /** Whether HTTPS interception (MITM) is enabled for LAN proxy clients. */
  lanHttpsIntercept: boolean
  /** Whether Flow Capture automatically configures this computer's system proxy. */
  captureLocalTraffic: boolean
  /**
   * Whether the proxy may be reached by other devices on the local network
   * (bind 0.0.0.0). Off by default: binding to all interfaces turns the MITM
   * proxy into an unauthenticated open proxy for every host on the LAN, so it
   * must be an explicit opt-in (e.g. when pairing a phone).
   */
  allowLanAccess: boolean
  /**
   * Whether captured traffic is persisted to disk (size-bounded JSONL segments
   * under <userData>/captures). Off by default because captured traffic can
   * contain credentials and other sensitive data; the user must opt in.
   */
  persistLogs: boolean
  /**
   * How many calendar days of capture logs to keep. Day directories older than
   * this window are deleted automatically. Range is enforced at the IPC layer.
   */
  logRetentionDays: number
  /** Whether audio/video request and response bodies are included in JSONL logs. */
  persistMediaBodies: boolean
  /** Total capture-log disk quota in MiB. */
  maxLogDiskUsageMiB: number
  /** In-memory threshold before complete audio/video responses spill to disk. */
  mediaPreviewMemoryLimitMiB: 5 | 10 | 20 | 50
  /** Whether complete audio/video responses may spill to the private session cache. */
  streamLargeMediaPreviews: boolean
  /** Whether the loopback-only, read-only MCP server starts with the app. */
  mcpEnabled: boolean
  /** Loopback TCP port for the local MCP Streamable HTTP endpoint. */
  mcpPort: number
  /** User-authored display-only HTTP/WebSocket body processor rules. */
  bodyProcessorEnabled: boolean
  bodyProcessorRules: BodyProcessorRule[]
  bodyProcessorRevision: number
}

const DEFAULTS: PersistedSettings = {
  port: DEFAULT_PROXY_PORT,
  localHttpsIntercept: false,
  lanHttpsIntercept: false,
  captureLocalTraffic: false,
  allowLanAccess: false,
  persistLogs: false,
  logRetentionDays: 7,
  persistMediaBodies: false,
  maxLogDiskUsageMiB: 1024,
  mediaPreviewMemoryLimitMiB: 5,
  streamLargeMediaPreviews: true,
  mcpEnabled: false,
  mcpPort: DEFAULT_MCP_PORT,
  bodyProcessorEnabled: false,
  bodyProcessorRules: [],
  bodyProcessorRevision: 0
}

let cache: PersistedSettings | null = null

function settingsPath(): string {
  return join(app.getPath('userData'), 'settings.json')
}

function load(): PersistedSettings {
  if (cache) return cache
  try {
    const path = settingsPath()
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, 'utf-8')) as RawPersistedSettings
      cache = sanitizeSettings(parsed)
    } else {
      cache = { ...DEFAULTS }
    }
  } catch (error) {
    console.warn('Failed to read settings, using defaults:', error)
    cache = { ...DEFAULTS }
  }
  return cache
}

type RawPersistedSettings = Partial<PersistedSettings> & {
  /** Legacy global setting, migrated to both scoped preferences on read. */
  httpsIntercept?: unknown
  /** Legacy single-pair body processor fields, migrated to one all-domain rule. */
  bodyProcessorRequestScript?: unknown
  bodyProcessorResponseScript?: unknown
}

function sanitizeSettings(value: RawPersistedSettings): PersistedSettings {
  const legacyHttpsIntercept =
    typeof value.httpsIntercept === 'boolean' ? value.httpsIntercept : false
  return {
    port: validInt(value.port, 1, 65535) ? value.port : DEFAULTS.port,
    localHttpsIntercept:
      typeof value.localHttpsIntercept === 'boolean'
        ? value.localHttpsIntercept
        : legacyHttpsIntercept,
    lanHttpsIntercept:
      typeof value.lanHttpsIntercept === 'boolean' ? value.lanHttpsIntercept : legacyHttpsIntercept,
    captureLocalTraffic:
      typeof value.captureLocalTraffic === 'boolean'
        ? value.captureLocalTraffic
        : DEFAULTS.captureLocalTraffic,
    allowLanAccess:
      typeof value.allowLanAccess === 'boolean' ? value.allowLanAccess : DEFAULTS.allowLanAccess,
    persistLogs: typeof value.persistLogs === 'boolean' ? value.persistLogs : DEFAULTS.persistLogs,
    logRetentionDays: validInt(value.logRetentionDays, 1, 365)
      ? value.logRetentionDays
      : DEFAULTS.logRetentionDays,
    persistMediaBodies:
      typeof value.persistMediaBodies === 'boolean'
        ? value.persistMediaBodies
        : DEFAULTS.persistMediaBodies,
    maxLogDiskUsageMiB: validInt(value.maxLogDiskUsageMiB, 100, 102400)
      ? value.maxLogDiskUsageMiB
      : DEFAULTS.maxLogDiskUsageMiB,
    mediaPreviewMemoryLimitMiB: isMediaPreviewLimit(value.mediaPreviewMemoryLimitMiB)
      ? value.mediaPreviewMemoryLimitMiB
      : DEFAULTS.mediaPreviewMemoryLimitMiB,
    streamLargeMediaPreviews:
      typeof value.streamLargeMediaPreviews === 'boolean'
        ? value.streamLargeMediaPreviews
        : DEFAULTS.streamLargeMediaPreviews,
    mcpEnabled: typeof value.mcpEnabled === 'boolean' ? value.mcpEnabled : DEFAULTS.mcpEnabled,
    mcpPort: validInt(value.mcpPort, 1, 65535) ? value.mcpPort : DEFAULTS.mcpPort,
    bodyProcessorEnabled:
      typeof value.bodyProcessorEnabled === 'boolean'
        ? value.bodyProcessorEnabled
        : DEFAULTS.bodyProcessorEnabled,
    bodyProcessorRules: sanitizeProcessorRules(value),
    bodyProcessorRevision: validInt(value.bodyProcessorRevision, 0, Number.MAX_SAFE_INTEGER)
      ? value.bodyProcessorRevision
      : DEFAULTS.bodyProcessorRevision
  }
}

function isMediaPreviewLimit(value: unknown): value is 5 | 10 | 20 | 50 {
  return value === 5 || value === 10 || value === 20 || value === 50
}

function validInt(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

function validProcessorScript(value: unknown): value is string {
  return (
    typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= MAX_BODY_PROCESSOR_SCRIPT_BYTES
  )
}

function sanitizeProcessorRules(value: RawPersistedSettings): BodyProcessorRule[] {
  if (Array.isArray(value.bodyProcessorRules)) {
    try {
      return validateBodyProcessorConfig({ enabled: true, rules: value.bodyProcessorRules }).rules
    } catch {
      return []
    }
  }

  const requestScript = validProcessorScript(value.bodyProcessorRequestScript)
    ? value.bodyProcessorRequestScript
    : ''
  const responseScript = validProcessorScript(value.bodyProcessorResponseScript)
    ? value.bodyProcessorResponseScript
    : ''
  if (!requestScript.trim() && !responseScript.trim()) return []
  return [
    {
      id: 'migrated-processor',
      name: 'Migrated Processor',
      enabled: true,
      matcher: { type: 'regex', value: '.*' },
      scripts: {
        httpRequest: requestScript,
        httpResponse: responseScript,
        websocketSent: '',
        websocketReceived: ''
      }
    }
  ]
}

/**
 * Persist the full settings object. Best-effort: write failures are logged, not
 * thrown. The write goes to a sibling temp file that is then renamed over the
 * target (same pattern as the system-proxy recovery state), so a crash mid-write
 * can never leave a truncated settings.json that would silently reset every
 * preference to defaults on the next launch.
 */
function persist(settings: PersistedSettings): void {
  const path = settingsPath()
  try {
    const tempPath = `${path}.tmp`
    writeFileSync(tempPath, JSON.stringify(settings, null, 2), 'utf-8')
    renameSync(tempPath, path)
  } catch (error) {
    console.warn('Failed to persist settings:', error)
  }
}

/** Read a single setting (with the built-in default fallback). */
export function getSetting<K extends keyof PersistedSettings>(key: K): PersistedSettings[K] {
  return load()[key]
}

/** Persist a single setting. Best-effort: write failures are logged, not thrown. */
export function setSetting<K extends keyof PersistedSettings>(
  key: K,
  value: PersistedSettings[K]
): void {
  const settings = load()
  settings[key] = value
  persist(settings)
}

function cloneProcessorRule(rule: BodyProcessorRule): BodyProcessorRule {
  return {
    ...rule,
    matcher: { ...rule.matcher },
    scripts: { ...rule.scripts }
  }
}

/** Read the public body-processor configuration as one consistent snapshot. */
export function getBodyProcessorConfig(): BodyProcessorConfig {
  const settings = load()
  return {
    enabled: settings.bodyProcessorEnabled,
    rules: settings.bodyProcessorRules.map(cloneProcessorRule),
    revision: settings.bodyProcessorRevision
  }
}

/** Persist all body-processor fields atomically after IPC validation. */
export function setBodyProcessorConfig(
  config: Omit<BodyProcessorConfig, 'revision'>
): BodyProcessorConfig {
  const settings = load()
  settings.bodyProcessorEnabled = config.enabled
  settings.bodyProcessorRules = config.rules.map(cloneProcessorRule)
  settings.bodyProcessorRevision =
    settings.bodyProcessorRevision >= Number.MAX_SAFE_INTEGER
      ? 1
      : settings.bodyProcessorRevision + 1
  persist(settings)
  return getBodyProcessorConfig()
}
