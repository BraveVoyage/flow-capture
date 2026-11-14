/**
 * Cross-platform system proxy configuration.
 *
 * Routes the OS HTTP/HTTPS traffic through the local capture proxy
 * (127.0.0.1:<port>) while it is running, and restores the previous state when
 * stopped. All external commands are invoked with argument arrays via
 * `execFile` (never a shell string) to avoid command injection.
 *
 * Platform coverage:
 * - macOS: `networksetup` per enabled network service.
 * - Windows: WinINet registry keys under HKCU.
 * - Linux: GNOME `gsettings` (best-effort; only affects GNOME-based desktops).
 */

import { execFile, execFileSync } from 'child_process'
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { promisify } from 'util'
import os from 'os'
import { isValidPort } from '../ipc/validation'

const execFileAsync = promisify(execFile)

const PROXY_HOST = '127.0.0.1'

/** Whether this process currently owns a system-proxy configuration to restore. */
export function isSystemProxyActive(): boolean {
  return active
}

/** Network service names we enabled on macOS, so we can disable exactly those. */
let macConfiguredServices: string[] = []
/** Whether we changed system state and therefore must restore on disable. */
let active = false
let configuredPort = 0
let recoveryPath: string | null = null

interface MacProxyState {
  enabled: boolean
  server: string
  port: string
}

interface MacServiceState {
  web?: MacProxyState
  secureWeb?: MacProxyState
}

interface WindowsProxyState {
  proxyEnable?: string
  proxyServer?: string
}

interface LinuxProxyState {
  mode: string
  httpHost: string
  httpPort: string
  httpsHost: string
  httpsPort: string
}

let macOriginalState = new Map<string, MacServiceState>()
let windowsOriginalState: WindowsProxyState | null = null
let linuxOriginalState: LinuxProxyState | null = null

interface RecoveryRecord {
  version: 1
  platform: NodeJS.Platform
  port: number
  macConfiguredServices: string[]
  macOriginalState: Array<[string, MacServiceState]>
  windowsOriginalState: WindowsProxyState | null
  linuxOriginalState: LinuxProxyState | null
}

function clearInMemoryState(): void {
  active = false
  configuredPort = 0
  macConfiguredServices = []
  macOriginalState = new Map()
  windowsOriginalState = null
  linuxOriginalState = null
}

function clearRecoveryFile(): void {
  if (!recoveryPath) return
  try {
    unlinkSync(recoveryPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('Failed to remove system proxy recovery state:', describe(error))
    }
  }
}

function persistRecoveryState(): void {
  if (!recoveryPath) return
  const record: RecoveryRecord = {
    version: 1,
    platform: os.platform(),
    port: configuredPort,
    macConfiguredServices,
    macOriginalState: [...macOriginalState.entries()],
    windowsOriginalState,
    linuxOriginalState
  }
  const tempPath = `${recoveryPath}.tmp`
  mkdirSync(dirname(recoveryPath), { recursive: true, mode: 0o700 })
  writeFileSync(tempPath, JSON.stringify(record), { mode: 0o600 })
  chmodSync(tempPath, 0o600)
  renameSync(tempPath, recoveryPath)
  chmodSync(recoveryPath, 0o600)
}

function loadRecoveryState(path: string): boolean {
  recoveryPath = path
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as RecoveryRecord
    if (parsed.version !== 1 || parsed.platform !== os.platform() || !isValidPort(parsed.port)) {
      clearRecoveryFile()
      return false
    }
    configuredPort = parsed.port
    macConfiguredServices = parsed.macConfiguredServices ?? []
    macOriginalState = new Map(parsed.macOriginalState ?? [])
    windowsOriginalState = parsed.windowsOriginalState ?? null
    linuxOriginalState = parsed.linuxOriginalState ?? null
    active = true
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('Failed to load system proxy recovery state:', describe(error))
      clearRecoveryFile()
    }
    return false
  }
}

