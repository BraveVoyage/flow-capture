// Copy the napi-rs build outputs from native/ into native/npm/ so the main
// process can load them (see loadNativeProxyModule in src/main/proxy/proxy-manager.ts).
//
// Why a script instead of `cp`: the previous `build:native` used a shell `cp`,
// which does not exist on Windows PowerShell/cmd, so the build "succeeded" but
// the .node binary never reached native/npm/ and the app reported
// "Native proxy module is not available".
//
// Paths are resolved relative to this file, so it works from any cwd.
import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const nativeDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'native')
const npmDir = join(nativeDir, 'npm')

const nodeBinaries = readdirSync(nativeDir).filter((name) =>
  /^flow_capture_proxy\..*\.node$/.test(name)
)
if (nodeBinaries.length === 0) {
  console.error('No flow_capture_proxy.*.node found in native/ — run `napi build` first.')
  process.exit(1)
}

// napi build also emits the JS wrapper + typings next to the binary; without
// them the copied package would fail to load at runtime.
const wrappers = ['index.js', 'index.d.ts'].filter((name) => !existsSync(join(nativeDir, name)))
if (wrappers.length > 0) {
  console.error(`Missing ${wrappers.join(', ')} in native/ — run \`napi build\` first.`)
  process.exit(1)
}

mkdirSync(npmDir, { recursive: true })
for (const name of [...nodeBinaries, 'index.js', 'index.d.ts']) {
  copyFileSync(join(nativeDir, name), join(npmDir, name))
  console.log(`copied native/${name} -> native/npm/${name}`)
}
