/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'

const root = process.cwd()
const rendererRoot = path.join(root, 'src/renderer')
const sourceRoots = ['components', 'src', 'ui'].map((directory) =>
  path.join(rendererRoot, directory)
)
const stylesRoot = path.join(rendererRoot, 'styles')
const failures = []

async function filesUnder(directory, extension) {
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new Error(
        `Directory not found: ${path.relative(root, directory)} (expected under ${rendererRoot})`
      )
    }
    throw error
  }
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const target = path.join(directory, entry.name)
      if (entry.isDirectory()) return await filesUnder(target, extension)
      return entry.isFile() && entry.name.endsWith(extension) ? [target] : []
    })
  )
  return nested.flat()
}

function relative(file) {
  return path.relative(root, file).split(path.sep).join('/')
}

function fail(file, line, message) {
  failures.push(`${relative(file)}:${line}: ${message}`)
}

function lineNumberAt(source, index) {
  return source.slice(0, index).split('\n').length
}

async function checkTypeScript(file) {
  if (/\.(?:test|spec)\.ts$/.test(file)) return
  const source = await readFile(file, 'utf8')
  const rel = relative(file)

  for (const match of source.matchAll(/\b(?:window\.)?(alert|confirm|prompt)\s*\(/g)) {
    fail(
      file,
      lineNumberAt(source, match.index),
      `Native ${match[1]}() is forbidden; use the shared dialog primitive`
    )
  }

  for (const match of source.matchAll(/\.innerHTML\s*=/g)) {
    const lineNumber = lineNumberAt(source, match.index)
    const line = source.split('\n')[lineNumber - 1].trim()
    const allowed =
      rel === 'src/renderer/components/packet-detail.ts' && line === 'code.innerHTML = next.html'
    if (!allowed) {
      fail(
        file,
        lineNumber,
        'innerHTML writes are only allowed for controlled Prism.highlight() output'
      )
    }
  }

  for (const match of source.matchAll(
    /\.(?:outerHTML)\s*=|\.insertAdjacentHTML\s*\(|document\.write\s*\(/g
  )) {
    fail(file, lineNumberAt(source, match.index), 'Other HTML string injection APIs are forbidden')
  }

  for (const match of source.matchAll(/\.style\.([A-Za-z_$][\w$]*)/g)) {
    const property = match[1]
    const lineNumber = lineNumberAt(source, match.index)
    if (property !== 'setProperty' && property !== 'removeProperty') {
      fail(
        file,
        lineNumber,
        `Direct element.style.${property} writes are forbidden; use a CSS custom property for dynamic layout`
      )
      continue
    }
    if (property === 'setProperty') {
      const line = source.split('\n')[lineNumber - 1]
      if (!/\.style\.setProperty\(\s*['"]--/.test(line)) {
        fail(
          file,
          lineNumber,
          'style.setProperty() may only set CSS custom properties starting with --'
        )
      }
    }
  }

  for (const match of source.matchAll(/setAttribute\(\s*['"]style['"]/g)) {
    fail(
      file,
      lineNumberAt(source, match.index),
      'Writing the style attribute is forbidden; use a CSS custom property for dynamic layout'
    )
  }
}

async function checkCss(file) {
  const source = await readFile(file, 'utf8')
  const rel = relative(file)
  const isTokenFile = rel === 'src/renderer/styles/tokens.css'
  const rawColor = /#[0-9a-fA-F]{3,8}\b|\b(?:rgb|rgba|hsl|hsla|oklch|oklab|lab|lch)\s*\(/g

  if (!isTokenFile) {
    for (const match of source.matchAll(rawColor)) {
      fail(
        file,
        lineNumberAt(source, match.index),
        'Raw colors may only be defined in styles/tokens.css'
      )
    }
  }

  for (const match of source.matchAll(/!important\b/g)) {
    const lineNumber = lineNumberAt(source, match.index)
    const line = source.split('\n')[lineNumber - 1].trim()
    const reducedMotionOverride =
      rel === 'src/renderer/styles/index.css' &&
      /^(scroll-behavior|transition-duration|animation-duration|animation-iteration-count):/.test(
        line
      )
    if (!reducedMotionOverride) {
      fail(file, lineNumber, '!important is only allowed for the global reduced-motion fallback')
    }
  }
}

const sourceFiles = (
  await Promise.all(sourceRoots.map((directory) => filesUnder(directory, '.ts')))
).flat()
const cssFiles = await filesUnder(stylesRoot, '.css')
await Promise.all([...sourceFiles.map(checkTypeScript), ...cssFiles.map(checkCss)])

if (failures.length > 0) {
  console.error('Renderer UI checks failed:')
  failures.sort().forEach((failure) => console.error(`- ${failure}`))
  process.exitCode = 1
} else {
  console.log(`Renderer UI checks passed (${sourceFiles.length} TS, ${cssFiles.length} CSS)`)
}