/** Configure the durable recovery file and restore state left by a prior crash. */
export async function recoverSystemProxy(userDataDir: string): Promise<void> {
  const path = join(userDataDir, 'system-proxy-restore.json')
  recoveryPath = path
  if (!loadRecoveryState(path)) return
  try {
    let explicitlyOverridden = false
    try {
      explicitlyOverridden = await isCurrentProxyExplicitlyOverridden()
    } catch (error) {
      // A failed state read is not evidence of a user override. Keep the only
      // original snapshot and continue the best-effort rollback.
      console.warn('Failed to inspect current system proxy state:', describe(error))
    }
    if (explicitlyOverridden) {
      // At least one readable setting contains a value that is neither ours nor
      // the saved original value, so a user or another application took ownership.
      clearInMemoryState()
      clearRecoveryFile()
      return
    }
    await disableSystemProxy()
  } catch (error) {
    console.warn('Failed to recover system proxy state:', describe(error))
  }
}

/**
 * Validate a port number defensively (the value originates from the main
 * process, but this module is a security boundary for shelling out).
 */
function assertValidPort(port: number): void {
  if (!isValidPort(port)) {
    throw new Error(`Invalid port for system proxy: ${port}`)
  }
}

/**
 * Enable the system proxy pointing at the local capture proxy.
 * Errors are swallowed and logged: failing to set the system proxy must never
 * prevent the capture proxy itself from running.
 */
export async function enableSystemProxy(port: number): Promise<void> {
  assertValidPort(port)
  if (active) {
    await disableSystemProxy()
    if (active) {
      // disableSystemProxy deliberately keeps `active` and the recovery file when
      // any restore command fails. Do not overwrite that sole original snapshot
      // with a new port/current partial state.
      console.warn('Cannot enable system proxy before the previous state is fully restored')
      return
    }
  }

  configuredPort = port
  try {
    switch (os.platform()) {
      case 'darwin': {
        active = true
        const configured = await enableMac(port)
        if (configured === 0)
          throw new Error('system proxy could not be set on any network service')
        break
      }
      case 'win32':
        windowsOriginalState = await readWindowsState()
        active = true
        persistRecoveryState()
        await enableWindows(port)
        break
      case 'linux':
        linuxOriginalState = await readLinuxState()
        active = true
        persistRecoveryState()
        await enableLinux(port)
        break
      default:
        clearInMemoryState()
        return
    }
  } catch (error) {
    console.warn('Failed to enable system proxy:', describe(error))
    await disableSystemProxy()
  }
}

interface ProxyCommand {
  cmd: string
  args: string[]
}

/**
 * The exact commands that restore the system proxy on the current platform.
 * Single source of truth shared by the async and sync restore paths so the two
 * can never drift (a crash-time sync restore must do exactly what the normal
 * async restore does). For macOS the per-service commands are derived from the
 * services we actually configured.
 */
function disableCommands(): ProxyCommand[] {
  switch (os.platform()) {
    case 'darwin':
      return macConfiguredServices.flatMap((service) => macRestoreCommands(service))
    case 'win32':
      return windowsRestoreCommands()
    case 'linux':
      return linuxRestoreCommands()
    default:
      return []
  }
}

/**
 * Restore the previous system proxy state. Safe to call when not active.
 * Each command is isolated so one failure never aborts the remaining restores.
 */
export async function disableSystemProxy(): Promise<void> {
  if (!active) return
  let failed = false
  for (const { cmd, args } of disableCommands()) {
    try {
      await execFileAsync(cmd, args)
    } catch (error) {
      failed = true
      console.warn('Failed to disable system proxy:', describe(error))
    }
  }
  if (failed) return
  clearInMemoryState()
  clearRecoveryFile()
}

/**
 * Best-effort SYNCHRONOUS restore of the system proxy, for use in crash handlers
 * (uncaughtException / unhandledRejection) where the event loop cannot be relied
 * on to drain async work before the process dies. Blocks briefly on the platform
 * commands; never throws. Runs the SAME command set as disableSystemProxy().
 */
export function disableSystemProxySync(): void {
  if (!active) return
  let failed = false
  for (const { cmd, args } of disableCommands()) {
    try {
      execFileSync(cmd, args, { timeout: 3000, stdio: 'ignore' })
    } catch {
      failed = true
    }
  }
  if (failed) return
  clearInMemoryState()
  clearRecoveryFile()
}

