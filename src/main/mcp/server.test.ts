import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { request } from 'node:http'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { McpManager } from './server'
import { McpCredentialStore } from './auth'
import type { CaptureQueryService } from './capture-query'
import type { getSetting } from '../config/settings'

let directory: string
let manager: McpManager
let credentials: McpCredentialStore
let port: number
let settings: { mcpEnabled: boolean; mcpPort: number }

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'flow-mcp-server-'))
  port = await freePort()
  settings = { mcpEnabled: false, mcpPort: port }
  credentials = new McpCredentialStore(join(directory, 'mcp-credentials.json'))
  const query = {
    searchPackets: vi.fn().mockResolvedValue({
      source: 'live',
      generation: 0,
      packets: [],
      complete: true
    })
  } as unknown as CaptureQueryService
  manager = new McpManager({
    query,
    credentials,
    readSetting: ((key: keyof typeof settings) => settings[key]) as typeof getSetting,
    writeSetting: vi.fn((key, value) => {
      if (key === 'mcpEnabled' || key === 'mcpPort') settings[key] = value as never
    }),
    executablePath: '/Applications/Flow Capture.app/Contents/MacOS/Flow Capture',
    stdioPath: '/Applications/Flow Capture.app/Contents/Resources/app.asar/out/main/mcp-stdio.js'
  })
  await manager.setPort(port)
})

afterEach(async () => {
  await manager.dispose()
  await rm(directory, { recursive: true, force: true })
})

describe('MCP HTTP transport', () => {
  it('serves real initialize, tools/list, and tools/call requests', async () => {
    await manager.setEnabled(true)
    const client = await connect(await token())
    const tools = await client.listTools()
    expect(tools.tools.map((tool) => tool.name)).toEqual([
      'get_capture_status',
      'list_capture_sessions',
      'search_packets',
      'get_packet',
      'read_packet_body',
      'get_websocket_messages'
    ])
    const result = await client.callTool({ name: 'search_packets', arguments: { limit: 1 } })
    expect(result.isError).not.toBe(true)
    expect(result.structuredContent).toMatchObject({ source: 'live', complete: true })
    await client.close()
    await expect(manager.testConnection()).resolves.toEqual({ toolCount: 6 })
  })

  it('requires bearer auth and rejects untrusted Host, Origin, paths, and query tokens', async () => {
    await manager.setEnabled(true)
    const endpoint = manager.getStatus().endpoint
    expect((await fetch(endpoint, { method: 'POST' })).status).toBe(401)
    expect(
      (
        await fetch(`${endpoint}?token=${await token()}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${await token()}` }
        })
      ).status
    ).toBe(404)
    expect(
      (
        await fetch(endpoint, {
          method: 'POST',
          headers: { authorization: `Bearer ${await token()}`, origin: 'https://attacker.example' }
        })
      ).status
    ).toBe(403)
    expect(
      await rawStatus(endpoint, {
        authorization: `Bearer ${await token()}`,
        host: 'attacker.example'
      })
    ).toBe(403)
  })

  it('rotates credentials and keeps the token in a private credential file', async () => {
    await manager.setEnabled(true)
    const previous = await token()
    const mode = (await stat(join(directory, 'mcp-credentials.json'))).mode & 0o777
    if (process.platform !== 'win32') expect(mode).toBe(0o600)
    expect(JSON.parse(await readFile(join(directory, 'mcp-credentials.json'), 'utf8')).token).toBe(
      previous
    )

    const client = await connect(previous)
    await manager.rotateToken()
    const rotated = await token()
    expect(rotated).not.toBe(previous)
    await expect(client.listTools()).rejects.toThrow()
    await client.close()
    const next = await connect(rotated)
    await expect(next.listTools()).resolves.toMatchObject({ tools: expect.any(Array) })
    await next.close()
  })

  it('reports a port conflict without silently selecting another port', async () => {
    const occupied = createServer()
    await new Promise<void>((resolve) => occupied.listen(port, '127.0.0.1', resolve))
    try {
      const status = await manager.setEnabled(true)
      expect(status).toMatchObject({ enabled: true, running: false, port })
      expect(status.error).toContain('already in use')
    } finally {
      await new Promise<void>((resolve) => occupied.close(() => resolve()))
    }
  })

  it('generates HTTP and packaged stdio configurations', async () => {
    await manager.setEnabled(true)
    const http = JSON.parse(await manager.getConnectionConfig('http'))
    expect(http.mcpServers['flow-capture'].headers.Authorization).toBe(`Bearer ${await token()}`)
    const stdio = JSON.parse(await manager.getConnectionConfig('stdio'))
    expect(stdio.mcpServers['flow-capture']).toMatchObject({
      command: '/Applications/Flow Capture.app/Contents/MacOS/Flow Capture',
      env: { ELECTRON_RUN_AS_NODE: '1', FLOW_CAPTURE_MCP_TOKEN: await token() }
    })
    expect(stdio.mcpServers['flow-capture'].args[0]).toContain('app.asar')
  })
})

async function token(): Promise<string> {
  return credentials.getToken()
}

async function connect(accessToken: string): Promise<Client> {
  const client = new Client({ name: 'mcp-test', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(manager.getStatus().endpoint), {
    requestInit: { headers: { Authorization: `Bearer ${accessToken}` } }
  })
  await client.connect(transport)
  return client
}

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No test port')
  const value = address.port
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return value
}

async function rawStatus(endpoint: string, headers: Record<string, string>): Promise<number> {
  return await new Promise((resolve, reject) => {
    const req = request(endpoint, { method: 'POST', headers }, (response) => {
      response.resume()
      response.once('end', () => resolve(response.statusCode ?? 0))
    })
    req.once('error', reject)
    req.end('{}')
  })
}
