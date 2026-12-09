import test from 'node:test'
import assert from 'node:assert/strict'

const { dropRedundantTail, finalizeSectionText } = await import('../src/shared/paperText.ts')

test('收尾不截断：超长正文原样保留，不产生半句话', () => {
  const body = `${'这是一个完整的句子。'.repeat(400)}最后一句也完整。`
  const out = finalizeSectionText(body, '引言', 500, 'zh')
  assert.equal(out, body)
  assert.ok(out.endsWith('最后一句也完整。'))
})

test('收尾去掉模型复述的节标题', () => {
  const out = finalizeSectionText('2.1 研究问题\n\n正文从这里开始。', '研究问题')
  assert.equal(out, '正文从这里开始。')
})

test('收尾去掉“以下是正文”这类过程话，但不动正文里的同名词', () => {
  const out = finalizeSectionText('以下是本节正文：\n\n以下是正文这一说法在文中出现时不应被删。', '引言')
  assert.ok(out.startsWith('以下是正文这一说法'), out)
})

test('收尾去掉代码围栏', () => {
  const out = finalizeSectionText('```markdown\n正文内容。\n```', '引言')
  assert.equal(out, '正文内容。')
})

// 超出目标的处理：只删整段、只删重复，不改写不截断
const P = '本研究以三所高校的问卷数据为基础，样本量为四百二十份，有效率九成以上。'.repeat(3)

test('超字数：结尾整段与前面高度重复时，整段删掉而不是改写', () => {
  const body = [
    '第一节说明研究背景与问题的由来，并交代本文的论证路线。'.repeat(4),
    P,
    '第三节讨论方法的适用边界，指出两类可能的偏差来源。'.repeat(4),
    P
  ].join('\n\n')
  const { text, dropped } = dropRedundantTail(body, 320)
  assert.equal(dropped, 1)
  assert.ok(!text.endsWith(P), '重复的那一段应整段删除')
  assert.ok(text.endsWith('两类可能的偏差来源。'), '保留下来的正文结尾必须是完整的句子')
})

test('超字数：没有重复段落时原样保留，不删不截', () => {
  const body = [
    '背景部分交代问题的由来与既有研究的空白。'.repeat(4),
    '方法部分说明样本、变量与建模步骤的具体安排。'.repeat(4),
    '结果部分给出三组对照数据并标注显著水平。'.repeat(4),
    '讨论部分比较两类解释路径的适用条件与局限。'.repeat(4)
  ].join('\n\n')
  const { text, dropped } = dropRedundantTail(body, 300)
  assert.equal(dropped, 0)
  assert.equal(text, body.trim())
})

test('超字数：删到低于目标九成时停手，宁可超也不缺', () => {
  const body = [
    '背景部分交代问题的由来。'.repeat(3),
    '方法部分说明样本与变量。'.repeat(3),
    '结果部分给出对照数据。'.repeat(3),
    P
  ].join('\n\n')
  const { dropped } = dropRedundantTail(body, 600)
  assert.equal(dropped, 0)
})