async function isCurrentProxyExplicitlyOverridden(): Promise<boolean> {
  switch (os.platform()) {
    case 'darwin':
      for (const service of macConfiguredServices) {
        const [web, secureWeb] = await Promise.all([
          readMacProxyState(service, 'web'),
          readMacProxyState(service, 'secureWeb')
        ])
        const original = macOriginalState.get(service)
        if (
          isMacProxyExplicitlyOverridden(web, original?.web) ||
          isMacProxyExplicitlyOverridden(secureWeb, original?.secureWeb)
        ) {
          return true
        }
      }
      return false
    case 'win32': {
      const state = await readWindowsState()
      if (state === null) return false
      const currentEnable =
        state.proxyEnable === undefined ? undefined : normalizeWindowsDword(state.proxyEnable)
      const originalEnable =
        windowsOriginalState?.proxyEnable === undefined
          ? undefined
          : normalizeWindowsDword(windowsOriginalState.proxyEnable)
      return (
        isUnexpectedKnownValue(currentEnable, '1', originalEnable) ||
        isUnexpectedKnownValue(
          state.proxyServer,
          `${PROXY_HOST}:${configuredPort}`,
          windowsOriginalState?.proxyServer
        )
      )
    }
    case 'linux': {
      const state = await readLinuxState()
      if (state === null) return false
      return (
        isUnexpectedKnownValue(
          normalizeGsettingsValue(state.mode),
          'manual',
          normalizeOptionalGsettingsValue(linuxOriginalState?.mode)
        ) ||
        isUnexpectedKnownValue(
          normalizeGsettingsValue(state.httpHost),
          PROXY_HOST,
          normalizeOptionalGsettingsValue(linuxOriginalState?.httpHost)
        ) ||
        isUnexpectedKnownValue(
          state.httpPort,
          String(configuredPort),
          linuxOriginalState?.httpPort
        ) ||
        isUnexpectedKnownValue(
          normalizeGsettingsValue(state.httpsHost),
          PROXY_HOST,
          normalizeOptionalGsettingsValue(linuxOriginalState?.httpsHost)
        ) ||
        isUnexpectedKnownValue(
          state.httpsPort,
          String(configuredPort),
          linuxOriginalState?.httpsPort
        )
      )
    }
    default:
      return false
  }
}

function isMacProxyExplicitlyOverridden(
  current: MacProxyState | undefined,
  original: MacProxyState | undefined
): boolean {
  if (!current) return false
  return (
    isUnexpectedKnownValue(current.enabled, true, original?.enabled) ||
    isUnexpectedKnownValue(current.server, PROXY_HOST, original?.server) ||
    isUnexpectedKnownValue(current.port, String(configuredPort), original?.port)
  )
}

/**
 * Partial apply/restore states contain a field-level mix of our values and the
 * saved original values. Only a readable third value is evidence that another
 * owner changed the setting; missing/unknown values must keep the snapshot.
 */
function isUnexpectedKnownValue<T>(
  current: T | undefined,
  applied: T,
  original: T | undefined
): boolean {
  return current !== undefined && current !== applied && current !== original
}

function normalizeGsettingsValue(value: string): string {
  return value.replaceAll("'", '')
}

function normalizeOptionalGsettingsValue(value: string | undefined): string | undefined {
  return value === undefined ? undefined : normalizeGsettingsValue(value)
}

// --- macOS -----------------------------------------------------------------

async function listMacNetworkServices(): Promise<string[]> {
  const { stdout } = await execFileAsync('networksetup', ['-listallnetworkservices'])
  return stdout
    .split('\n')
    .slice(1) // first line is an informational header
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('*')) // '*' = disabled service
}

/**
 * Configure the proxy on every enabled macOS network service.
 * @returns the number of services on which both proxy commands succeeded. Zero
 *   means the system proxy was not actually set anywhere.
 */
async function enableMac(port: number): Promise<number> {
  const services = await listMacNetworkServices()
  const configured: string[] = []
  let succeeded = 0
  for (const service of services) {
    // Record the service BEFORE issuing any command. If `-setwebproxy` succeeds
    // but `-setsecurewebproxy` throws, the HTTP proxy is left half-set; disable
    // must still clear it. Turning the proxy state "off" for a service that was
    // never (fully) set is a harmless no-op, so over-recording is always safe —
    // under-recording strands the user behind a dead proxy.
    configured.push(service)
    macConfiguredServices = configured
    if (!macOriginalState.has(service)) {
      macOriginalState.set(service, {
        web: await readMacProxyState(service, 'web'),
        secureWeb: await readMacProxyState(service, 'secureWeb')
      })
    }
    persistRecoveryState()
    try {
      await execFileAsync('networksetup', ['-setwebproxy', service, PROXY_HOST, String(port)])
      await execFileAsync('networksetup', ['-setsecurewebproxy', service, PROXY_HOST, String(port)])
      succeeded++
    } catch (error) {
      console.warn(`Failed to set proxy for service "${service}":`, describe(error))
    }
  }
  return succeeded
}

