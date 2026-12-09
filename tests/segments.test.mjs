import test from 'node:test'
import assert from 'node:assert/strict'

const { splitSegments, alignOut } = await import('../src/shared/segments.ts')

test('软换行合并：行尾没有终止标点就接回上一行', () => {
  const out = splitSegments('第一行没有句号\n第二行接着写。\n\n第三段。')
  assert.equal(out.length, 2)
  assert.equal(out[0], '第一行没有句号第二行接着写。')
  assert.equal(out[1], '第三段。')
})

test('空行分段：没有空行的硬换行仍属于同一段', () => {
  const out = splitSegments('第一段写完。\n第二行还是这一段。\n\n第三段。')
  assert.equal(out.length, 2)
  assert.equal(out[0], '第一段写完。第二行还是这一段。')
})

test('英文软换行补空格，不把两个单词粘在一起', () => {
  const out = splitSegments('This sentence is split\nacross lines without a period\n\nNext paragraph.')
  assert.equal(out.length, 2)
  assert.ok(out[0].includes('split across'), out[0])
})

test('超长段落按句号切开，且每段不超过 1200 字', () => {
  const sentence = `${'测试句子内容'.repeat(20)}。`
  const long = sentence.repeat(20)
  const out = splitSegments(long)
  assert.ok(out.length > 1)
  for (const s of out) assert.ok(s.length <= 1200, `segment too long: ${s.length}`)
})

test('同一篇原文反复切分，段数与内容完全一致', () => {
  const src = '甲段没有句号\n继续写。\n\n乙段。\n丙段。\n\n\n丁段很长'.repeat(3)
  const a = splitSegments(src)
  const b = splitSegments(src)
  assert.deepEqual(a, b)
})

test('旧译文 out 按段补齐：短的补空串，多的尾巴保留，不改入参', () => {
  const text = '第一段。\n\n第二段。\n\n第三段。'
  const old = ['一']
  const next = alignOut(old, text)
  assert.equal(next.length, 3)
  assert.deepEqual(next, ['一', '', ''])
  // 入参不能被就地改掉：老数据还要按原样写回别的字段
  assert.deepEqual(old, ['一'])
})

test('旧译文 out 已经够长：不截断，已译的字一个不丢', () => {
  const text = '第一段。\n\n第二段。'
  const old = ['一', '二', '三（多出来的）']
  assert.deepEqual(alignOut(old, text), ['一', '二', '三（多出来的）'])
})
