import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

const root = process.cwd()

function contrast(hexA, hexB) {
  const rgb = (hex) => {
    const h = hex.replace('#', '')
    const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h
    return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16))
  }
  const lum = (hex) => {
    const [r, g, b] = rgb(hex).map((v) => {
      const s = v / 255
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const a = lum(hexA)
  const b = lum(hexB)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

test('D-01/D-05：token 段存在，正文与弱文字对比度 ≥4.5', () => {
  const css = readFileSync(path.join(root, 'src/renderer/src/styles.css'), 'utf8')
  const block = css.match(/:root\s*\{([\s\S]*?)\n\}/)
  assert.ok(block, 'styles.css 必须有 :root token 段')
  const vars = new Map()
  for (const line of block[1].split('\n')) {
    const m = line.match(/--([a-z0-9-]+)\s*:\s*(#[0-9a-f]{3,8})\s*;/i)
    if (m) vars.set(m[1], m[2])
  }
  for (const key of ['bg', 'panel', 'text', 'text-2', 'muted', 'muted-2', 'muted-3', 'accent']) {
    assert.ok(vars.get(key), `缺少 token --${key}`)
  }
  for (const [fg, bg] of [
    ['text', 'bg'],
    ['muted-2', 'panel'],
    ['muted-3', 'bg'],
    ['accent', 'bg']
  ]) {
    assert.ok(contrast(vars.get(fg), vars.get(bg)) >= 4.5, `${fg} on ${bg} 对比度不足`)
  }
})

test('D-01：token 段之外不再有一次性硬编码颜色', () => {
  const css = readFileSync(path.join(root, 'src/renderer/src/styles.css'), 'utf8')
  const rootEnd = css.indexOf('\n}', css.indexOf(':root')) + 2
  assert.ok(rootEnd > 2, 'styles.css 必须有 :root 段')
  const tail = css.slice(rootEnd)
  assert.equal(/#[0-9a-f]{3,8}\b/i.test(tail), false, 'token 段之外仍有硬编码颜色')
})

test('D-01：渲染层内联样式只用 token（论文白纸页除外）', () => {
  const dir = path.join(root, 'src/renderer/src')
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.tsx') && f !== 'PaperView.tsx')) {
    const src = readFileSync(path.join(dir, file), 'utf8')
    assert.ok(!/#[0-9a-f]{3,8}\b/i.test(src), `${file} 仍有内联硬编码颜色`)
  }
})

test('D-02：渲染层除 primitive 外不再直接写原生 select', () => {
  const dir = path.join(root, 'src/renderer/src')
  const files = readdirSync(dir).filter((f) => f.endsWith('.tsx') && f !== 'ui.tsx')
  for (const file of files) {
    const src = readFileSync(path.join(dir, file), 'utf8')
    assert.ok(!/<select[\s>]/.test(src), `${file} 仍有原生 select，应使用 ui.tsx 的 Select`)
  }
})
