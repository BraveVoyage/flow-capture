import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { LanOnboardingServer } from './lan-onboarding-server'

const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIC9DCCAdwCCQDzsM+zM4iElDANBgkqhkiG9w0BAQsFADA8MR0wGwYDVQQDDBRG
bG93IENhcHR1cmUgVGVzdCBDQTEbMBkGA1UECgwSRmxvdyBDYXB0dXJlIFRlc3Rz
MB4XDTI2MDcyNDA2NDgzNVoXDTM2MDcyMTA2NDgzNVowPDEdMBsGA1UEAwwURmxv
dyBDYXB0dXJlIFRlc3QgQ0ExGzAZBgNVBAoMEkZsb3cgQ2FwdHVyZSBUZXN0czCC
ASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBALwuHO421bd49ednN/Fkh0HE
QyDYvvoheeG0ZCqyFDgbU5QLarglGKdQ9H6JdZ2bQioeyVW011ZLhsB0jaEO0NaD
6QcMUczcRb+sZjPVWgX41hzSlhzdW2czIVKeA3k5yjkru0q2A2XCmgdWiIkFbd2E
23z5a/VNs1w3lqex5x0fwpKD+J23H67dSDQCCOpymMfGgA0gnxs/YPxAnk1RVCRU
RaZKscgpMa4PApK2A9wxQRaUVvIACxlG+AhgTmweLtvdxdw3QRyCeJvjVurNYWGQ
GfRPBmo5IqfiK+gvQIrjKlw5T7n1wJOv8yGMJ/vmsMSDEoVA02+AsAdPO5FnX3cC
AwEAATANBgkqhkiG9w0BAQsFAAOCAQEAKS6UqQzrZdOQTpLsYyiP1u239LRoSFcm
KV56Veg3av3tlEHt2mYbBTeUu9TGznT8nBheHVbPCcz9FwXFdEFeNNtImYyPocPN
uIQQViAYc3a0SWdqPzMrK/XJoXqCiyzm8yRYy9q3brhGIzgs0BqbJpzi1n467MFB
txQ3zfQ0G9vyneSYs7VI3neTuKmDG7/p2DPAka2ktZAV8gY8HwuN8txu6DBv6zK2
zC3TEU/zmfuY6W6F1LeGIBUHvS9UupslnlNFKOY4U+HG2cU6qc3hQ8tgwCGTSsbr
21M9hVWXq1f95OVcqN/lGV7NCrtUtimS+TNU/7LI9clLH6WZ9Ga/Rw==
-----END CERTIFICATE-----
`

let directory: string | null = null
let server: LanOnboardingServer | null = null

afterEach(async () => {
  await server?.stop()
  server = null
  if (directory) await rm(directory, { recursive: true, force: true })
  directory = null
})

describe('LanOnboardingServer', () => {
  it('serves a token-scoped setup page and CA formats without exposing other paths', async () => {
    directory = await mkdtemp(join(tmpdir(), 'flow-capture-onboarding-'))
    const certPath = join(directory, 'ca.pem')
    await writeFile(certPath, TEST_CERT)
    server = new LanOnboardingServer()

    const info = await server.start({ certPath, proxyPort: 8888, host: '127.0.0.1' })
    const base = `http://127.0.0.1:${info.port}/${info.token}`

    const page = await fetch(`${base}/`)
    expect(page.status).toBe(200)
    expect(page.headers.get('cache-control')).toBe('no-store')
    expect(await page.text()).toContain('<strong>8888</strong>')

    const pem = await fetch(`${base}/ca.pem`)
    expect(pem.headers.get('content-disposition')).toContain('flow-capture-ca.pem')
    expect(await pem.text()).toBe(TEST_CERT)

    const crt = await fetch(`${base}/ca.crt`)
    expect(crt.headers.get('content-type')).toContain('application/x-x509-ca-cert')
    expect((await crt.arrayBuffer()).byteLength).toBeGreaterThan(500)

    const profile = await fetch(`${base}/ca.mobileconfig`)
    const profileText = await profile.text()
    expect(profile.headers.get('content-type')).toContain('application/x-apple-aspen-config')
    expect(profileText).toContain('com.apple.security.root')
    expect(profileText).not.toContain('PRIVATE KEY')

    expect((await fetch(`http://127.0.0.1:${info.port}/`)).status).toBe(404)
    expect((await fetch(`${base}/ca-key.pem`)).status).toBe(404)
    const methodNotAllowed = await fetch(base, { method: 'POST' })
    expect(methodNotAllowed.status).toBe(405)
    expect(methodNotAllowed.headers.get('content-security-policy')).toBeTruthy()
  })

  it('supports HEAD and clears its runtime info when stopped', async () => {
    directory = await mkdtemp(join(tmpdir(), 'flow-capture-onboarding-'))
    const certPath = join(directory, 'ca.pem')
    await writeFile(certPath, TEST_CERT)
    server = new LanOnboardingServer()

    const info = await server.start({ certPath, proxyPort: 9000, host: '127.0.0.1' })
    const response = await fetch(`http://127.0.0.1:${info.port}/${info.token}/ca.crt`, {
      method: 'HEAD'
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-length')).toBeTruthy()
    expect(await response.text()).toBe('')

    await server.stop()
    expect(server.getInfo()).toBeNull()
  })
})
