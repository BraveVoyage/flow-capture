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
      throw new Error(`目录不存在：${path.relative(root, directory)}（期望在 ${rendererRoot} 下）`)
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
      `禁止原生 ${match[1]}()；请使用共享 dialog primitive`
    )
  }

  for (const match of source.matchAll(/\.innerHTML\s*=/g)) {
    const lineNumber = lineNumberAt(source, match.index)
    const line = source.split('\n')[lineNumber - 1].trim()
    const allowed =
      rel === 'src/renderer/components/packet-detail.ts' && line === 'code.innerHTML = next.html'
    if (!allowed) fail(file, lineNumber, 'innerHTML 写入仅允许 Prism.highlight() 的受控输出')
  }

  for (const match of source.matchAll(
    /\.(?:outerHTML)\s*=|\.insertAdjacentHTML\s*\(|document\.write\s*\(/g
  )) {
    fail(file, lineNumberAt(source, match.index), '禁止其他 HTML 字符串注入 API')
  }

  for (const match of source.matchAll(/\.style\.([A-Za-z_$][\w$]*)/g)) {
    const property = match[1]
    const lineNumber = lineNumberAt(source, match.index)
    if (property !== 'setProperty' && property !== 'removeProperty') {
      fail(
        file,
        lineNumber,
        `禁止直接写 element.style.${property}；动态布局请使用 CSS custom property`
      )
      continue
    }
    if (property === 'setProperty') {
      const line = source.split('\n')[lineNumber - 1]
      if (!/\.style\.setProperty\(\s*['"]--/.test(line)) {
        fail(file, lineNumber, 'style.setProperty() 仅允许设置以 -- 开头的 CSS custom property')
      }
    }
  }

  for (const match of source.matchAll(/setAttribute\(\s*['"]style['"]/g)) {
    fail(
      file,
      lineNumberAt(source, match.index),
      '禁止写入 style attribute；动态布局请使用 CSS custom property'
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
      fail(file, lineNumberAt(source, match.index), '裸颜色仅允许定义在 styles/tokens.css')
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
      fail(file, lineNumber, '!important 仅允许用于 reduced-motion 全局降级')
    }
  }
}

const sourceFiles = (
  await Promise.all(sourceRoots.map((directory) => filesUnder(directory, '.ts')))
).flat()
const cssFiles = await filesUnder(stylesRoot, '.css')
await Promise.all([...sourceFiles.map(checkTypeScript), ...cssFiles.map(checkCss)])

if (failures.length > 0) {
  console.error('Renderer UI 规范检查失败：')
  failures.sort().forEach((failure) => console.error(`- ${failure}`))
  process.exitCode = 1
} else {
  console.log(`Renderer UI 规范检查通过（${sourceFiles.length} TS，${cssFiles.length} CSS）`)
}
