/**
 * Minimal curl command-line parser for the "send request" feature.
 * Supports the common flags seen in browser "Copy as cURL" output; anything
 * unrecognized is rejected with a clear error instead of silently misbehaving.
 */

import { VALID_METHODS } from '../ipc/validation'

export interface ParsedCurlRequest {
  method: string
  url: string
  headers: Record<string, string>
  body?: string
  insecure: boolean
}

const IGNORED_FLAGS = new Set([
  '-s',
  '--silent',
  '-S',
  '--show-error',
  '-v',
  '--verbose',
  '-i',
  '--include',
  '-L',
  '--location',
  '-g',
  '--globoff',
  '--compressed',
  '-N',
  '--no-buffer',
  '-#',
  '--progress-bar',
  '--http1.0',
  '--http1.1',
  '--http2'
])

// Flags whose value is irrelevant to replaying the request but must still be
// consumed so it is not mistaken for the URL.
const IGNORED_VALUE_FLAGS = new Set([
  '-o',
  '--output',
  '-m',
  '--max-time',
  '--connect-timeout',
  '-w',
  '--write-out',
  '--retry'
])

/**
 * Parse a curl command line into a structured request.
 * @throws Error with a user-facing message when the command is not supported.
 */
export function parseCurlCommand(input: string): ParsedCurlRequest {
  const tokens = tokenize(input)
  if (tokens.length === 0 || tokens[0].toLowerCase() !== 'curl') {
    throw new Error('Command must start with "curl"')
  }

  let method: string | undefined
  const urls: string[] = []
  const headers: Record<string, string> = {}
  const dataParts: string[] = []
  let insecure = false

  const readValue = (flag: string, index: number, inline?: string): string => {
    if (inline !== undefined) return inline
    const value = tokens[index + 1]
    if (value === undefined) throw new Error(`Missing value for ${flag}`)
    return value
  }

  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]
    let flag = token
    let inline: string | undefined
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      if (eq !== -1) {
        flag = token.slice(0, eq)
        inline = token.slice(eq + 1)
      }
    }

    switch (flag) {
      case '-X':
      case '--request': {
        const value = readValue(flag, i, inline).toUpperCase()
        if (!VALID_METHODS.has(value)) {
          throw new Error(`Unsupported HTTP method: ${value}`)
        }
        method = value
        if (inline === undefined) i++
        break
      }
      case '-H':
      case '--header': {
        const value = readValue(flag, i, inline)
        const colon = value.indexOf(':')
        if (colon <= 0) throw new Error(`Invalid header (expected "Name: value"): ${value}`)
        const name = value.slice(0, colon).trim()
        headers[name] = value.slice(colon + 1).trim()
        if (inline === undefined) i++
        break
      }
      case '-d':
      case '--data':
      case '--data-raw':
      case '--data-ascii':
      case '--data-binary':
      case '--data-urlencode': {
        const value = readValue(flag, i, inline)
        if (flag !== '--data-raw' && value.startsWith('@')) {
          throw new Error(`Reading request bodies from files (${value}) is not supported`)
        }
        dataParts.push(value)
        if (inline === undefined) i++
        break
      }
      case '-F':
      case '--form':
        throw new Error('Multipart form uploads (-F/--form) are not supported')
      case '-u':
      case '--user': {
        const value = readValue(flag, i, inline)
        headers['Authorization'] = `Basic ${Buffer.from(value, 'utf8').toString('base64')}`
        if (inline === undefined) i++
        break
      }
      case '-A':
      case '--user-agent':
        headers['User-Agent'] = readValue(flag, i, inline)
        if (inline === undefined) i++
        break
      case '-e':
      case '--referer':
        headers['Referer'] = readValue(flag, i, inline)
        if (inline === undefined) i++
        break
      case '-b':
      case '--cookie': {
        const value = readValue(flag, i, inline)
        if (value.startsWith('@') || (!value.includes('=') && !value.includes(';'))) {
          throw new Error(`Reading cookies from files (${value}) is not supported`)
        }
        headers['Cookie'] = value
        if (inline === undefined) i++
        break
      }
      case '--url':
        urls.push(readValue(flag, i, inline))
        if (inline === undefined) i++
        break
      case '-k':
      case '--insecure':
        insecure = true
        break
      default:
        if (IGNORED_FLAGS.has(flag)) break
        if (IGNORED_VALUE_FLAGS.has(flag)) {
          if (inline === undefined) i++
          break
        }
        if (token.startsWith('-') && token !== '-') {
          // curl accepts combined no-value short flags like -skv; expand them.
          if (!token.startsWith('--') && expandCombinedFlags(token)) {
            if (token.includes('k')) insecure = true
            break
          }
          throw new Error(`Unsupported curl option: ${flag}`)
        }
        urls.push(token)
    }
  }

  if (urls.length === 0) throw new Error('No URL found in curl command')
  if (urls.length > 1) throw new Error('Multiple URLs in one command are not supported')

  const url = normalizeUrl(urls[0])
  const body = dataParts.length > 0 ? dataParts.join('&') : undefined

  if (body !== undefined && !hasHeader(headers, 'Content-Type')) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded'
  }

  return {
    method: method ?? (body !== undefined ? 'POST' : 'GET'),
    url,
    headers,
    body,
    insecure
  }
}

function expandCombinedFlags(token: string): boolean {
  const chars = token.slice(1)
  if (chars.length < 2) return false
  return chars.split('').every((ch) => IGNORED_FLAGS.has(`-${ch}`) || ch === 'k')
}

function normalizeUrl(raw: string): string {
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `http://${raw}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    throw new Error(`Invalid URL: ${raw}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported URL scheme: ${url.protocol.replace(':', '')}`)
  }
  return url.href
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase()
  return Object.keys(headers).some((key) => key.toLowerCase() === lower)
}

/**
 * Split a command line into tokens using POSIX-like shell rules: whitespace
 * separates tokens, single quotes are literal, double quotes allow \" \\
 * escapes, and a trailing backslash continues the line.
 */
function tokenize(input: string): string[] {
  const tokens: string[] = []
  let current = ''
  let hasCurrent = false
  let quote: "'" | '"' | null = null

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]

    if (quote === "'") {
      if (ch === "'") quote = null
      else current += ch
      continue
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null
        continue
      }
      if (ch === '\\' && i + 1 < input.length) {
        const next = input[i + 1]
        if (next === '\n') {
          i++
          continue
        }
        if ('"\\$`'.includes(next)) {
          current += next
          i++
          continue
        }
      }
      current += ch
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      hasCurrent = true
      continue
    }
    if (ch === '\\') {
      const next = input[i + 1]
      if (next === '\n') {
        i++
        continue
      }
      if (next === '\r' && input[i + 2] === '\n') {
        i += 2
        continue
      }
      if (next !== undefined) {
        current += next
        hasCurrent = true
        i++
        continue
      }
      current += ch
      hasCurrent = true
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      if (hasCurrent) {
        tokens.push(current)
        current = ''
        hasCurrent = false
      }
      continue
    }
    current += ch
    hasCurrent = true
  }

  if (quote) throw new Error('Unterminated quote in curl command')
  if (hasCurrent) tokens.push(current)
  return tokens
}
