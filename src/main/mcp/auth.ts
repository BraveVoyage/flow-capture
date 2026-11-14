import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

interface CredentialFile {
  version: 1
  token: string
}

export class McpCredentialStore {
  private token: string | null = null
  private operation: Promise<unknown> = Promise.resolve()

  constructor(private readonly path: string) {}

  getToken(): Promise<string> {
    return this.serialize(async () => {
      if (this.token) return this.token
      try {
        const parsed = JSON.parse(await readFile(this.path, 'utf8')) as Partial<CredentialFile>
        if (parsed.version === 1 && validToken(parsed.token)) {
          this.token = parsed.token
          await chmod(this.path, 0o600).catch(() => undefined)
          return this.token
        }
      } catch {
        // Missing or invalid credentials are replaced on explicit MCP use.
      }
      return this.persistNewToken()
    })
  }

  rotateToken(): Promise<string> {
    return this.serialize(() => this.persistNewToken())
  }

  async verify(authorization: string | undefined): Promise<boolean> {
    const match = authorization?.match(/^Bearer ([A-Za-z0-9_-]{43,128})$/)
    if (!match) return false
    const expected = Buffer.from(await this.getToken(), 'utf8')
    const actual = Buffer.from(match[1], 'utf8')
    return expected.length === actual.length && timingSafeEqual(expected, actual)
  }

  private async persistNewToken(): Promise<string> {
    const token = randomBytes(32).toString('base64url')
    const content: CredentialFile = { version: 1, token }
    const temporary = `${this.path}.tmp`
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
    await writeFile(temporary, JSON.stringify(content), { encoding: 'utf8', mode: 0o600 })
    await chmod(temporary, 0o600).catch(() => undefined)
    await rename(temporary, this.path)
    await chmod(this.path, 0o600).catch(() => undefined)
    this.token = token
    return token
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operation.then(operation, operation)
    this.operation = result.catch(() => undefined)
    return result
  }
}

function validToken(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43,128}$/.test(value)
}
