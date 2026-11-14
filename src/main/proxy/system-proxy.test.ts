import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const promisifyCustom = Symbol.for('nodejs.util.promisify.custom')
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'flow-capture-system-proxy-'))
  tempDirs.push(dir)
  return dir
}

type ExecCall = { cmd: string; args: string[] }

async function loadSystemProxy(
  platform: NodeJS.Platform,
  impl: (cmd: string, args: string[]) => Promise<{ stdout: string; stderr?: string }>
): Promise<{
  module: typeof import('./system-proxy')
  asyncCalls: ExecCall[]
  syncCalls: ExecCall[]
}> {
  const asyncCalls: ExecCall[] = []
  const syncCalls: ExecCall[] = []
  vi.resetModules()
  vi.doMock('os', () => ({ default: { platform: () => platform }, platform: () => platform }))
  vi.doMock('child_process', () => {
    const execFile = vi.fn()
    ;(execFile as unknown as Record<symbol, unknown>)[promisifyCustom] = (
      cmd: string,
      args: string[]
    ) => {
      asyncCalls.push({ cmd, args })
      return impl(cmd, args)
    }
    const execFileSync = vi.fn((cmd: string, args: string[]) => {
      syncCalls.push({ cmd, args })
      return Buffer.from('')
    })
    return { execFile, execFileSync }
  })
  const module = await import('./system-proxy')
  return { module, asyncCalls, syncCalls }
}

