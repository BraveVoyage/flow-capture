import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'
import { sendCurlRequest } from './request-sender'

let server: Server
let baseUrl: string
let lastRequest: { method?: string; url?: string; headers: Record<string, unknown>; body: string }

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      lastRequest = {
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        body: Buffer.concat(chunks).toString('utf8')
      }
      if (req.url === '/binary') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(Buffer.from([0xff, 0xd8, 0x00, 0x01]))
        return
      }
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/elsewhere' })
        res.end()
        return
      }
      res.writeHead(201, { 'Content-Type': 'application/json', 'X-Reply': 'yes' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

describe('sendCurlRequest', () => {
  it('executes a GET and returns a captured packet', async () => {
    const packet = await sendCurlRequest(`curl '${baseUrl}/things?a=1'`)
    expect(packet.method).toBe('GET')
    expect(packet.url).toBe(`${baseUrl}/things?a=1`)
    expect(packet.statusCode).toBe(201)
    expect(packet.responseHeaders?.['x-reply']).toBe('yes')
    expect(packet.responseBody).toBe('{"ok":true}')
    expect(packet.responseBodyEncoding).toBe('utf8')
    expect(packet.duration).toBeGreaterThanOrEqual(0)
    expect(packet.protocolType).toBe('http')
    expect(packet.clientIp).toBe('127.0.0.1')
    expect(packet.id).toBeTruthy()
    expect(lastRequest.url).toBe('/things?a=1')
  })

  it('sends body and headers for POST commands', async () => {
    const packet = await sendCurlRequest(
      `curl -X POST '${baseUrl}/submit' -H 'Content-Type: application/json' -d '{"a":1}'`
    )
    expect(packet.statusCode).toBe(201)
    expect(packet.requestBody).toBe('{"a":1}')
    expect(packet.requestBodyEncoding).toBe('utf8')
    expect(lastRequest.method).toBe('POST')
    expect(lastRequest.body).toBe('{"a":1}')
    expect(lastRequest.headers['content-type']).toBe('application/json')
    expect(lastRequest.headers['content-length']).toBe('7')
  })

  it('does not follow redirects', async () => {
    const packet = await sendCurlRequest(`curl '${baseUrl}/redirect'`)
    expect(packet.statusCode).toBe(302)
    expect(packet.responseHeaders?.location).toBe('/elsewhere')
  })

  it('encodes binary responses as base64', async () => {
    const packet = await sendCurlRequest(`curl '${baseUrl}/binary'`)
    expect(packet.responseBodyEncoding).toBe('base64')
    expect(Buffer.from(packet.responseBody ?? '', 'base64')).toEqual(
      Buffer.from([0xff, 0xd8, 0x00, 0x01])
    )
  })

  it('rejects on connection failures', async () => {
    await expect(sendCurlRequest('curl http://127.0.0.1:1/unreachable')).rejects.toThrow()
  })

  it('rejects invalid curl commands before sending', async () => {
    await expect(sendCurlRequest('wget http://example.com')).rejects.toThrow(/curl/)
  })
})
