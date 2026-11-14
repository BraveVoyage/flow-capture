/**
 * Executes a curl command pasted in the renderer and wraps the outcome as a
 * CapturedPacket so it flows through the same store/batch pipeline as proxied
 * traffic. The request is sent directly (not through the capture proxy), so it
 * works whether or not capture is running.
 */

import http from 'http'
import https from 'https'
import { randomUUID } from 'crypto'
import { performance } from 'perf_hooks'
import { BodyEncoding, CapturedPacket } from '../types/proxy'
import { parseCurlCommand, ParsedCurlRequest } from './curl-parser'

const REQUEST_TIMEOUT_MS = 30_000

/**
 * Parse and execute a curl command.
 * @returns The completed packet, ready for ProxyManager.addPacket().
 * @throws Error on parse failures and transport-level errors (DNS, connect,
 *   timeout); an HTTP error status is still a successful execution.
 */
export async function sendCurlRequest(command: string): Promise<CapturedPacket> {
  return await executeRequest(parseCurlCommand(command))
}

function executeRequest(parsed: ParsedCurlRequest): Promise<CapturedPacket> {
  return new Promise((resolve, reject) => {
    const url = new URL(parsed.url)
    const isHttps = url.protocol === 'https:'
    const transport = isHttps ? https : http

    const requestHeaders: Record<string, string> = { ...parsed.headers }
    const bodyBuffer = parsed.body !== undefined ? Buffer.from(parsed.body, 'utf8') : undefined
    if (bodyBuffer) requestHeaders['Content-Length'] = String(bodyBuffer.byteLength)

    const startedAt = Date.now()
    const startMark = performance.now()
    let responseMark = 0

    const request = transport.request(
      url,
      {
        method: parsed.method,
        headers: requestHeaders,
        rejectUnauthorized: !parsed.insecure
      },
      (response) => {
        responseMark = performance.now()
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => {
          const endMark = performance.now()
          const { body, encoding } = encodeBody(Buffer.concat(chunks))
          resolve({
            id: randomUUID(),
            timestamp: startedAt,
            method: parsed.method,
            url: url.href,
            statusCode: response.statusCode,
            requestHeaders,
            responseHeaders: flattenHeaders(response.headers),
            requestBody: parsed.body,
            requestBodyEncoding: parsed.body !== undefined ? 'utf8' : undefined,
            responseBody: body,
            responseBodyEncoding: encoding,
            duration: Math.round(endMark - startMark),
            timing: {
              dnsMs: 0,
              connectMs: 0,
              tlsMs: 0,
              ttfbMs: Math.round(responseMark - startMark),
              downloadMs: Math.round(endMark - responseMark)
            },
            protocolType: isHttps ? 'https' : 'http',
            clientIp: '127.0.0.1'
          })
        })
        response.on('error', reject)
      }
    )

    request.setTimeout(REQUEST_TIMEOUT_MS, () => {
      request.destroy(new Error(`Request timed out after ${REQUEST_TIMEOUT_MS / 1000}s`))
    })
    request.on('error', reject)
    if (bodyBuffer) request.write(bodyBuffer)
    request.end()
  })
}

function flattenHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue
    result[name] = Array.isArray(value) ? value.join(', ') : value
  }
  return result
}

function encodeBody(buffer: Buffer): { body?: string; encoding?: BodyEncoding } {
  if (buffer.length === 0) return {}
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    return { body: text, encoding: 'utf8' }
  } catch {
    return { body: buffer.toString('base64'), encoding: 'base64' }
  }
}
