import { describe, expect, it } from 'vitest'
import { parseCurlCommand } from './curl-parser'

describe('parseCurlCommand', () => {
  it('parses a simple GET request', () => {
    const result = parseCurlCommand('curl https://example.com/api')
    expect(result.method).toBe('GET')
    expect(result.url).toBe('https://example.com/api')
    expect(result.headers).toEqual({})
    expect(result.body).toBeUndefined()
    expect(result.insecure).toBe(false)
  })

  it('defaults to POST when a body is present without -X', () => {
    const result = parseCurlCommand("curl -d 'a=1&b=2' http://example.com/submit")
    expect(result.method).toBe('POST')
    expect(result.body).toBe('a=1&b=2')
    expect(result.headers['Content-Type']).toBe('application/x-www-form-urlencoded')
  })

  it('joins multiple -d parts with &', () => {
    const result = parseCurlCommand("curl -d 'a=1' --data 'b=2' http://example.com")
    expect(result.body).toBe('a=1&b=2')
  })

  it('respects an explicit method alongside a body', () => {
    const result = parseCurlCommand("curl -X PUT -d '{}' http://example.com/item/1")
    expect(result.method).toBe('PUT')
    expect(result.body).toBe('{}')
  })

  it('lowercases custom methods to the supported set check', () => {
    const result = parseCurlCommand('curl -X patch http://example.com')
    expect(result.method).toBe('PATCH')
  })

  it('parses headers with colons in values', () => {
    const result = parseCurlCommand(
      `curl -H 'Authorization: Bearer a:b:c' -H 'X-Empty:' http://example.com`
    )
    expect(result.headers['Authorization']).toBe('Bearer a:b:c')
    expect(result.headers['X-Empty']).toBe('')
  })

  it('handles line continuations and mixed quoting', () => {
    const result = parseCurlCommand(
      'curl \'http://example.com/path?a=1\' \\\n  -H "Content-Type: application/json" \\\n  --data-raw \'{"k":"v"}\''
    )
    expect(result.url).toBe('http://example.com/path?a=1')
    expect(result.headers['Content-Type']).toBe('application/json')
    expect(result.body).toBe('{"k":"v"}')
  })

  it('keeps an explicitly provided Content-Type', () => {
    const result = parseCurlCommand(
      `curl -d '{}' -H 'Content-Type: application/json' http://example.com`
    )
    expect(result.headers['Content-Type']).toBe('application/json')
  })

  it('converts -u into a Basic Authorization header', () => {
    const result = parseCurlCommand('curl -u alice:secret http://example.com')
    expect(result.headers['Authorization']).toBe(
      `Basic ${Buffer.from('alice:secret', 'utf8').toString('base64')}`
    )
  })

  it('maps -A, -e and -b to headers', () => {
    const result = parseCurlCommand(
      "curl -A 'MyAgent/1.0' -e 'http://ref.example' -b 'sid=1' http://example.com"
    )
    expect(result.headers['User-Agent']).toBe('MyAgent/1.0')
    expect(result.headers['Referer']).toBe('http://ref.example')
    expect(result.headers['Cookie']).toBe('sid=1')
  })

  it('adds http:// when the URL has no scheme', () => {
    const result = parseCurlCommand('curl example.com/api')
    expect(result.url).toBe('http://example.com/api')
  })

  it('supports --url and --flag=value syntax', () => {
    const result = parseCurlCommand('curl --url=http://example.com/x --request=POST --data=hi')
    expect(result.url).toBe('http://example.com/x')
    expect(result.method).toBe('POST')
    expect(result.body).toBe('hi')
  })

  it('records -k/--insecure', () => {
    expect(parseCurlCommand('curl -k https://self-signed.local').insecure).toBe(true)
    expect(parseCurlCommand('curl --insecure https://self-signed.local').insecure).toBe(true)
  })

  it('silently ignores benign flags', () => {
    const result = parseCurlCommand('curl -sviL --compressed http://example.com')
    expect(result.url).toBe('http://example.com/')
  })

  it('consumes values of ignored value-flags', () => {
    const result = parseCurlCommand('curl -m 10 -o out.txt http://example.com')
    expect(result.url).toBe('http://example.com/')
  })

  it('rejects commands that do not start with curl', () => {
    expect(() => parseCurlCommand('wget http://example.com')).toThrow(/curl/)
  })

  it('rejects missing URLs', () => {
    expect(() => parseCurlCommand("curl -H 'X: y'")).toThrow(/No URL/)
  })

  it('rejects multiple URLs', () => {
    expect(() => parseCurlCommand('curl http://a.com http://b.com')).toThrow(/Multiple URLs/)
  })

  it('rejects unsupported options with their name', () => {
    expect(() => parseCurlCommand('curl --resolve a:80:1.2.3.4 http://a.com')).toThrow(/--resolve/)
  })

  it('rejects file-backed bodies', () => {
    expect(() => parseCurlCommand('curl -d @payload.json http://example.com')).toThrow(
      /not supported/
    )
    expect(() => parseCurlCommand('curl --data-binary @img.png http://example.com')).toThrow(
      /not supported/
    )
  })

  it('treats a literal @ as data with --data-raw', () => {
    const result = parseCurlCommand('curl --data-raw @me http://example.com')
    expect(result.body).toBe('@me')
  })

  it('rejects multipart form flags', () => {
    expect(() => parseCurlCommand('curl -F file=@a.png http://example.com')).toThrow(/Multipart/)
  })

  it('rejects unsupported URL schemes', () => {
    expect(() => parseCurlCommand('curl ftp://example.com/file')).toThrow(/scheme/)
  })

  it('rejects unterminated quotes', () => {
    expect(() => parseCurlCommand("curl 'http://example.com")).toThrow(/Unterminated/)
  })

  it('unescapes characters outside quotes', () => {
    const result = parseCurlCommand('curl http://example.com/path\\?a\\=1')
    expect(result.url).toBe('http://example.com/path?a=1')
  })
})
