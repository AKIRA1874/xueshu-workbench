import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { register } from './helpers/ts-loader.mjs'
import { textOf } from './helpers/test-env.mjs'

register()
const { default: PaperToolbar, toolbarAction, TOOLBAR_LABEL, PaperSelectionActions, paperSelectionRange } = await import('../src/renderer/src/PaperToolbar.tsx')
const { default: PaperMaterials } = await import('../src/renderer/src/PaperMaterials.tsx')
const { default: PaperEmptyState } = await import('../src/renderer/src/PaperEmptyState.tsx')
const { default: RewriteCompare, sentenceDiff } = await import('../src/renderer/src/RewriteCompare.tsx')
const { linkNumbersToSources, unsourcedStats } = await import('../src/shared/paperText.ts')

function descendants(element, predicate) {
  if (!element || typeof element !== 'object') return []
  const children = React.Children.toArray(element.props?.children)
  return [...(predicate(element) ? [element] : []), ...children.flatMap((child) => descendants(child, predicate))]
}

const noop = () => undefined
const toolbarProps = {
  stage: '写作', moreOpen: false, onToggleMore: noop, onPrimary: noop, onStop: noop,
  onRewrite: noop, onWriteAll: noop, onTranslate: noop, briefOn: false,
  onToggleBrief: noop, instrOn: false, onToggleInstr: noop
}

test('B-06 五种写作状态各有且只有一个主操作；次级菜单不增加主按钮', () => {
  const states = [
    [{ running: true, hasResume: true, empty: true, underTarget: true }, 'running'],
    [{ running: false, hasResume: true, empty: false, underTarget: true }, 'resume'],
    [{ running: false, hasResume: false, empty: true, underTarget: true }, 'generate'],
    [{ running: false, hasResume: false, empty: false, underTarget: true }, 'continue'],
    [{ running: false, hasResume: false, empty: false, underTarget: false }, 'polish']
  ]
  for (const [state, expected] of states) {
    const action = toolbarAction(state)
    assert.equal(action, expected)
    for (const moreOpen of [false, true]) {
      const element = PaperToolbar({ ...toolbarProps, action, moreOpen })
      const primary = descendants(element, (e) => e.type === 'button' && /\bprimary\b/.test(e.props.className ?? ''))
      assert.equal(primary.length, 1, `${action}/${moreOpen}`)
      assert.equal(primary[0].props.children, TOOLBAR_LABEL[action])
      assert.ok(!textOf(renderToStaticMarkup(element)).includes('组装全文'))
    }
  }
})

test('B-06 主操作、停止和重写按钮分别调用正确处理函数', () => {
  const called = []
  const props = { ...toolbarProps, onPrimary: () => called.push('primary'), onStop: () => called.push('stop'), onRewrite: () => called.push('rewrite') }
  const normal = PaperToolbar({ ...props, action: 'resume', moreOpen: true })
  descendants(normal, (e) => e.type === 'button' && e.props.children === '继续')[0].props.onClick()
  descendants(normal, (e) => e.type === 'button' && React.Children.toArray(e.props.children).includes('重写本节'))[0].props.onClick()
  const running = PaperToolbar({ ...props, action: 'running' })
  descendants(running, (e) => e.type === 'button' && e.props.children === '停止')[0].props.onClick()
  assert.deepEqual(called, ['primary', 'rewrite', 'stop'])
})

test('B-06 重复选中文字必须用 DOM 可见偏移定位，缺少偏移时拒绝歧义', () => {
  const source = '重复短句，重复短句'
  assert.equal(paperSelectionRange(source, '重复短句'), null)
  const second = paperSelectionRange(source, '重复短句', 5, source)
  assert.deepEqual(second, [5, 9])
  assert.equal(source.slice(...second), '重复短句')
})

test('B-06 富文本跨行选区映射跨过源码换行而不吞后续文字', () => {
  const source = '甲乙\n丙丁'
  const range = paperSelectionRange(source, '乙丙', 1, '甲乙丙丁')
  assert.deepEqual(range, [1, 4])
  assert.equal(source.slice(...range), '乙\n丙')
})