async function readMacProxyState(
  service: string,
  kind: 'web' | 'secureWeb'
): Promise<MacProxyState | undefined> {
  const args = kind === 'web' ? ['-getwebproxy', service] : ['-getsecurewebproxy', service]
  try {
    const { stdout } = await execFileAsync('networksetup', args)
    return parseMacProxyState(stdout)
  } catch (error) {
    console.warn(`Failed to read original proxy for service "${service}":`, describe(error))
    return undefined
  }
}

function parseMacProxyState(stdout: string): MacProxyState {
  const fields = new Map<string, string>()
  for (const line of stdout.split('\n')) {
    const [key, ...rest] = line.split(':')
    if (!key || rest.length === 0) continue
    fields.set(key.trim().toLowerCase(), rest.join(':').trim())
  }
  return {
    enabled: fields.get('enabled')?.toLowerCase() === 'yes',
    server: fields.get('server') ?? '',
    port: fields.get('port') ?? ''
  }
}

function macRestoreCommands(service: string): ProxyCommand[] {
  const original = macOriginalState.get(service)
  return [
    ...macProxyRestoreCommands(service, 'web', original?.web),
    ...macProxyRestoreCommands(service, 'secureWeb', original?.secureWeb)
  ]
}

function macProxyRestoreCommands(
  service: string,
  kind: 'web' | 'secureWeb',
  original: MacProxyState | undefined
): ProxyCommand[] {
  const setProxy = kind === 'web' ? '-setwebproxy' : '-setsecurewebproxy'
  const setState = kind === 'web' ? '-setwebproxystate' : '-setsecurewebproxystate'
  if (!original) {
    return [{ cmd: 'networksetup', args: [setState, service, 'off'] }]
  }

  const commands: ProxyCommand[] = []
  if (original.server && original.port) {
    commands.push({
      cmd: 'networksetup',
      args: [setProxy, service, original.server, original.port]
    })
  }
  commands.push({
    cmd: 'networksetup',
    args: [setState, service, original.enabled ? 'on' : 'off']
  })
  return commands
}

// --- Windows ---------------------------------------------------------------

const WIN_INTERNET_SETTINGS =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'

async function readWindowsState(): Promise<WindowsProxyState | null> {
  const [proxyEnable, proxyServer] = await Promise.all([
    readWindowsRegistryValue('ProxyEnable'),
    readWindowsRegistryValue('ProxyServer')
  ])
  if (!proxyEnable.found && !proxyServer.found) return null
  return {
    proxyEnable: proxyEnable.value,
    proxyServer: proxyServer.value
  }
}

async function readWindowsRegistryValue(name: string): Promise<{ found: boolean; value?: string }> {
  try {
    const { stdout } = await execFileAsync('reg', ['query', WIN_INTERNET_SETTINGS, '/v', name])
    const value = parseWindowsRegistryValue(stdout, name)
    return value === undefined ? { found: false } : { found: true, value }
  } catch {
    return { found: false }
  }
}

function parseWindowsRegistryValue(stdout: string, name: string): string | undefined {
  const target = name.toLowerCase()
  for (const line of stdout.split('\n')) {
    const parts = line.trim().split(/\s{2,}/)
    if (parts[0]?.toLowerCase() !== target) continue
    return parts.slice(2).join(' ').trim()
  }
  return undefined
}

