import test from 'node:test'
import assert from 'node:assert/strict'

const { diffConfig } = await import('../src/shared/configDiff.ts')

test('配置补丁：只带真正改动的字段，嵌套对象逐层收敛', () => {
  const base = { ui: { theme: 'dark', fontScale: 1 }, paper: { words: 600 }, providers: [{ id: 'a' }] }
  const next = { ui: { theme: 'light', fontScale: 1 }, paper: { words: 600 }, providers: [{ id: 'a' }] }
  const patch = diffConfig(base, next)
  assert.deepEqual(patch, { ui: { theme: 'light' } })
})

test('配置补丁：没变就是空补丁，不会整份回灌', () => {
  const base = { ui: { theme: 'dark' }, workspace: { roots: ['D:/a'] } }
  assert.deepEqual(diffConfig(base, { ...base }), {})
})

test('配置补丁：数组改动整段带上（供应商列表无法按元素语义合并）', () => {
  const base = { providers: [{ id: 'a', key: 'k1' }] }
  const next = { providers: [{ id: 'a', key: 'k2' }] }
  assert.deepEqual(diffConfig(base, next), { providers: next.providers })
})

test('配置补丁：新增字段会被带上，缺字段不会被发成 undefined', () => {
  const base = { a: 1 }
  const next = { a: 1, b: 2 }
  assert.deepEqual(diffConfig(base, next), { b: 2 })
})
