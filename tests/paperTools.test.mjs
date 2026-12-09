import test from 'node:test'
import assert from 'node:assert/strict'

const { paperTools } = await import('../src/main/paperTools.ts')

const ctx = {
  evidence: '【译文段】模型在低资源环境下仍能收敛。',
  glossary: [
    { src: 'large language model', dst: '大语言模型' },
    { src: 'retrieval augmentation', dst: '检索增强' }
  ],
  sections: [
    { title: '引言', content: '本文研究低资源场景下的写作辅助。' },
    { title: '方法', content: '' }
  ],
  outline: '1 引言\n2 方法',
  refs: '[1] @zhang2024 低资源写作'
}

const byName = (n) => paperTools(ctx).find((t) => t.name === n)

test('read_glossary：按关键词命中，留空返回全部', async () => {
  const t = byName('read_glossary')
  const all = await t.execute('1', {})
  assert.match(all.content[0].text, /大语言模型/)
  assert.equal(all.content[0].text.split('\n').length, 2)
  const hit = await t.execute('2', { query: 'retrieval' })
  assert.match(hit.content[0].text, /检索增强/)
  assert.doesNotMatch(hit.content[0].text, /大语言模型/)
})

test('read_glossary：查不到时明确说没有，不编造', async () => {
  const t = byName('read_glossary')
  const res = await t.execute('1', { query: '不存在的词' })
  assert.match(res.content[0].text, /没有匹配/)
})

test('read_evidence：没有证据时给明确提示', async () => {
  const t = paperTools({ ...ctx, evidence: '' }).find((x) => x.name === 'read_evidence')
  const res = await t.execute('1', {})
  assert.match(res.content[0].text, /没有挂证据/)
})

test('read_section：按标题取已写正文，未写的标出来', async () => {
  const t = byName('read_section')
  const res = await t.execute('1', { title: '方法' })
  assert.match(res.content[0].text, /还没写/)
  const intro = await t.execute('2', { title: '引言' })
  assert.match(intro.content[0].text, /低资源场景/)
})

test('read_outline：同时给出大纲与文献 key', async () => {
  const t = byName('read_outline')
  const res = await t.execute('1', {})
  assert.match(res.content[0].text, /1 引言/)
  assert.match(res.content[0].text, /@zhang2024/)
})
