import test from 'node:test'
import assert from 'node:assert/strict'

const { activeMention, applyMention, usedRefs, stripTokens } = await import('../src/shared/mentions.ts')

test('@ 触发：末尾的 @ 词可取到查询串', () => {
  assert.deepEqual(activeMention('看看 @论'), { start: 3, q: '论' })
  assert.deepEqual(activeMention('@'), { start: 0, q: '' })
})

test('@ 触发：邮箱与带空格的 @ 词不算', () => {
  assert.equal(activeMention('mail user@example.invalid'), null)
  assert.equal(activeMention('@foo bar'), null)
  assert.equal(activeMention('没有 at'), null)
})

test('选中后把 @ 词换成完整 token 并保留后半句', () => {
  const out = applyMention('请参考 @论 这段', 4, '论文A')
  assert.equal(out, '请参考 @论文A 这段')
})

test('只附被用到的引用；正文里去掉 token', () => {
  const refs = [
    { token: '@论文A', kind: 'paper', id: 'p1', label: '论文A' },
    { token: '@素材B', kind: 'snippet', id: 's1', label: '素材B' }
  ]
  const text = '改一下 @论文A 的引言'
  assert.deepEqual(usedRefs(text, refs).map((r) => r.id), ['p1'])
  assert.equal(stripTokens(text, refs), '改一下 的引言')
})
