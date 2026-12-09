import test from 'node:test'
import assert from 'node:assert/strict'

const { blockDiff, diffBlockText } = await import('../src/shared/diffText.ts')

test('diff：单行替换只显示 -/+ 与一行上下文', () => {
  const d = blockDiff('a\nb\nc', 'a\nB\nc')
  assert.equal(d.changed, true)
  assert.deepEqual(d.lines.map((l) => l.sign), [' ', '-', '+', ' '])
  assert.equal(d.removed, 1)
  assert.equal(d.added, 1)
})

test('diff：内容相同不产生预览', () => {
  const d = blockDiff('a\nb', 'a\nb')
  assert.equal(d.changed, false)
  assert.equal(diffBlockText('a\nb', 'a\nb'), '')
})

test('diff：超长差异会截断并标注', () => {
  const before = Array.from({ length: 60 }, (_, i) => `old-${i}`).join('\n')
  const after = Array.from({ length: 60 }, (_, i) => `new-${i}`).join('\n')
  const d = blockDiff(before, after, 20)
  assert.equal(d.truncated, true)
  assert.ok(d.lines.some((l) => l.text.includes('差异过长')))
})

test('diff 文本：带标题与 -/+ 前缀', () => {
  const t = diffBlockText('x\ny', 'x\nz')
  assert.match(t, /改动预览/)
  assert.match(t, /- y/)
  assert.match(t, /\+ z/)
})