describe('system-proxy restore', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('restores the original macOS per-service HTTP and HTTPS proxy state', async () => {
    const { module, asyncCalls } = await loadSystemProxy('darwin', async (_cmd, args) => {
      if (args[0] === '-listallnetworkservices') {
        return { stdout: 'An asterisk (*) denotes that a network service is disabled.\nWi-Fi\n' }
      }
      if (args[0] === '-getwebproxy') {
        return { stdout: 'Enabled: Yes\nServer: corp.proxy\nPort: 8080\n' }
      }
      if (args[0] === '-getsecurewebproxy') {
        return { stdout: 'Enabled: No\nServer: secure.proxy\nPort: 8443\n' }
      }
      return { stdout: '' }
    })

    await module.enableSystemProxy(8888)
    await module.disableSystemProxy()

    expect(asyncCalls).toContainEqual({
      cmd: 'networksetup',
      args: ['-setwebproxy', 'Wi-Fi', '127.0.0.1', '8888']
    })
    expect(asyncCalls).toContainEqual({
      cmd: 'networksetup',
      args: ['-setsecurewebproxy', 'Wi-Fi', '127.0.0.1', '8888']
    })
    expect(asyncCalls).toContainEqual({
      cmd: 'networksetup',
      args: ['-setwebproxy', 'Wi-Fi', 'corp.proxy', '8080']
    })
    expect(asyncCalls).toContainEqual({
      cmd: 'networksetup',
      args: ['-setwebproxystate', 'Wi-Fi', 'on']
    })
    expect(asyncCalls).toContainEqual({
      cmd: 'networksetup',
      args: ['-setsecurewebproxy', 'Wi-Fi', 'secure.proxy', '8443']
    })
    expect(asyncCalls).toContainEqual({
      cmd: 'networksetup',
      args: ['-setsecurewebproxystate', 'Wi-Fi', 'off']
    })
  })

  it('restores the original Windows proxy registry values', async () => {
    const { module, asyncCalls } = await loadSystemProxy('win32', async (_cmd, args) => {
      if (args[0] === 'query' && args[3] === 'ProxyEnable') {
        return { stdout: 'ProxyEnable    REG_DWORD    0x1\n' }
      }
      if (args[0] === 'query' && args[3] === 'ProxyServer') {
        return { stdout: 'ProxyServer    REG_SZ    old.proxy:3128\n' }
      }
      return { stdout: '' }
    })

    await module.enableSystemProxy(8888)
    await module.disableSystemProxy()

    expect(asyncCalls).toContainEqual({
      cmd: 'reg',
      args: [
        'add',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
        '/v',
        'ProxyEnable',
        '/t',
        'REG_DWORD',
        '/d',
        '1',
        '/f'
      ]
    })
    expect(asyncCalls).toContainEqual({
      cmd: 'reg',
      args: [
        'add',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
        '/v',
        'ProxyServer',
        '/t',
        'REG_SZ',
        '/d',
        'old.proxy:3128',
        '/f'
      ]
    })
  })

  it('deletes ProxyServer when Windows had no proxy keys before enabling', async () => {
    const { module, asyncCalls } = await loadSystemProxy('win32', async (_cmd, args) => {
      if (args[0] === 'query') throw new Error('missing value')
      return { stdout: '' }
    })

    await module.enableSystemProxy(8888)
    await module.disableSystemProxy()

    expect(asyncCalls).toContainEqual({
      cmd: 'reg',
      args: [
        'add',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
        '/v',
        'ProxyEnable',
        '/t',
        'REG_DWORD',
        '/d',
        '0',
        '/f'
      ]
    })
    expect(asyncCalls).toContainEqual({
      cmd: 'reg',
      args: [
        'delete',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
        '/v',
        'ProxyServer',
        '/f'
      ]
    })
  })

  it('persists a private recovery snapshot before enabling the Windows proxy', async () => {
    const userDataDir = makeTempDir()
    const recoveryFile = join(userDataDir, 'system-proxy-restore.json')
    const { module } = await loadSystemProxy('win32', async (_cmd, args) => {
      if (args[0] === 'query' && args[3] === 'ProxyEnable') {
        return { stdout: 'ProxyEnable    REG_DWORD    0x0\n' }
      }
      if (args[0] === 'query' && args[3] === 'ProxyServer') {
        return { stdout: 'ProxyServer    REG_SZ    old.proxy:3128\n' }
      }
      return { stdout: '' }
    })

    await module.recoverSystemProxy(userDataDir)
    await module.enableSystemProxy(8888)

    const recovery = JSON.parse(readFileSync(recoveryFile, 'utf8'))
    expect(recovery).toMatchObject({
      version: 1,
      platform: 'win32',
      port: 8888,
      windowsOriginalState: { proxyEnable: '0x0', proxyServer: 'old.proxy:3128' }
    })
    expect(statSync(recoveryFile).mode & 0o777).toBe(0o600)
    expect(existsSync(`${recoveryFile}.tmp`)).toBe(false)
  })

  it('keeps recovery state when crash recovery only partially restores the proxy', async () => {
    const userDataDir = makeTempDir()
    const recoveryFile = join(userDataDir, 'system-proxy-restore.json')
    const first = await loadSystemProxy('win32', async (_cmd, args) => {
      if (args[0] === 'query' && args[3] === 'ProxyEnable') {
        return { stdout: 'ProxyEnable    REG_DWORD    0x0\n' }
      }
      if (args[0] === 'query' && args[3] === 'ProxyServer') {
        return { stdout: 'ProxyServer    REG_SZ    old.proxy:3128\n' }
      }
      return { stdout: '' }
    })
    await first.module.recoverSystemProxy(userDataDir)
    await first.module.enableSystemProxy(8888)

    const recovered = await loadSystemProxy('win32', async (_cmd, args) => {
      if (args[0] === 'query' && args[3] === 'ProxyEnable') {
        return { stdout: 'ProxyEnable    REG_DWORD    0x1\n' }
      }
      if (args[0] === 'query' && args[3] === 'ProxyServer') {
        return { stdout: 'ProxyServer    REG_SZ    127.0.0.1:8888\n' }
      }
      if (args[0] === 'add' && args.includes('ProxyEnable') && args.includes('0')) {
        throw new Error('restore failed')
      }
      return { stdout: '' }
    })

    await recovered.module.recoverSystemProxy(userDataDir)

    expect(existsSync(recoveryFile)).toBe(true)
    expect(recovered.asyncCalls).toContainEqual({
      cmd: 'reg',
      args: expect.arrayContaining(['add', 'ProxyServer', 'old.proxy:3128'])
    })
  })

  it('continues recovery from a field-level partial restore instead of discarding the snapshot', async () => {
    const userDataDir = makeTempDir()
    const recoveryFile = join(userDataDir, 'system-proxy-restore.json')
    const first = await loadSystemProxy('win32', async (_cmd, args) => {
      if (args[0] === 'query' && args[3] === 'ProxyEnable') {
        return { stdout: 'ProxyEnable    REG_DWORD    0x0\n' }
      }
      if (args[0] === 'query' && args[3] === 'ProxyServer') {
        return { stdout: 'ProxyServer    REG_SZ    old.proxy:3128\n' }
      }
      return { stdout: '' }
    })
    await first.module.recoverSystemProxy(userDataDir)
    await first.module.enableSystemProxy(8888)

    const recovered = await loadSystemProxy('win32', async (_cmd, args) => {
      if (args[0] === 'query' && args[3] === 'ProxyEnable') {
        return { stdout: 'ProxyEnable    REG_DWORD    0x0\n' }
      }
      if (args[0] === 'query' && args[3] === 'ProxyServer') {
        return { stdout: 'ProxyServer    REG_SZ    127.0.0.1:8888\n' }
      }
      return { stdout: '' }
    })

    await recovered.module.recoverSystemProxy(userDataDir)

    expect(recovered.asyncCalls).toContainEqual({
      cmd: 'reg',
      args: expect.arrayContaining(['add', 'ProxyServer', 'old.proxy:3128'])
    })
    expect(existsSync(recoveryFile)).toBe(false)
  })

  it('keeps rollback ownership when current proxy state cannot be read', async () => {
    const userDataDir = makeTempDir()
    const recoveryFile = join(userDataDir, 'system-proxy-restore.json')
    const first = await loadSystemProxy('win32', async (_cmd, args) => {
      if (args[0] === 'query' && args[3] === 'ProxyEnable') {
        return { stdout: 'ProxyEnable    REG_DWORD    0x0\n' }
      }
      if (args[0] === 'query' && args[3] === 'ProxyServer') {
        return { stdout: 'ProxyServer    REG_SZ    old.proxy:3128\n' }
      }
      return { stdout: '' }
    })
    await first.module.recoverSystemProxy(userDataDir)
    await first.module.enableSystemProxy(8888)

    const recovered = await loadSystemProxy('win32', async (_cmd, args) => {
      if (args[0] === 'query') throw new Error('registry unavailable')
      return { stdout: '' }
    })

    await recovered.module.recoverSystemProxy(userDataDir)

    expect(recovered.asyncCalls).toContainEqual({
      cmd: 'reg',
      args: expect.arrayContaining(['add', 'ProxyServer', 'old.proxy:3128'])
    })
    expect(existsSync(recoveryFile)).toBe(false)
  })

  it('does not overwrite the original snapshot when re-enable rollback fails', async () => {
    const userDataDir = makeTempDir()
    const recoveryFile = join(userDataDir, 'system-proxy-restore.json')
    let failRestore = false
    const { module, asyncCalls } = await loadSystemProxy('win32', async (_cmd, args) => {
      if (args[0] === 'query' && args[3] === 'ProxyEnable') {
        return { stdout: 'ProxyEnable    REG_DWORD    0x0\n' }
      }
      if (args[0] === 'query' && args[3] === 'ProxyServer') {
        return { stdout: 'ProxyServer    REG_SZ    old.proxy:3128\n' }
      }
      if (failRestore && args[0] === 'add' && args.includes('ProxyEnable') && args.includes('0')) {
        throw new Error('restore failed')
      }
      return { stdout: '' }
    })
    await module.recoverSystemProxy(userDataDir)
    await module.enableSystemProxy(8888)

    failRestore = true
    await module.enableSystemProxy(9999)

    expect(JSON.parse(readFileSync(recoveryFile, 'utf8'))).toMatchObject({
      port: 8888,
      windowsOriginalState: { proxyEnable: '0x0', proxyServer: 'old.proxy:3128' }
    })
    expect(
      asyncCalls.some(
        ({ args }) =>
          args[0] === 'add' && args.includes('ProxyServer') && args.includes('127.0.0.1:9999')
      )
    ).toBe(false)
  })

  it('does not overwrite a proxy changed by the user after a crash', async () => {
    const userDataDir = makeTempDir()
    const recoveryFile = join(userDataDir, 'system-proxy-restore.json')
    const first = await loadSystemProxy('win32', async (_cmd, args) => {
      if (args[0] === 'query' && args[3] === 'ProxyEnable') {
        return { stdout: 'ProxyEnable    REG_DWORD    0x0\n' }
      }
      if (args[0] === 'query' && args[3] === 'ProxyServer') {
        return { stdout: 'ProxyServer    REG_SZ    old.proxy:3128\n' }
      }
      return { stdout: '' }
    })
    await first.module.recoverSystemProxy(userDataDir)
    await first.module.enableSystemProxy(8888)

    const recovered = await loadSystemProxy('win32', async (_cmd, args) => {
      if (args[0] === 'query' && args[3] === 'ProxyEnable') {
        return { stdout: 'ProxyEnable    REG_DWORD    0x1\n' }
      }
      if (args[0] === 'query' && args[3] === 'ProxyServer') {
        return { stdout: 'ProxyServer    REG_SZ    user.proxy:9000\n' }
      }
      return { stdout: '' }
    })

    await recovered.module.recoverSystemProxy(userDataDir)

    expect(existsSync(recoveryFile)).toBe(false)
    expect(recovered.asyncCalls.some(({ args }) => args[0] === 'add' || args[0] === 'delete')).toBe(
      false
    )
  })

  it('uses the same saved Linux state for synchronous crash-time restore', async () => {
    const { module, syncCalls } = await loadSystemProxy('linux', async (_cmd, args) => {
      if (args[0] === 'get' && args[1] === 'org.gnome.system.proxy' && args[2] === 'mode') {
        return { stdout: "'auto'\n" }
      }
      if (args[0] === 'get' && args[1] === 'org.gnome.system.proxy.http' && args[2] === 'host') {
        return { stdout: "'old-http'\n" }
      }
      if (args[0] === 'get' && args[1] === 'org.gnome.system.proxy.http' && args[2] === 'port') {
        return { stdout: '8080\n' }
      }
      if (args[0] === 'get' && args[1] === 'org.gnome.system.proxy.https' && args[2] === 'host') {
        return { stdout: "'old-https'\n" }
      }
      if (args[0] === 'get' && args[1] === 'org.gnome.system.proxy.https' && args[2] === 'port') {
        return { stdout: '8443\n' }
      }
      return { stdout: '' }
    })

    await module.enableSystemProxy(8888)
    module.disableSystemProxySync()

    expect(syncCalls).toContainEqual({
      cmd: 'gsettings',
      args: ['set', 'org.gnome.system.proxy.http', 'host', "'old-http'"]
    })
    expect(syncCalls).toContainEqual({
      cmd: 'gsettings',
      args: ['set', 'org.gnome.system.proxy.https', 'port', '8443']
    })
    expect(syncCalls).toContainEqual({
      cmd: 'gsettings',
      args: ['set', 'org.gnome.system.proxy', 'mode', "'auto'"]
    })
  })
})
