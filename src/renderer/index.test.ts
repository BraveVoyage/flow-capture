import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

describe('renderer Content Security Policy', () => {
  it('allows the private media protocol for images without allowing external image origins', async () => {
    const html = await readFile(join(process.cwd(), 'src/renderer/index.html'), 'utf8')
    const content = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html)?.[1]

    expect(content).toBeDefined()
    const imageDirective = content!
      .split(';')
      .map((value) => value.trim())
      .find((value) => value.startsWith('img-src '))
    expect(imageDirective).toContain('flow-capture-media:')
    expect(imageDirective).not.toMatch(/(?:^|\s)(?:https?:|\*)(?:\s|$)/)
  })
})
