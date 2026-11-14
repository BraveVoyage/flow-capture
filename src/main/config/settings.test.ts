import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { MAX_BODY_PROCESSOR_SCRIPT_BYTES } from '../types/body-processor'

async function loadSettingsWithUserData(userData: string): Promise<typeof import('./settings')> {
  vi.resetModules()
  vi.doMock('electron', () => ({
    app: {
      getPath: (name: string) => {
        if (name !== 'userData') throw new Error(`unexpected path: ${name}`)
        return userData
      }
    }
  }))
  return import('./settings')
}

describe('settings', () => {
  let dir: string | null = null

  afterEach(() => {
    vi.restoreAllMocks()
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = null
  })

  it('defaults all capture routing and interception options off', async () => {
    dir = mkdtempSync(join(tmpdir(), 'settings-test-'))

    const settings = await loadSettingsWithUserData(dir)

    expect(settings.getSetting('captureLocalTraffic')).toBe(false)
    expect(settings.getSetting('localHttpsIntercept')).toBe(false)
    expect(settings.getSetting('allowLanAccess')).toBe(false)
    expect(settings.getSetting('lanHttpsIntercept')).toBe(false)
    expect(settings.getSetting('persistMediaBodies')).toBe(false)
    expect(settings.getSetting('maxLogDiskUsageMiB')).toBe(1024)
    expect(settings.getSetting('mediaPreviewMemoryLimitMiB')).toBe(5)
    expect(settings.getSetting('streamLargeMediaPreviews')).toBe(true)
    expect(settings.getSetting('mcpEnabled')).toBe(false)
    expect(settings.getSetting('mcpPort')).toBe(17888)
  })

  it('sanitizes invalid persisted values back to defaults', async () => {
    dir = mkdtempSync(join(tmpdir(), 'settings-test-'))
    writeFileSync(
      join(dir, 'settings.json'),
      JSON.stringify({
        port: '8888',
        localHttpsIntercept: 'yes',
        lanHttpsIntercept: 1,
        allowLanAccess: 1,
        captureLocalTraffic: 'yes',
        persistLogs: 'true',
        logRetentionDays: -5,
        persistMediaBodies: 'yes',
        maxLogDiskUsageMiB: 99,
        mediaPreviewMemoryLimitMiB: 25,
        streamLargeMediaPreviews: 'yes',
        mcpEnabled: 'yes',
        mcpPort: 0
      })
    )

    const settings = await loadSettingsWithUserData(dir)

    expect(settings.getSetting('port')).toBe(8888)
    expect(settings.getSetting('localHttpsIntercept')).toBe(false)
    expect(settings.getSetting('lanHttpsIntercept')).toBe(false)
    expect(settings.getSetting('allowLanAccess')).toBe(false)
    expect(settings.getSetting('captureLocalTraffic')).toBe(false)
    expect(settings.getSetting('persistLogs')).toBe(false)
    expect(settings.getSetting('logRetentionDays')).toBe(7)
    expect(settings.getSetting('persistMediaBodies')).toBe(false)
    expect(settings.getSetting('maxLogDiskUsageMiB')).toBe(1024)
    expect(settings.getSetting('mediaPreviewMemoryLimitMiB')).toBe(5)
    expect(settings.getSetting('streamLargeMediaPreviews')).toBe(true)
    expect(settings.getSetting('mcpEnabled')).toBe(false)
    expect(settings.getSetting('mcpPort')).toBe(17888)
  })

  it('keeps valid persisted scalar settings', async () => {
    dir = mkdtempSync(join(tmpdir(), 'settings-test-'))
    writeFileSync(
      join(dir, 'settings.json'),
      JSON.stringify({
        port: 9999,
        localHttpsIntercept: false,
        lanHttpsIntercept: true,
        allowLanAccess: true,
        captureLocalTraffic: false,
        persistLogs: false,
        logRetentionDays: 30,
        persistMediaBodies: true,
        maxLogDiskUsageMiB: 2048,
        mediaPreviewMemoryLimitMiB: 50,
        streamLargeMediaPreviews: false,
        mcpEnabled: true,
        mcpPort: 19000
      })
    )

    const settings = await loadSettingsWithUserData(dir)

    expect(settings.getSetting('port')).toBe(9999)
    expect(settings.getSetting('localHttpsIntercept')).toBe(false)
    expect(settings.getSetting('lanHttpsIntercept')).toBe(true)
    expect(settings.getSetting('allowLanAccess')).toBe(true)
    expect(settings.getSetting('captureLocalTraffic')).toBe(false)
    expect(settings.getSetting('persistLogs')).toBe(false)
    expect(settings.getSetting('logRetentionDays')).toBe(30)
    expect(settings.getSetting('persistMediaBodies')).toBe(true)
    expect(settings.getSetting('maxLogDiskUsageMiB')).toBe(2048)
    expect(settings.getSetting('mediaPreviewMemoryLimitMiB')).toBe(50)
    expect(settings.getSetting('streamLargeMediaPreviews')).toBe(false)
    expect(settings.getSetting('mcpEnabled')).toBe(true)
    expect(settings.getSetting('mcpPort')).toBe(19000)
  })

  it('persists media body and disk quota settings', async () => {
    dir = mkdtempSync(join(tmpdir(), 'settings-test-'))
    const settings = await loadSettingsWithUserData(dir)

    settings.setSetting('persistMediaBodies', true)
    settings.setSetting('maxLogDiskUsageMiB', 512)
    settings.setSetting('mediaPreviewMemoryLimitMiB', 20)
    settings.setSetting('streamLargeMediaPreviews', false)

    const persisted = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
    expect(persisted).toMatchObject({
      persistMediaBodies: true,
      maxLogDiskUsageMiB: 512,
      mediaPreviewMemoryLimitMiB: 20,
      streamLargeMediaPreviews: false
    })
  })

  it('defaults the body processor to disabled with no rules', async () => {
    dir = mkdtempSync(join(tmpdir(), 'settings-test-'))

    const settings = await loadSettingsWithUserData(dir)

    expect(settings.getBodyProcessorConfig()).toEqual({
      enabled: false,
      rules: [],
      revision: 0
    })
  })

  it('migrates valid legacy scripts into one all-domain rule', async () => {
    dir = mkdtempSync(join(tmpdir(), 'settings-test-'))
    writeFileSync(
      join(dir, 'settings.json'),
      JSON.stringify({
        bodyProcessorEnabled: true,
        bodyProcessorRequestScript: 'return context.body',
        bodyProcessorResponseScript: 'x'.repeat(MAX_BODY_PROCESSOR_SCRIPT_BYTES + 1),
        bodyProcessorRevision: -1
      })
    )

    const settings = await loadSettingsWithUserData(dir)

    expect(settings.getBodyProcessorConfig()).toEqual({
      enabled: true,
      rules: [
        {
          id: 'migrated-processor',
          name: 'Migrated Processor',
          enabled: true,
          matcher: { type: 'regex', value: '.*' },
          scripts: {
            httpRequest: 'return context.body',
            httpResponse: '',
            websocketSent: '',
            websocketReceived: ''
          }
        }
      ],
      revision: 0
    })
  })

  it('keeps valid rules and drops a malformed rules array', async () => {
    dir = mkdtempSync(join(tmpdir(), 'settings-test-'))
    const validRule = {
      id: 'rule-1',
      name: 'Example',
      enabled: true,
      matcher: { type: 'exact', value: 'example.com' },
      scripts: {
        httpRequest: 'return context.body',
        httpResponse: '',
        websocketSent: '',
        websocketReceived: ''
      }
    }
    writeFileSync(
      join(dir, 'settings.json'),
      JSON.stringify({ bodyProcessorEnabled: true, bodyProcessorRules: [validRule] })
    )

    let settings = await loadSettingsWithUserData(dir)
    expect(settings.getBodyProcessorConfig().rules).toEqual([validRule])

    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ bodyProcessorRules: [{ id: 1 }] }))
    settings = await loadSettingsWithUserData(dir)
    expect(settings.getBodyProcessorConfig().rules).toEqual([])
  })

  it('persists the body processor configuration and increments its revision', async () => {
    dir = mkdtempSync(join(tmpdir(), 'settings-test-'))
    const settings = await loadSettingsWithUserData(dir)
    const rule = {
      id: 'rule-1',
      name: 'Example',
      enabled: true,
      matcher: { type: 'regex' as const, value: '(^|\\.)example\\.com$' },
      scripts: {
        httpRequest: 'return context.body',
        httpResponse: 'return { body: context.body }',
        websocketSent: '',
        websocketReceived: ''
      }
    }

    expect(settings.setBodyProcessorConfig({ enabled: true, rules: [rule] })).toEqual({
      enabled: true,
      rules: [rule],
      revision: 1
    })

    const persisted = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
    expect(persisted).toMatchObject({
      bodyProcessorEnabled: true,
      bodyProcessorRules: [rule],
      bodyProcessorRevision: 1
    })
    expect(persisted).not.toHaveProperty('bodyProcessorRequestScript')
    expect(persisted).not.toHaveProperty('bodyProcessorResponseScript')
  })

  it('migrates the legacy global HTTPS setting to both scoped settings', async () => {
    dir = mkdtempSync(join(tmpdir(), 'settings-test-'))
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ httpsIntercept: true }))

    const settings = await loadSettingsWithUserData(dir)

    expect(settings.getSetting('localHttpsIntercept')).toBe(true)
    expect(settings.getSetting('lanHttpsIntercept')).toBe(true)
  })

  it('writes settings atomically without leaving a temp file behind', async () => {
    dir = mkdtempSync(join(tmpdir(), 'settings-test-'))
    const settings = await loadSettingsWithUserData(dir)

    settings.setSetting('port', 9999)

    expect(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))).toMatchObject({
      port: 9999
    })
    expect(existsSync(join(dir, 'settings.json.tmp'))).toBe(false)
  })

  it('keeps the in-memory value and does not throw when the write fails', async () => {
    dir = mkdtempSync(join(tmpdir(), 'settings-test-'))
    const settings = await loadSettingsWithUserData(dir)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    rmSync(dir, { recursive: true, force: true })

    settings.setSetting('port', 9999)

    expect(settings.getSetting('port')).toBe(9999)
    expect(warn).toHaveBeenCalledWith('Failed to persist settings:', expect.anything())
  })
})
