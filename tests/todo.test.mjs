import test from 'node:test'
import assert from 'node:assert/strict'

const { normalizeTodos, todoSummary } = await import('../src/shared/todo.ts')

test('待办规整：去空、限 20 条、done 归一成布尔', () => {
  const items = normalizeTodos([
    { text: ' 读方案 ', done: 1 },
    { text: '   ', done: false },
    { text: '改代码' }
  ])
  assert.equal(items.length, 2)
  assert.deepEqual(items[0], { text: '读方案', done: true })
  assert.deepEqual(items[1], { text: '改代码', done: false })
  const many = normalizeTodos(Array.from({ length: 30 }, (_, i) => ({ text: `t${i}` })))
  assert.equal(many.length, 20)
})

test('待办文本：完成数 + [x]/[ ] 行', () => {
  const s = todoSummary([
    { text: 'a', done: true },
    { text: 'b', done: false }
  ])
  assert.equal(s.total, 2)
  assert.equal(s.done, 1)
  assert.match(s.text, /1\/2 完成/)
  assert.match(s.text, /\[x\] a/)
  assert.match(s.text, /\[ \] b/)
})

test('待办：非数组输入返回空清单', () => {
  assert.deepEqual(normalizeTodos(null), [])
  assert.deepEqual(normalizeTodos({ text: 'x' }), [])
})
