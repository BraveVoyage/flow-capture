import { createServer, type Server, type ServerResponse } from 'http'
import { readFile } from 'fs/promises'
import { randomBytes, randomUUID, X509Certificate } from 'crypto'
import type { Socket } from 'net'

const HOST = '0.0.0.0'
const REQUEST_TIMEOUT_MS = 10_000
const HEADERS_TIMEOUT_MS = 5_000

export interface LanOnboardingServerInfo {
  port: number
  token: string
  certificateFingerprint: string
}

export interface LanOnboardingServerOptions {
  certPath: string
  proxyPort: number
  host?: string
}

interface CertificateAssets {
  pem: Buffer
  der: Buffer
  mobileConfig: Buffer
  fingerprint: string
}

export class LanOnboardingServer {
  private server: Server | null = null
  private sockets = new Set<Socket>()
  private info: LanOnboardingServerInfo | null = null

  getInfo(): LanOnboardingServerInfo | null {
    return this.info
  }

  async start(options: LanOnboardingServerOptions): Promise<LanOnboardingServerInfo> {
    await this.stop()

    const assets = await loadCertificateAssets(options.certPath)
    const token = randomBytes(16).toString('hex')
    const basePath = `/${token}`
    const setupPage = Buffer.from(renderSetupPage(options.proxyPort, assets.fingerprint), 'utf8')

    const server = createServer((request, response) => {
      const method = request.method ?? 'GET'
      if (method !== 'GET' && method !== 'HEAD') {
        response.writeHead(405, {
          ...securityHeaders('text/plain; charset=utf-8', 'inline'),
          Allow: 'GET, HEAD'
        })
        response.end()
        return
      }

      const pathname = parsePathname(request.url)
      if (pathname === `${basePath}` || pathname === `${basePath}/`) {
        writeResponse(response, method, 200, 'text/html; charset=utf-8', setupPage, 'inline')
        return
      }
      if (pathname === `${basePath}/ca.pem`) {
        writeResponse(
          response,
          method,
          200,
          'application/x-pem-file',
          assets.pem,
          'attachment; filename="flow-capture-ca.pem"'
        )
        return
      }
      if (pathname === `${basePath}/ca.crt`) {
        writeResponse(
          response,
          method,
          200,
          'application/x-x509-ca-cert',
          assets.der,
          'attachment; filename="flow-capture-ca.crt"'
        )
        return
      }
      if (pathname === `${basePath}/ca.mobileconfig`) {
        writeResponse(
          response,
          method,
          200,
          'application/x-apple-aspen-config',
          assets.mobileConfig,
          'attachment; filename="flow-capture-ca.mobileconfig"'
        )
        return
      }

      response.writeHead(404, securityHeaders('text/plain; charset=utf-8', 'inline'))
      response.end(method === 'HEAD' ? undefined : 'Not found')
    })
    server.requestTimeout = REQUEST_TIMEOUT_MS
    server.headersTimeout = HEADERS_TIMEOUT_MS
    server.keepAliveTimeout = 1_000
    server.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
    })

    try {
      const port = await listen(server, options.host ?? HOST)
      this.server = server
      this.info = { port, token, certificateFingerprint: assets.fingerprint }
      return this.info
    } catch (error) {
      if (server.listening) server.close()
      for (const socket of this.sockets) socket.destroy()
      this.sockets.clear()
      throw error
    }
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    this.info = null
    if (!server) return

    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

function parsePathname(rawUrl: string | undefined): string {
  try {
    return new URL(rawUrl ?? '/', 'http://flow-capture.invalid').pathname
  } catch {
    return '/invalid'
  }
}

function listen(server: Server, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.off('error', onError)
      const address = server.address()
      if (!address || typeof address === 'string') {
        reject(new Error('LAN onboarding server did not expose a TCP address'))
        return
      }
      resolve(address.port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(0, host)
  })
}

