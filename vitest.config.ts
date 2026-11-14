import { defineConfig } from 'vitest/config'

// Unit tests default to a Node environment against the main-process modules
// (pure logic only — no Electron runtime). Renderer/DOM tests opt into jsdom
// per file with a `// @vitest-environment jsdom` pragma.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.{test,spec}.ts'],
    globals: true
  }
})
