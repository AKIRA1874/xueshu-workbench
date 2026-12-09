/**
 * B-04：质量门要覆盖「字数超标、无来源统计、段内重复」。
 * 样本按台账里的实测产物构造：目标 600 字的一节写出三千多字，里面的 r=0.73、p<0.01、「2020—2023 年追踪分析」都没有引用。
 * 旧版核验对这样一份产物只报了摘要为空、关键词少。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { register } from './helpers/ts-loader.mjs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-check-'))
process.env.XUESHU_DATA_ROOT = path.join(tmp, 'data')
process.env.XUESHU_DATA_DIR = path.join(tmp, 'data')
register()

const { checkPaper } = await import('../src/main/paper.ts')
const { countPlainChars } = await import('../src/shared/markup.ts')
const { unsourcedStats, intraParagraphRepeats } = await import('../src/shared/paperText.ts')

const section = (id, title, content, target) => ({ id, title, level: 1, content, status: content ? 'draft' : 'todo', contract: { targetChars: target } })
const doc = (sections, extra = {}) => ({
  id: 'p1',
  title: '数字化投入与全要素生产率',
  author: '',
  affiliation: '',
  abstract: '',
  keywords: [],
  lang: 'zh',
  templateId: '',
  refs: [{ key: 'li2022', type: 'article', title: '数字化与生产率', authors: ['李某'], year: '2022', container: '经济研究', volume: '', issue: '', pages: '', publisher: '', doi: '', url: '' }],
  sections,
  ...extra
})

/** 台账里的那种产物：契约 600 字，写出三千多字，数字全都没有来源 */
const oversized = (() => {
  const statPara =
    '回归结果显示，数字化投入强度每提高一个标准差，全要素生产率相应提升，其中 r=0.73，p<0.01，2020—2023 年追踪分析进一步印证了这一结论。样本覆盖 312 家制造业企业。'
  const repeatPara =
    '本研究采用分层抽样的方法收集数据并据此检验假设。样本来自某市制造业企业的面板数据，剔除缺失值后保留 3480 户。本研究采用分层抽样的方法收集数据并据此检验假设。'
  const filler = Array.from(
    { length: 46 },
    (_, i) => `第${i + 1}点，数字化投入通过缓解融资约束与优化资源配置两条渠道作用于生产率，其边际效应在不同所有制企业之间存在明显差异，需要结合制度环境加以解释。`
  ).join('')
  return [statPara, repeatPara, filler].join('\n\n')
})()

const codes = (result) => result.issues.map((x) => x.code)

test('B-04 对「目标 600、写出三千多字」的产物核验：报出字数超标', async () => {
  const result = await checkPaper(doc([section('s1', '实证结果', oversized, 600)]))
  const over = result.issues.find((x) => x.code === 'length-over')
  assert.ok(over, `没有报字数超标：${codes(result).join(', ')}`)
  assert.equal(over.level, 'warn')
  assert.equal(over.target, 's1')
  assert.ok(over.message.includes(`${countPlainChars(oversized)} 字`), over.message)
  assert.ok(over.message.includes('660'), over.message)
})

test('B-04 无来源的统计：r=0.73、p<0.01、「2020—2023 年追踪分析」都被点出来，并逐条进入待核实清单', async () => {
  const result = await checkPaper(doc([section('s1', '实证结果', oversized, 600)]))
  const issue = result.issues.find((x) => x.code === 'unsourced-stat')
  assert.ok(issue, `没有报无来源统计：${codes(result).join(', ')}`)
  assert.equal(issue.target, 's1')
  const quotes = result.unsourced.map((u) => u.quote)
  for (const q of ['r=0.73', 'p<0.01', '2020—2023 年', '312 家']) {
    assert.ok(quotes.some((x) => x === q), `待核实清单里缺 ${q}：${quotes.join(' / ')}`)
  }
  assert.ok(result.unsourced.some((u) => u.sentence.includes('追踪分析')), '每一条都带着所在的那一句')
  assert.ok(result.unsourced.every((u) => u.sectionId === 's1' && u.sentence.length > 0), '每一条都能回到所在的那一句')
  // 报出的位置确实对得上：从 index 取出的片段就是命中的数字
  const first = result.unsourced[0]
  assert.ok(oversized.slice(first.index).startsWith(first.quote), `${first.quote} @ ${first.index}`)
})

