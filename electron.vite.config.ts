import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'

export default defineConfig({
  main: {
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          'body-processor-worker': resolve(__dirname, 'src/main/body-processor/worker.ts')
        }
      }
    }
  },
  preload: {},
  renderer: {}
})
