import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const promisifyCustom = Symbol.for('nodejs.util.promisify.custom')
const tempDirs: string[] = []

function makeTempCert(): string {
  const dir = mkdtempSync(join(tmpdir(), 'flow-capture-cert-installer-'))
  tempDirs.push(dir)
  const certPath = join(dir, 'flow-capture-ca.pem')
  writeFileSync(certPath, '-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n')
  return certPath
}

type ExecCall = { cmd: string; args: string[] }

async function loadInstaller(
  platform: NodeJS.Platform,
  impl: (cmd: string, args: string[]) => Promise<{ stdout: string }> = async () => ({
    stdout: ''
  })
): Promise<{
  module: typeof import('./cert-installer')
  execCalls: ExecCall[]
  showItemInFolder: ReturnType<typeof vi.fn>
}> {
  const execCalls: ExecCall[] = []
  const showItemInFolder = vi.fn()
  vi.resetModules()
  vi.doMock('os', () => ({
    default: { platform: () => platform, homedir: () => '/home/tester' },
    platform: () => platform,
    homedir: () => '/home/tester'
  }))
  vi.doMock('child_process', () => {
    const execFile = vi.fn()
    ;(execFile as unknown as Record<symbol, unknown>)[promisifyCustom] = (
      cmd: string,
      args: string[]
    ) => {
      execCalls.push({ cmd, args })
      return impl(cmd, args)
    }
    return { execFile }
  })
  vi.doMock('electron', () => ({ shell: { showItemInFolder } }))
  const module = await import('./cert-installer')
  return { module, execCalls, showItemInFolder }
}

describe('cert-installer', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('reports a missing certificate as a manual install without running commands', async () => {
    const { module, execCalls } = await loadInstaller('darwin')
    const result = await module.installCertificate(join(tmpdir(), 'does-not-exist.pem'))
    expect(result.installed).toBe(false)
    expect(result.manual).toBe(true)
    expect(result.message).toContain('not found')
    expect(execCalls).toEqual([])
  })

  it('installs into the macOS login keychain as a trusted root', async () => {
    const { module, execCalls } = await loadInstaller('darwin')
    const certPath = makeTempCert()
    const result = await module.installCertificate(certPath)
    expect(result).toMatchObject({ installed: true, manual: false, certPath })
    expect(execCalls).toEqual([
      {
        cmd: 'security',
        args: [
          'add-trusted-cert',
          '-r',
          'trustRoot',
          '-k',
          '/home/tester/Library/Keychains/login.keychain-db',
          certPath
        ]
      }
    ])
  })

  it('installs into the Windows current-user Root store', async () => {
    const { module, execCalls } = await loadInstaller('win32')
    const certPath = makeTempCert()
    const result = await module.installCertificate(certPath)
    expect(result).toMatchObject({ installed: true, manual: false, certPath })
    expect(execCalls).toEqual([{ cmd: 'certutil', args: ['-addstore', '-user', 'Root', certPath] }])
  })

  it('guides Linux users to a manual system-wide install without elevating', async () => {
    const { module, execCalls } = await loadInstaller('linux')
    const result = await module.installCertificate(makeTempCert())
    expect(result.installed).toBe(false)
    expect(result.manual).toBe(true)
    expect(result.message).toContain('update-ca-certificates')
    expect(execCalls).toEqual([])
  })

  it('falls back to manual install on unsupported platforms', async () => {
    const { module, execCalls } = await loadInstaller('freebsd')
    const result = await module.installCertificate(makeTempCert())
    expect(result.installed).toBe(false)
    expect(result.manual).toBe(true)
    expect(result.message).toContain('Unsupported platform')
    expect(execCalls).toEqual([])
  })

  it('converts a platform command failure into a manual result instead of throwing', async () => {
    const { module } = await loadInstaller('darwin', async () => {
      throw new Error('User canceled the authorization prompt')
    })
    const result = await module.installCertificate(makeTempCert())
    expect(result.installed).toBe(false)
    expect(result.manual).toBe(true)
    expect(result.message).toContain('Automatic install failed: User canceled')
  })

  it('reveals an existing certificate and ignores a missing one', async () => {
    const { module, showItemInFolder } = await loadInstaller('darwin')
    const certPath = makeTempCert()
    await module.revealCertificate(certPath)
    expect(showItemInFolder).toHaveBeenCalledWith(certPath)

    showItemInFolder.mockClear()
    await module.revealCertificate(join(tmpdir(), 'does-not-exist.pem'))
    expect(showItemInFolder).not.toHaveBeenCalled()
  })
})