test('B-04 段内重复：同一段里隔了几句又出现一遍的话被点出来', async () => {
  const result = await checkPaper(doc([section('s1', '研究设计', oversized, 3600)]))
  const issue = result.issues.find((x) => x.code === 'dup-in-paragraph')
  assert.ok(issue, `没有报段内重复：${codes(result).join(', ')}`)
  assert.equal(issue.target, 's1')
  assert.ok(issue.quote.includes('分层抽样的方法收集数据'), issue.quote)
  assert.match(issue.message, /第 2 段/)
})

test('B-04 达标的正文不误伤：字数在区间内、数字带引用、没有重复', async () => {
  const clean = [
    '2019—2023 年某市 312 家制造业企业的面板数据显示，数字化投入强度每提高 1 个标准差，全要素生产率提高约 0.14 个标准差（[@li2022]）。',
    '这一效应在国有企业中明显偏弱，预算软约束会削弱技术投入的边际回报，因此结论不能直接推广到全部所有制类型。'
  ].join('\n\n')
  const result = await checkPaper(doc([section('s1', '实证结果', clean, 130)], { abstract: '本文考察数字化投入对全要素生产率的影响。', keywords: ['数字化', '生产率', '面板数据'] }))
  for (const code of ['length-over', 'length-short', 'unsourced-stat', 'dup-in-paragraph']) {
    assert.ok(!codes(result).includes(code), `${code} 不该出现：${JSON.stringify(result.issues)}`)
  }
  assert.deepEqual(result.unsourced, [])
})

test('B-04 字数低于下限只提示（info），不算问题', async () => {
  const result = await checkPaper(doc([section('s1', '研究设计', '这一节只写了一句。', 600)]))
  const short = result.issues.find((x) => x.code === 'length-short')
  assert.ok(short)
  assert.equal(short.level, 'info')
  assert.ok(!codes(result).includes('length-over'))
})

test('摘要里没有来源的数字同样进待核实清单，落在 abstract 上', async () => {
  const result = await checkPaper(doc([section('s1', '研究设计', '正文。', 100)], { abstract: '样本为 312 家企业，回归系数显著（p<0.01）。' }))
  const abs = result.unsourced.filter((u) => u.sectionId === 'abstract')
  assert.ok(abs.length >= 2, JSON.stringify(result.unsourced))
  const issue = result.issues.find((x) => x.code === 'unsourced-stat' && x.target === 'abstract')
  assert.ok(issue)
})

test('纯函数：无来源统计不误伤图表编号、章节号、单独的年份与公式', () => {
  const text = '数据来源见表 1，模型设定见式 (3)，第 2 章已经说明。2019 年开始采集。样本量为 $n=300$。'
  assert.deepEqual(unsourcedStats(text), [])
  assert.deepEqual(unsourcedStats('系数为 0.42，p < 0.05。'), [{ quote: 'p < 0.05', sentence: '系数为 0.42，p < 0.05。', index: 9 }])
  // 一句里有几个数字就报几条，位置各自对得上
  const many = unsourcedStats('\n\n样本 312 家，r=0.73，p<0.01。')
  assert.deepEqual(
    many.map((m) => [m.quote, m.index]),
    [
      ['312 家', 5],
      ['r=0.73', 11],
      ['p<0.01', 18]
    ]
  )
  for (const m of many) assert.ok(`\n\n样本 312 家，r=0.73，p<0.01。`.slice(m.index).startsWith(m.quote), `${m.quote} @ ${m.index}`)
  assert.deepEqual(intraParagraphRepeats('第一句。第二句。第三句。'), [])
})

test.after(() => fs.rm(tmp, { recursive: true, force: true }))
