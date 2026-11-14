// Generates every platform icon from the single vector source assets/icon.svg.
/* eslint-disable @typescript-eslint/explicit-function-return-type */
//
// Outputs (all overwritten in place):
//   resources/icon.png  512x512   runtime Linux window icon (imported in src/main/index.ts)
//   build/icon.png      1024x1024  electron-builder generic / Linux
//   build/icon.icns                macOS app bundle (built via the system `iconutil`)
//   build/icon.ico                 Windows app icon (PNG-in-ICO, written by hand — no extra dep)
//
// Rendering: sharp rasterises the SVG directly at each target size (sharper than
// downscaling a single large bitmap). macOS-only step: `iconutil` for the .icns.
//
// Run with:  npm run gen:icons
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const svgPath = join(root, 'assets', 'icon.svg')
const svg = readFileSync(svgPath)

const buildDir = join(root, 'build')
const resourcesDir = join(root, 'resources')
mkdirSync(buildDir, { recursive: true })
mkdirSync(resourcesDir, { recursive: true })

/** @type {(size: number) => Promise<Buffer>} */
const renderPng = (size) => {
  return sharp(svg, { density: 384 })
    .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png({ compressionLevel: 9 })
    .toBuffer()
}

// --- Flat PNGs ------------------------------------------------------------
/** @type {() => Promise<void>} */
const writeFlatPngs = async () => {
  writeFileSync(join(buildDir, 'icon.png'), await renderPng(1024))
  writeFileSync(join(resourcesDir, 'icon.png'), await renderPng(512))
  console.log('✓ build/icon.png (1024), resources/icon.png (512)')
}

// --- macOS .icns via iconutil --------------------------------------------
// iconutil consumes a .iconset directory whose filenames encode size + scale.
const ICONSET = [
  ['icon_16x16.png', 16],
  ['icon_16x16@2x.png', 32],
  ['icon_32x32.png', 32],
  ['icon_32x32@2x.png', 64],
  ['icon_128x128.png', 128],
  ['icon_128x128@2x.png', 256],
  ['icon_256x256.png', 256],
  ['icon_256x256@2x.png', 512],
  ['icon_512x512.png', 512],
  ['icon_512x512@2x.png', 1024]
]

/** @type {() => Promise<void>} */
const writeIcns = async () => {
  if (process.platform !== 'darwin') {
    console.log('⊘ build/icon.icns skipped — iconutil is only available on macOS')
    return
  }
  const tmp = mkdtempSync(join(tmpdir(), 'flowcap-icns-'))
  const iconset = join(tmp, 'icon.iconset')
  mkdirSync(iconset)
  // Reuse a render per distinct size to avoid rasterising the same size twice.
  const cache = new Map()
  for (const [name, size] of ICONSET) {
    if (!cache.has(size)) cache.set(size, await renderPng(size))
    writeFileSync(join(iconset, name), cache.get(size))
  }
  try {
    execFileSync('iconutil', ['-c', 'icns', iconset, '-o', join(buildDir, 'icon.icns')])
    console.log('✓ build/icon.icns')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

// --- Windows .ico (PNG-in-ICO, hand-assembled) ---------------------------
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256]

/** @type {() => Promise<void>} */
const writeIco = async () => {
  const images = []
  for (const size of ICO_SIZES) images.push({ size, data: await renderPng(size) })

  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0) // reserved
  header.writeUInt16LE(1, 2) // type: 1 = icon
  header.writeUInt16LE(images.length, 4)

  const entries = []
  let offset = 6 + images.length * 16
  for (const { size, data } of images) {
    const e = Buffer.alloc(16)
    e.writeUInt8(size >= 256 ? 0 : size, 0) // width  (0 means 256)
    e.writeUInt8(size >= 256 ? 0 : size, 1) // height (0 means 256)
    e.writeUInt8(0, 2) // palette count
    e.writeUInt8(0, 3) // reserved
    e.writeUInt16LE(1, 4) // colour planes
    e.writeUInt16LE(32, 6) // bits per pixel
    e.writeUInt32LE(data.length, 8) // size of PNG payload
    e.writeUInt32LE(offset, 12) // offset of PNG payload
    offset += data.length
    entries.push(e)
  }

  const ico = Buffer.concat([header, ...entries, ...images.map((i) => i.data)])
  writeFileSync(join(buildDir, 'icon.ico'), ico)
  console.log(`✓ build/icon.ico (${ICO_SIZES.join('/')})`)
}

/** @type {(label: string, fn: () => Promise<void>) => Promise<void>} */
const runStep = async (label, fn) => {
  try {
    await fn()
  } catch (error) {
    console.error(`✗ ${label} failed: ${error instanceof Error ? error.message : error}`)
    process.exitCode = 1
  }
}

await runStep('flat PNGs', writeFlatPngs)
await runStep('macOS .icns', writeIcns)
await runStep('Windows .ico', writeIco)
if (process.exitCode) {
  console.error('Icon generation incomplete — fix the errors above and re-run.')
} else {
  console.log('Done.')
}