function windowsRestoreCommands(): ProxyCommand[] {
  if (!windowsOriginalState) {
    return [
      {
        cmd: 'reg',
        args: [
          'add',
          WIN_INTERNET_SETTINGS,
          '/v',
          'ProxyEnable',
          '/t',
          'REG_DWORD',
          '/d',
          '0',
          '/f'
        ]
      },
      {
        cmd: 'reg',
        args: ['delete', WIN_INTERNET_SETTINGS, '/v', 'ProxyServer', '/f']
      }
    ]
  }

  const commands: ProxyCommand[] = []
  if (windowsOriginalState.proxyEnable !== undefined) {
    commands.push({
      cmd: 'reg',
      args: [
        'add',
        WIN_INTERNET_SETTINGS,
        '/v',
        'ProxyEnable',
        '/t',
        'REG_DWORD',
        '/d',
        normalizeWindowsDword(windowsOriginalState.proxyEnable),
        '/f'
      ]
    })
  } else {
    commands.push({
      cmd: 'reg',
      args: ['delete', WIN_INTERNET_SETTINGS, '/v', 'ProxyEnable', '/f']
    })
  }
  if (windowsOriginalState.proxyServer !== undefined) {
    commands.push({
      cmd: 'reg',
      args: [
        'add',
        WIN_INTERNET_SETTINGS,
        '/v',
        'ProxyServer',
        '/t',
        'REG_SZ',
        '/d',
        windowsOriginalState.proxyServer,
        '/f'
      ]
    })
  } else {
    commands.push({
      cmd: 'reg',
      args: ['delete', WIN_INTERNET_SETTINGS, '/v', 'ProxyServer', '/f']
    })
  }
  return commands
}

function normalizeWindowsDword(value: string): string {
  const trimmed = value.trim()
  if (/^0x[0-9a-f]+$/i.test(trimmed)) return String(parseInt(trimmed, 16))
  return trimmed
}

async function enableWindows(port: number): Promise<void> {
  await execFileAsync('reg', [
    'add',
    WIN_INTERNET_SETTINGS,
    '/v',
    'ProxyEnable',
    '/t',
    'REG_DWORD',
    '/d',
    '1',
    '/f'
  ])
  await execFileAsync('reg', [
    'add',
    WIN_INTERNET_SETTINGS,
    '/v',
    'ProxyServer',
    '/t',
    'REG_SZ',
    '/d',
    `${PROXY_HOST}:${port}`,
    '/f'
  ])
}

// --- Linux (GNOME, best-effort) --------------------------------------------

async function enableLinux(port: number): Promise<void> {
  await execFileAsync('gsettings', ['set', 'org.gnome.system.proxy', 'mode', 'manual'])
  for (const scheme of ['http', 'https']) {
    await execFileAsync('gsettings', [
      'set',
      `org.gnome.system.proxy.${scheme}`,
      'host',
      PROXY_HOST
    ])
    await execFileAsync('gsettings', [
      'set',
      `org.gnome.system.proxy.${scheme}`,
      'port',
      String(port)
    ])
  }
}

async function readLinuxState(): Promise<LinuxProxyState | null> {
  try {
    const [mode, httpHost, httpPort, httpsHost, httpsPort] = await Promise.all([
      gsettingsGet('org.gnome.system.proxy', 'mode'),
      gsettingsGet('org.gnome.system.proxy.http', 'host'),
      gsettingsGet('org.gnome.system.proxy.http', 'port'),
      gsettingsGet('org.gnome.system.proxy.https', 'host'),
      gsettingsGet('org.gnome.system.proxy.https', 'port')
    ])
    return { mode, httpHost, httpPort, httpsHost, httpsPort }
  } catch (error) {
    console.warn('Failed to read original GNOME proxy settings:', describe(error))
    return null
  }
}

async function gsettingsGet(schema: string, key: string): Promise<string> {
  const { stdout } = await execFileAsync('gsettings', ['get', schema, key])
  return stdout.trim()
}

function linuxRestoreCommands(): ProxyCommand[] {
  if (!linuxOriginalState) {
    return [{ cmd: 'gsettings', args: ['set', 'org.gnome.system.proxy', 'mode', 'none'] }]
  }
  return [
    {
      cmd: 'gsettings',
      args: ['set', 'org.gnome.system.proxy.http', 'host', linuxOriginalState.httpHost]
    },
    {
      cmd: 'gsettings',
      args: ['set', 'org.gnome.system.proxy.http', 'port', linuxOriginalState.httpPort]
    },
    {
      cmd: 'gsettings',
      args: ['set', 'org.gnome.system.proxy.https', 'host', linuxOriginalState.httpsHost]
    },
    {
      cmd: 'gsettings',
      args: ['set', 'org.gnome.system.proxy.https', 'port', linuxOriginalState.httpsPort]
    },
    { cmd: 'gsettings', args: ['set', 'org.gnome.system.proxy', 'mode', linuxOriginalState.mode] }
  ]
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