async function loadCertificateAssets(certPath: string): Promise<CertificateAssets> {
  const pem = await readFile(certPath)
  const certificate = new X509Certificate(pem)
  const der = Buffer.from(certificate.raw)
  return {
    pem,
    der,
    mobileConfig: Buffer.from(renderMobileConfig(der), 'utf8'),
    fingerprint: certificate.fingerprint256
  }
}

function writeResponse(
  response: ServerResponse,
  method: string,
  status: number,
  contentType: string,
  body: Buffer,
  disposition: string
): void {
  response.writeHead(status, {
    ...securityHeaders(contentType, disposition),
    'Content-Length': String(body.length)
  })
  response.end(method === 'HEAD' ? undefined : body)
}

function securityHeaders(contentType: string, disposition: string): Record<string, string> {
  return {
    'Content-Type': contentType,
    'Content-Disposition': disposition,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy':
      "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    Connection: 'close'
  }
}

function renderSetupPage(proxyPort: number, fingerprint: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Flow Capture Device Setup</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
    body { max-width: 720px; margin: 0 auto; padding: 24px; line-height: 1.5; }
    section { border: 1px solid #8886; border-radius: 12px; padding: 16px; margin: 16px 0; }
    code { overflow-wrap: anywhere; }
    a { display: inline-block; margin: 4px 12px 4px 0; }
    .warning { border-color: #d88b00; }
  </style>
</head>
<body>
  <h1>Flow Capture Device Setup</h1>
  <section>
    <h2>1. Configure the Wi-Fi proxy</h2>
    <p>Use this computer's LAN IP as the proxy server and <strong>${proxyPort}</strong> as the port.</p>
  </section>
  <section>
    <h2>2. Install the Flow Capture CA</h2>
    <p><a href="./ca.mobileconfig">Install on iPhone/iPad</a><a href="./ca.crt">Install on Android</a><a href="./ca.pem">Download PEM</a></p>
    <p>SHA-256 fingerprint: <code>${fingerprint}</code></p>
    <p>Compare this fingerprint with the value shown in the Flow Capture desktop app.</p>
  </section>
  <section>
    <h2>3. Trust and test</h2>
    <p>On iOS, install the downloaded profile, then enable full trust for Flow Capture CA in Certificate Trust Settings.</p>
    <p>On Android, install it as a CA certificate. Apps must allow user-installed CAs.</p>
    <p>Enable “LAN HTTPS/WSS” in Flow Capture, then open an HTTPS or WSS endpoint.</p>
  </section>
  <section class="warning">
    <h2>Limitations</h2>
    <p>Certificate-pinned apps, apps that ignore the Wi-Fi proxy, and QUIC/HTTP3 traffic may not be captured.</p>
  </section>
</body>
</html>`
}

function renderMobileConfig(der: Buffer): string {
  const profileUuid = randomUUID().toUpperCase()
  const certificateUuid = randomUUID().toUpperCase()
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>PayloadCertificateFileName</key><string>flow-capture-ca.cer</string>
      <key>PayloadContent</key><data>${der.toString('base64')}</data>
      <key>PayloadDescription</key><string>Installs the Flow Capture CA certificate.</string>
      <key>PayloadDisplayName</key><string>Flow Capture CA</string>
      <key>PayloadIdentifier</key><string>com.flowcapture.ca.certificate</string>
      <key>PayloadType</key><string>com.apple.security.root</string>
      <key>PayloadUUID</key><string>${certificateUuid}</string>
      <key>PayloadVersion</key><integer>1</integer>
    </dict>
  </array>
  <key>PayloadDescription</key><string>Allows this device to trust HTTPS/WSS certificates generated by Flow Capture.</string>
  <key>PayloadDisplayName</key><string>Flow Capture CA</string>
  <key>PayloadIdentifier</key><string>com.flowcapture.ca.profile</string>
  <key>PayloadOrganization</key><string>Flow Capture</string>
  <key>PayloadRemovalDisallowed</key><false/>
  <key>PayloadType</key><string>Configuration</string>
  <key>PayloadUUID</key><string>${profileUuid}</string>
  <key>PayloadVersion</key><integer>1</integer>
</dict>
</plist>`
}
