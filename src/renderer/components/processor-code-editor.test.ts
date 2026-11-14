// @vitest-environment jsdom

import { describe, expect, it } from 'vitest'
import { formatProcessorScript, validateProcessorScriptSyntax } from './processor-code-editor'

describe('processor-code-editor helpers', () => {
  it('formats JavaScript with the configured style', async () => {
    await expect(formatProcessorScript('const value={ok:true};return value;')).resolves.toBe(
      'const value = { ok: true }\nreturn value\n'
    )
  })

  it('accepts empty and valid JavaScript', async () => {
    await expect(validateProcessorScriptSyntax('')).resolves.toBeNull()
    await expect(
      validateProcessorScriptSyntax('const payload = JSON.parse(context.body)\nreturn payload')
    ).resolves.toBeNull()
  })

  it('returns a concise error for invalid JavaScript', async () => {
    const error = await validateProcessorScriptSyntax('return {')

    expect(error).toContain('Unexpected token')
    expect(error).not.toContain('\n')
  })
})
