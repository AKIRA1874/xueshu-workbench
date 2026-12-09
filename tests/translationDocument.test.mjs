import { test } from 'node:test'
import assert from 'node:assert/strict'

const {
  buildTranslationDocument,
  buildTranslationSegments,
  termConflicts,
  applyTermFix,
  pendingSegmentIndexes,
  mergeSubset
} = await import('../src/shared/translationDocument.ts')

test('TranslationDocument：旧 out 按当前切分补齐，尾巴译文不丢', () => {
  const text = '第一段。\n\n第二段。'
  const doc = buildTranslationDocument({
    id: 'td-1',
    name: '测试',
    text,
    out: ['一', '二', '多出来的旧尾巴'],
    target: '中文',
    style: 'academic'
  })
  assert.equal(doc.schemaVersion, 3)
  assert.equal(doc.segments.length, 3)
  assert.equal(doc.segments[1].status, 'done')
  assert.equal(doc.segments[2].target, '多出来的旧尾巴')
})

test('段状态：有译文 done，空 todo，失败且空 failed', () => {
  const segs = buildTranslationSegments('甲。\n\n乙。', ['译甲', ''], { 1: true })
  assert.equal(segs[0].status, 'done')
  assert.equal(segs[1].status, 'failed')
  assert.equal(segs[1].error, '这一段没有译出来')
})

test('术语冲突与一键修正：只报缺约定译法的段，替换不改其他段', () => {
  const segs = buildTranslationSegments('retrieval augmented generation 很重要。\n\n无关段落。', [
    '检索增强生成很重要。',
    '无关段落。'
  ])
  const terms = [{ src: 'retrieval', dst: '检索' }]
  const conflicts = termConflicts(segs, terms)
  assert.equal(conflicts.length, 0)

  const bad = buildTranslationSegments('retrieval augmented generation 很重要。', ['RAG 很重要。'])
  assert.deepEqual(termConflicts(bad, terms)[0].missing, ['检索'])
  assert.equal(applyTermFix('retrieval augmented generation 很重要。', terms), '检索 augmented generation 很重要。')
})

test('C-07 中断续译：只补缺段，已完成段原样合回', () => {
  const parts = ['第一段。', '第二段。', '第三段。']
  const out = ['译一', '', '译三']
  const missing = pendingSegmentIndexes(parts, out, parts)
  assert.deepEqual(missing, [1])
  const merged = mergeSubset(parts, out, missing, ['译二'])
  assert.deepEqual(merged, ['译一', '译二', '译三'])
  // 原文变了：即便旧译文还在，也必须重译这一段
  assert.deepEqual(pendingSegmentIndexes(['改过的第一段。', '第二段。'], ['译一', '译二'], parts), [0])
})
