import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const css = readFileSync(path.join(root, 'src/renderer/src/styles.css'), 'utf8').replace(/\r\n/g, '\n')
const block = css.match(/:root\s*\{([\s\S]*?)\n\}/)
if (!block) {
  console.error('找不到 :root token 段')
  process.exit(1)
}

const vars = new Map()
for (const line of block[1].split('\n')) {
  const m = line.match(/--([a-z0-9-]+)\s*:\s*([^;]+);/i)
  if (m) vars.set(m[1], m[2].trim())
}

function rgb(hex) {
  const h = hex.replace('#', '')
  if (![3, 6].includes(h.length)) return null
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16))
}

function lum(hex) {
  const c = rgb(hex)
  if (!c) return null
  const [r, g, b] = c.map((v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(a, b) {
  const la = lum(a)
  const lb = lum(b)
  if (la === null || lb === null) return null
  const hi = Math.max(la, lb)
  const lo = Math.min(la, lb)
  return (hi + 0.05) / (lo + 0.05)
}

const pairs = [
  ['text', 'bg', 7],
  ['text', 'panel', 7],
  ['text-2', 'panel', 4.5],
  ['muted', 'bg', 4.5],
  ['muted', 'panel', 4.5],
  ['muted-2', 'bg', 4.5],
  ['muted-2', 'panel', 4.5],
  ['muted-3', 'bg', 4.5],
  ['accent', 'bg', 4.5],
  ['err', 'bg', 4.5],
  ['ok', 'bg', 4.5],
  ['warn', 'bg', 4.5]
]

let failed = 0
for (const [fg, bg, min] of pairs) {
  const a = vars.get(fg)
  const b = vars.get(bg)
  const ratio = a && b ? contrast(a, b) : null
  const ok = ratio !== null && ratio >= min
  if (!ok) failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${fg} on ${bg}: ${ratio === null ? 'n/a' : ratio.toFixed(2)} (min ${min})`)
}

if (failed) {
  console.error(`对比度不达标 ${failed} 项`)
  process.exit(1)
}
console.log(`对比度审计通过：${pairs.length} 组`)
