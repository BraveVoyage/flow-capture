import { app } from 'electron'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import {
  localhostHostValidation,
  localhostOriginValidation,
  NodeStreamableHTTPServerTransport
} from '@modelcontextprotocol/node'
import { getSetting, setSetting } from '../config/settings'
import { MCP_SERVER_VERSION, type McpStatus, type McpTransport } from '../types/mcp'
import { McpCredentialStore } from './auth'
import { captureQueryService, type CaptureQueryService } from './capture-query'
import { createFlowCaptureMcpServer } from './tools'

const MAX_CONCURRENT_REQUESTS = 16
const MAX_REQUEST_BODY_BYTES = 64 * 1024

interface McpManagerDependencies {
  query?: CaptureQueryService
  credentials?: McpCredentialStore
  readSetting?: typeof getSetting
  writeSetting?: typeof setSetting
  executablePath?: string
  stdioPath?: string
}

export class McpManager {
  private readonly query: CaptureQueryService
  private credentials?: McpCredentialStore
  private readonly readSetting: typeof getSetting
  private readonly writeSetting: typeof setSetting
  private readonly executablePath: string
  private readonly stdioPath: string
  private server: Server | null = null
  private running = false
  private error: string | undefined
  private activeRequests = 0
  private transition: Promise<unknown> = Promise.resolve()
  private disposed = false

  constructor(deps: McpManagerDependencies = {}) {
    this.query = deps.query ?? captureQueryService
    this.credentials = deps.credentials
    this.readSetting = deps.readSetting ?? getSetting
    this.writeSetting = deps.writeSetting ?? setSetting
    this.executablePath = deps.executablePath ?? process.execPath
    this.stdioPath = deps.stdioPath ?? join(__dirname, 'mcp-stdio.js')
  }

  private getCredentials(): McpCredentialStore {
    this.credentials ??= new McpCredentialStore(
      join(app.getPath('userData'), 'mcp-credentials.json')
    )
    return this.credentials
  }

  getStatus(): McpStatus {
    const port = this.readSetting('mcpPort')
    return {
      enabled: this.readSetting('mcpEnabled'),
      running: this.running,
      port,
      endpoint: endpointFor(port),
      error: this.error
    }
  }

  initialize(): Promise<McpStatus> {
    return this.serialize(async () => {
      if (this.readSetting('mcpEnabled')) await this.start()
      return this.getStatus()
    })
  }

  setEnabled(enabled: boolean): Promise<McpStatus> {
    return this.serialize(async () => {
      this.writeSetting('mcpEnabled', enabled)
      if (enabled) await this.start()
      else await this.stop()
      return this.getStatus()
    })
  }

  setPort(port: number): Promise<McpStatus> {
    return this.serialize(async () => {
      await this.stop()
      this.writeSetting('mcpPort', port)
      this.error = undefined
      if (this.readSetting('mcpEnabled')) await this.start()
      return this.getStatus()
    })
  }

  async rotateToken(): Promise<void> {
    await this.getCredentials().rotateToken()
  }

  async getConnectionConfig(transport: McpTransport): Promise<string> {
    if (!this.running)
      throw new Error('MCP is not running. Enable it before copying a client configuration.')
    const endpoint = this.getStatus().endpoint
    const token = await this.getCredentials().getToken()
    const config =
      transport === 'http'
        ? {
            mcpServers: {
              'flow-capture': {
                type: 'http',
                url: endpoint,
                headers: { Authorization: `Bearer ${token}` }
              }
            }
          }
        : {
            mcpServers: {
              'flow-capture': {
                command: this.executablePath,
                args: [this.stdioPath],
                env: {
                  ELECTRON_RUN_AS_NODE: '1',
                  FLOW_CAPTURE_MCP_URL: endpoint,
                  FLOW_CAPTURE_MCP_TOKEN: token
                }
              }
            }
          }
    return JSON.stringify(config, null, 2)
  }