test('B-06 格式边界只允许安全替换，拒绝只跨进或跨出格式的选区', () => {
  const source = '前 **粗体** 后'
  const rendered = '前 粗体 后'
  const whole = paperSelectionRange(source, rendered, 0, rendered)
  assert.ok(whole)
  assert.equal(`${source.slice(0, whole[0])}替换${source.slice(whole[1])}`, '替换')

  const inside = paperSelectionRange(source, '粗体', 2, rendered)
  assert.ok(inside)
  assert.equal(`${source.slice(0, inside[0])}替换${source.slice(inside[1])}`, '前 **替换** 后')
  assert.equal(paperSelectionRange(source, '粗体 后', 2, rendered), null)
})

test('B-06 未配对星号、波浪号与插入符按可见普通字符保留', () => {
  const source = '普通*星号、~波浪、^插入符'
  assert.deepEqual(paperSelectionRange(source, source, 0, source), [0, source.length])
  assert.equal(paperSelectionRange('*a** foo', 'foo', 3, 'a* foo'), null)
})

test('B-06 选区上下文操作保留原生选区并连接翻译、润色、存素材', () => {
  const called = []
  const element = PaperSelectionActions({
    onTranslate: () => called.push('translate'),
    onPolish: () => called.push('polish'),
    onSave: () => called.push('save')
  })
  const html = renderToStaticMarkup(element)
  assert.match(html, /aria-label="选中文字操作"/)
  assert.ok(textOf(html).includes('翻译这段'))
  assert.ok(textOf(html).includes('AI 润色'))
  assert.ok(textOf(html).includes('存素材'))
  assert.match(html, /课题素材/)
  assert.doesNotMatch(html, /项目素材/)
  assert.equal((html.match(/<button/g) ?? []).length, 3)
  let prevented = false
  element.props.onMouseDown({ preventDefault: () => { prevented = true } })
  for (const label of ['翻译这段', 'AI 润色', '存素材']) {
    descendants(element, (e) => e.type === 'button' && e.props.children === label)[0].props.onClick()
  }
  assert.equal(prevented, true)
  assert.deepEqual(called, ['translate', 'polish', 'save'])
})

test('B-06 重写对照显示原稿、新稿及句级改动，恢复按钮还原原文', () => {
  const original = '原来的论点。保留的证据。'
  let content = '新的论点。保留的证据。'
  const diff = sentenceDiff(original, content)
  assert.equal(diff.added, 1)
  assert.equal(diff.removed, 1)
  const element = RewriteCompare({ title: '引言', before: original, after: content, onRestore: () => { content = original }, onKeep: noop })
  const html = renderToStaticMarkup(element)
  assert.match(html, /pp-rewrite-gone/)
  assert.match(html, /pp-rewrite-fresh/)
  assert.ok(textOf(html).includes('原来的论点。'))
  assert.ok(textOf(html).includes('新的论点。'))
  descendants(element, (e) => e.type === 'button' && e.props.children === '恢复原稿')[0].props.onClick()
  assert.equal(content, original)
})

test('B-06 重写新增或删除重复句仍在对照中计数', () => {
  const addition = sentenceDiff('原句。', '原句。原句。')
  assert.equal(addition.added, 1)
  assert.deepEqual(addition.after.map((s) => s.fresh), [false, true])
  const removal = sentenceDiff('原句。原句。', '原句。')
  assert.equal(removal.removed, 1)
  assert.deepEqual(removal.before.map((s) => s.gone), [false, true])
})

test('G-01 空论文和开题报告只有一个主操作，写清起步方法与交付结果', () => {
  for (const kind of ['paper', 'proposal']) {
    for (const hasSections of [true, false]) {
      const element = PaperEmptyState({ kind, hasSections, onStart: noop, onOutline: noop })
      const html = renderToStaticMarkup(element)
      const text = textOf(html)
      assert.match(html, /role="region" aria-label="开始写作"/)
      assert.ok(text.includes(kind === 'proposal' ? '开题报告还没有正文' : '论文还没有正文'))
      assert.ok(text.includes('先填写题目'))
      assert.ok(text.includes('预览并导出全文'))
      const buttons = descendants(element, (e) => e.type === 'button')
      assert.equal(buttons.length, 2)
      assert.equal(buttons.filter((e) => /\bprimary\b/.test(e.props.className)).length, 1)
      assert.equal(buttons[0].props.children, hasSections ? '开始写作' : '＋ 加一节')
    }
  }
})

