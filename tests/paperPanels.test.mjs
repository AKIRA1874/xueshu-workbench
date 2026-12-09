import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { register } from './helpers/ts-loader.mjs'
import { textOf } from './helpers/test-env.mjs'

register()
const { default: PaperMetadataPanel } = await import('../src/renderer/src/PaperMetadataPanel.tsx')
const { default: PaperCheckPanel } = await import('../src/renderer/src/PaperCheckPanel.tsx')
const { default: PaperReferencesPanel } = await import('../src/renderer/src/PaperReferencesPanel.tsx')

function descendants(element, predicate) {
  if (!React.isValidElement(element)) return []
  return [...(predicate(element) ? [element] : []), ...React.Children.toArray(element.props.children).flatMap((child) => descendants(child, predicate))]
}
const one = (tree, predicate) => {
  const found = descendants(tree, predicate)
  assert.equal(found.length, 1)
  return found[0]
}
const button = (tree, label) => one(tree, (e) => e.type === 'button' && textOf(renderToStaticMarkup(e)) === label)
const noop = () => {}
const doc = {
  id: 'paper', title: '原题目', abstract: '', author: '作者', affiliation: '单位', lang: 'zh', keywords: [],
  sections: [{ id: 'method', title: '方法', content: '已写正文。' }],
  refs: [{ key: 'survey', title: '调查资料', authors: ['甲'], year: '2026' }]
}

test('H-05 元信息面板字段写回当前文稿，弹窗操作不改正文', () => {
  let current = structuredClone(doc)
  const called = []
  const tree = PaperMetadataPanel({
    doc: current, totalChars: 5, sectionTarget: 600, terms: 2, saving: false, savedAt: 0,
    onPatch: (update) => { current = update(current) }, onStart: noop, onOutline: noop,
    onAbstract: () => called.push('abstract'), onCover: () => called.push('cover'), onGlossary: () => called.push('glossary')
  })
  one(tree, (e) => e.type === 'input' && e.props.placeholder === '论文题目').props.onChange({ target: { value: '修订题目' } })
  one(tree, (e) => e.type === 'input' && e.props.placeholder === '用分号分隔，3–6 个').props.onChange({ target: { value: '社区；治理,参与' } })
  button(tree, 'English').props.onClick()
  button(tree, 'AI 提炼').props.onClick()
  button(tree, '封面 未开启').props.onClick()
  button(tree, '术语库 2 条').props.onClick()
  assert.deepEqual([current.title, current.keywords, current.lang], ['修订题目', ['社区', '治理', '参与'], 'en'])
  assert.deepEqual(current.sections, doc.sections)
  assert.deepEqual(called, ['abstract', 'cover', 'glossary'])
})

test('H-05 核验问题保持章节、文献和摘要路由，重复数字用精确偏移定位', () => {
  const called = []
  const check = {
    stats: { chars: 5, cited: 1, refs: 1, empty: 0 },
    issues: [
      { code: 'section', target: 'method', quote: '312', message: '章节问题', level: 'warn' },
      { code: 'ref', target: 'survey', message: '文献问题', level: 'warn' },
      { code: 'abstract', target: 'abstract', message: '摘要问题', level: 'warn' }
    ],
    unsourced: [{ sectionId: 'method', sectionTitle: '方法', quote: '312', sentence: '第二处312家。', index: 24 }]
  }
  const tree = PaperCheckPanel({ doc, check, onCheck: () => called.push(['check']), onLocate: (...args) => called.push(['locate', ...args]), onReferences: () => called.push(['refs']), onMetadata: () => called.push(['meta']) })
  for (const label of ['章节问题', '文献问题', '摘要问题', '312', '重新核验']) button(tree, label).props.onClick()
  assert.deepEqual(called, [['locate', 'method', '312'], ['refs'], ['meta'], ['locate', 'method', '312', 24], ['check']])
})

test('H-05 文献面板按引用键插入和移除，拖入书架仅传文件路径', async () => {
  const called = []
  const library = { books: [], query: '', hits: [], busy: false, message: '', setQuery: noop, search: noop, context: noop, remove: noop, importBooks: async (paths) => called.push(['books', paths]) }
  const tree = PaperReferencesPanel({ refs: doc.refs, numbers: new Map([['survey', 1]]), canInsert: true, library, onImport: () => called.push(['bib']), onRemove: (key) => called.push(['remove', key]), onInsert: (key) => called.push(['insert', key]), onQuote: noop })
  button(tree, '插入 [@survey]').props.onClick()
  one(tree, (e) => e.type === 'button' && e.props.title === '移除').props.onClick()
  button(tree, '导入 BibTeX').props.onClick()
  let prevented = false
  await one(tree, (e) => e.props.className === 'pp-shelf').props.onDrop({ preventDefault: () => { prevented = true }, dataTransfer: { files: [{ path: 'memory://book.pdf' }, {}] } })
  assert.equal(prevented, true)
  assert.deepEqual(called, [['insert', 'survey'], ['remove', 'survey'], ['bib'], ['books', ['memory://book.pdf']]])
  assert.match(renderToStaticMarkup(tree), /pp-ref-no[^>]*>1</)
})