  async testConnection(): Promise<{ toolCount: number }> {
    if (!this.running) throw new Error('MCP is not running.')
    const client = new Client({ name: 'flow-capture-self-test', version: MCP_SERVER_VERSION })
    const token = await this.getCredentials().getToken()
    const transport = new StreamableHTTPClientTransport(new URL(this.getStatus().endpoint), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } }
    })
    try {
      await withTimeout(client.connect(transport), 5000)
      const tools = await withTimeout(client.listTools(), 5000)
      return { toolCount: tools.tools.length }
    } finally {
      await client.close().catch(() => undefined)
    }
  }

  dispose(): Promise<void> {
    return this.serialize(async () => {
      this.disposed = true
      await this.stop()
    })
  }

  private async start(): Promise<void> {
    if (this.running || this.disposed) return
    this.error = undefined
    const port = this.readSetting('mcpPort')
    const validateHost = localhostHostValidation()
    const validateOrigin = localhostOriginValidation()
    const server = createServer((request, response) => {
      void this.handleRequest(request, response, validateHost, validateOrigin)
    })
    server.requestTimeout = 35_000
    server.headersTimeout = 10_000
    server.keepAliveTimeout = 5_000
    this.server = server
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => reject(error)
        server.once('error', onError)
        server.listen(port, '127.0.0.1', () => {
          server.off('error', onError)
          resolve()
        })
      })
      this.running = true
      server.on('error', (error) => {
        this.error = sanitizeError(error)
        this.running = false
      })
    } catch (error) {
      this.server = null
      this.running = false
      this.error = sanitizeError(error)
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }

  private async stop(): Promise<void> {
    const server = this.server
    this.server = null
    this.running = false
    if (!server) return
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  private async handleRequest(
    request: Parameters<ReturnType<typeof localhostHostValidation>>[0],
    response: Parameters<ReturnType<typeof localhostHostValidation>>[1],
    validateHost: ReturnType<typeof localhostHostValidation>,
    validateOrigin: ReturnType<typeof localhostOriginValidation>
  ): Promise<void> {
    if (!validateHost(request, response) || !validateOrigin(request, response)) return
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    if (request.url !== '/mcp') {
      sendJson(response, 404, { error: 'Not found' })
      return
    }
    if (!(await this.getCredentials().verify(request.headers.authorization))) {
      response.setHeader('WWW-Authenticate', 'Bearer realm="flow-capture"')
      sendJson(response, 401, { error: 'Unauthorized' })
      return
    }
    if (this.activeRequests >= MAX_CONCURRENT_REQUESTS) {
      sendJson(response, 503, { error: 'MCP server is busy' })
      return
    }

    this.activeRequests++
    const mcpServer = createFlowCaptureMcpServer(this.query, this.getStatus().endpoint)
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      maxRequestBodySize: MAX_REQUEST_BODY_BYTES
    })
    try {
      await mcpServer.connect(transport)
      await transport.handleRequest(request, response)
    } catch (error) {
      if (!response.headersSent) sendJson(response, 500, { error: 'MCP request failed' })
      else response.end()
      console.warn('MCP request failed:', error)
    } finally {
      this.activeRequests--
      await transport.close().catch(() => undefined)
      await mcpServer.close().catch(() => undefined)
    }
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.transition.then(operation, operation)
    this.transition = result.catch(() => undefined)
    return result
  }
}

function endpointFor(port: number): string {
  return `http://127.0.0.1:${port}/mcp`
}

function sendJson(
  response: Parameters<ReturnType<typeof localhostHostValidation>>[1],
  status: number,
  value: object
): void {
  if (response.destroyed) return
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  })
  response.end(body)
}

function sanitizeError(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
  if (code === 'EADDRINUSE') return 'The MCP port is already in use. Choose another port.'
  if (code === 'EACCES') return 'Permission was denied while opening the MCP port.'
  return 'The MCP server could not be started.'
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('MCP connection test timed out.')), timeoutMs)
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export const mcpManager = new McpManager()
