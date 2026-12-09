import test from 'node:test'
import assert from 'node:assert/strict'

const { acceptSection, blockWithin, blockTarget, duplicateParagraphs, lintProse, consistencyIssues, shouldPrefetch } = await import(
  '../src/shared/paperText.ts'
)

test('单节验收：差 10% 以内算过，超一点就算不过', () => {
  assert.equal(acceptSection(5000, 5000).ok, true)
  assert.equal(acceptSection(4500, 5000).ok, true)
  assert.equal(acceptSection(5500, 5000).ok, true)
  assert.equal(acceptSection(4400, 5000).ok, false)
  assert.equal(acceptSection(5600, 5000).ok, false)
})

test('块级 ±15%：1200 的块，1020–1380 都算正常', () => {
  assert.equal(blockWithin(1200, 1200), true)
  assert.equal(blockWithin(1020, 1200), true)
  assert.equal(blockWithin(1380, 1200), true)
  assert.equal(blockWithin(1019, 1200), false)
})

test('动态块目标：写多了后面回落，写少了后面回调，且夹在 220–1350', () => {
  assert.equal(blockTarget(3000, 3), 1000)
  assert.equal(blockTarget(2400, 3), 800)
  assert.equal(blockTarget(5000, 3), 1350) // 上限，不暴涨
  assert.equal(blockTarget(100, 3), 220) // 下限，不写半句
  assert.equal(blockTarget(0, 0), 220)
})

test('相邻段重复：与前面高度重合的段被点出来，正常推进的段不点', () => {
  const a =
    '数字金融通过缓解流动性约束与提升支付便利性两条渠道影响家庭消费，本文用面板固定效应模型检验这一机制，并控制收入、年龄与教育水平。'
  const text = [
    a,
    '第二节说明样本来源：某市 2019 至 2023 年的家庭追踪调查，剔除缺失值后保留 3480 户。',
    a
  ].join('\n\n')
  assert.deepEqual(duplicateParagraphs(text), [2])
  assert.deepEqual(duplicateParagraphs('短。\n\n另一段。'), [])
})

test('提前发下一块：写到 80% 才触发，没有下一块不触发', () => {
  assert.equal(shouldPrefetch(800, 1000, true), true)
  assert.equal(shouldPrefetch(799, 1000, true), false)
  assert.equal(shouldPrefetch(1200, 1000, false), false)
})

test('文风 lint：科普腔/教学腔/对读者说话被抓出来，正常句子不误伤', () => {
  const text = '众所周知，数字金融发展迅速。接下来我们看看样本。读者可能会问样本量。'
  const hits = lintProse(text)
  assert.equal(hits.length, 3)
  assert.deepEqual(
    hits.map((h) => h.phrase),
    ['众所周知', '接下来我们', '读者可能']
  )
  assert.deepEqual(lintProse('样本覆盖 12 个省，共 3480 户家庭。'), [])
})

test('一致性：引用不存在的 key 被点出，存在的 key 不点', () => {
  const issues = consistencyIssues(
    [{ id: 's1', title: '引言', content: '已有研究见 [@wang2020]，另有 [@li2019]。' }],
    ['wang2020']
  )
  assert.equal(issues.length, 1)
  assert.equal(issues[0].kind, '引用')
  assert.match(issues[0].detail, /li2019/)
})

test('一致性：图表编号重复与跳号都被点出', () => {
  const issues = consistencyIssues(
    [
      { id: 's1', title: '方法', content: '见图 1 与图 2，表 1 给出变量。' },
      { id: 's2', title: '结果', content: '见图 2 与图 4。' }
    ],
    []
  )
  assert.ok(issues.some((i) => i.detail.includes('图 2 重复')))
  assert.ok(issues.some((i) => i.detail.includes('图 编号从 2 跳到 4')))
})

test('一致性：本文 / 本研究混用被点出', () => {
  const issues = consistencyIssues(
    [
      { id: 's1', title: '引言', content: '本文关注数字金融。' },
      { id: 's2', title: '结论', content: '本研究认为效应有限。' }
    ],
    []
  )
  assert.equal(issues.length, 1)
  assert.equal(issues[0].kind, '自称')
})
