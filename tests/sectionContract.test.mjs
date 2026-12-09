import { test } from 'node:test'
import assert from 'node:assert/strict'

const {
  normalizeSectionContract,
  compileSectionBudget,
  validateSectionOutput
} = await import('../src/shared/sectionContract.ts')

test('SectionContract：600 → 540–660，非法目标被夹到 100–20000', () => {
  const c = normalizeSectionContract({ targetChars: 600 })
  assert.equal(c.targetChars, 600)
  assert.equal(c.minChars, 540)
  assert.equal(c.maxChars, 660)
  assert.equal(normalizeSectionContract({ targetChars: -1 }).targetChars, 100)
  assert.equal(normalizeSectionContract({ targetChars: 99999 }).targetChars, 20000)
})

test('预算编译器：块预算之和严格等于目标，每块有硬 maxTokens', () => {
  for (const target of [200, 600, 900, 1500]) {
    const b = compileSectionBudget(target)
    assert.equal(b.blocks.reduce((n, x) => n + x.target, 0), target)
    assert.ok(b.blocks.length >= 2 && b.blocks.length <= 6)
    for (const x of b.blocks) assert.ok(x.hardMaxTokens > x.target)
  }
  const b = compileSectionBudget(600)
  assert.equal(b.blocks.length, 3)
  assert.deepEqual(b.blocks.map((x) => x.target), [200, 200, 200])
})

test('验收：字数、完整句、必引、术语各自能报问题，全部满足才 ok', () => {
  const c = normalizeSectionContract({ targetChars: 600, requiredRefs: ['lewis2020rag'] })
  const ok = validateSectionOutput(
    `${'本文讨论检索增强生成的应用边界。'.repeat(40)}[@lewis2020rag]`,
    c,
    { glossary: [{ src: 'retrieval', dst: '检索' }] }
  )
  assert.equal(ok.ok, true, ok.issues.join('; '))

  const short = validateSectionOutput('太短。', c)
  assert.equal(short.ok, false)
  assert.ok(short.issues.some((x) => x.includes('字数偏少')))

  const noCite = validateSectionOutput('本文讨论检索增强生成的应用边界。'.repeat(40), c)
  assert.ok(noCite.issues.some((x) => x.includes('缺少必引')))

  const noTerm = validateSectionOutput(`retrieval ${'本文讨论应用边界。'.repeat(40)}[@lewis2020rag]`, c, {
    glossary: [{ src: 'retrieval', dst: '检索' }]
  })
  assert.ok(noTerm.issues.some((x) => x.includes('术语未按译名')))
})