test('G-01 空稿主操作和生成大纲分别调用对应处理函数', () => {
  const called = []
  const element = PaperEmptyState({
    hasSections: false,
    onStart: () => called.push('start'),
    onOutline: () => called.push('outline')
  })
  const buttons = descendants(element, (e) => e.type === 'button')
  buttons[0].props.onClick()
  assert.deepEqual(called, ['start'])
  buttons[1].props.onClick()
  assert.deepEqual(called, ['start', 'outline'])
})

test('B-05 数字只匹配完整数值，312不误连1312、0.14不误连10.14', () => {
  const links = linkNumbersToSources('本研究纳入312家机构，相关系数为0.14，另有42人。', [
    { text: '纳入1312家机构，相关系数为10.14。' },
    { text: '样本包括312家机构，相关系数0.14。' }
  ])
  assert.equal(links.find((n) => n.value === '312')?.source, 1)
  assert.equal(links.find((n) => n.value === '0.14')?.source, 1)
  assert.equal(links.find((n) => n.value === '42')?.source, undefined)
  const falseLinks = linkNumbersToSources('样本312家，系数0.14。', [{ text: '共1312家，10.14。' }])
  assert.ok(falseLinks.every((n) => n.source === undefined))
})

test('B-05 句后空白不移动待核实位置，重复数字分别保留真实偏移', () => {
  const content = '样本312家。\n\n  对照样本312家。\n  r=0.73。'
  const hits = unsourcedStats(content)
  assert.equal(hits.length, 3)
  assert.ok(hits[1].index > hits[0].index)
  for (const hit of hits) assert.equal(content.slice(hit.index, hit.index + hit.quote.length), hit.quote)
})

test('B-05 数字正负号和单位不同不能互相作证，同值多来源须保留候选', () => {
  for (const [body, source] of [
    ['增长12%。', '增长12人。'], ['样本312家。', '样本312人。'], ['相关系数0.73。', '相关系数-0.73。'],
    ['预算3万元。', '人口3万人。'], ['样本312家。', '样本1,312家。'], ['系数1.2。', '系数1.2e-3。']
  ]) {
    assert.ok(linkNumbersToSources(body, [{ text: source }]).every((n) => n.source === undefined), `${body}/${source}`)
  }
  const ambiguous = linkNumbersToSources('样本312家。', [{ text: '甲样本312家。' }, { text: '乙样本312家。' }])[0]
  assert.equal(ambiguous.source, undefined, '同值不能自动认定第一份资料为来源')
  assert.deepEqual(ambiguous.candidates, [0, 1])
})

test('B-05 素材与译文数字都能打开来源，无来源统计进入待核实清单', () => {
  const sources = [
    { key: 'snippet', label: '调研素材', text: '样本312家。', excerpt: '样本312家。', canOpen: false },
    { key: 'translation', label: '译文第二段', text: '相关系数0.14。', excerpt: '相关系数0.14。', canOpen: true, docId: 'doc', segIndex: 1 }
  ]
  const html = renderToStaticMarkup(React.createElement(PaperMaterials, {
    content: '样本312家，相关系数0.14，p<0.01。', sources, onOpenSource: noop, onLocate: noop
  }))
  const text = textOf(html)
  assert.ok(text.includes('调研素材'))
  assert.ok(text.includes('译文第二段'))
  assert.ok(text.includes('待核实'))
  assert.ok(text.includes('0.01'))
  assert.equal((html.match(/>打开来源<\/button>/g) ?? []).length, 2)
  assert.doesNotMatch(html, /<button[^>]+disabled=""/)
})
