import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { McpManager } from './server'
import { McpCredentialStore } from './auth'
import type { CaptureQueryService } from './capture-query'
import type { getSetting } from '../config/settings'

let directory: string
let manager: McpManager
let credentials: McpCredentialStore

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'flow-mcp-stdio-'))
  const port = await freePort()
  const settings = { mcpEnabled: false, mcpPort: port }
  credentials = new McpCredentialStore(join(directory, 'credentials.json'))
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
    })
  })
  await manager.setPort(port)
  await manager.setEnabled(true)
})

afterEach(async () => {
  await manager.dispose()
  await rm(directory, { recursive: true, force: true })
})

describe('MCP stdio bridge', () => {
  it('runs the real bridge through initialize, tools/list, and tools/call', async () => {
    const transport = new StdioClientTransport({
      command:
        process.env.MCP_STDIO_COMMAND ?? join(process.cwd(), 'node_modules', '.bin', 'vite-node'),
      args: process.env.MCP_STDIO_ARGS ? [process.env.MCP_STDIO_ARGS] : ['src/main/mcp/stdio.ts'],
      cwd: process.cwd(),
      env: {
        ...process.env,
        ...(process.env.MCP_STDIO_COMMAND ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        FLOW_CAPTURE_MCP_URL: manager.getStatus().endpoint,
        FLOW_CAPTURE_MCP_TOKEN: await credentials.getToken()
      } as Record<string, string>
    })
    const client = new Client({ name: 'stdio-test', version: '1.0.0' })
    try {
      await client.connect(transport)
      const tools = await client.listTools()
      expect(tools.tools).toHaveLength(6)
      const result = await client.callTool({ name: 'search_packets', arguments: {} })
      expect(result.isError).not.toBe(true)
      expect(result.structuredContent).toMatchObject({ source: 'live', complete: true })
    } finally {
      await client.close()
    }
  }, 30_000)
})

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No test port')
  const port = address.port
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}
