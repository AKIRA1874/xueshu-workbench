import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { register } from './helpers/ts-loader.mjs'
import { textOf } from './helpers/test-env.mjs'

register()
const { default: PaperView } = await import('../src/renderer/src/PaperView.tsx')
const { default: PaperEmptyState } = await import('../src/renderer/src/PaperEmptyState.tsx')
const { default: PaperMetadataPanel } = await import('../src/renderer/src/PaperMetadataPanel.tsx')
const { default: PaperReferencesPanel } = await import('../src/renderer/src/PaperReferencesPanel.tsx')
const { default: PaperCheckPanel } = await import('../src/renderer/src/PaperCheckPanel.tsx')
const { default: RichEditor } = await import('../src/renderer/src/RichEditor.tsx')
const { default: PaperToolbar, PaperSelectionActions } = await import('../src/renderer/src/PaperToolbar.tsx')
const { default: PaperMaterials } = await import('../src/renderer/src/PaperMaterials.tsx')
const { default: RewriteCompare } = await import('../src/renderer/src/RewriteCompare.tsx')

const noop = () => {}
const emptyList = async () => []
const section = (id, title, content = '') => ({ id, title, content, level: 1, status: 'todo' })

// 沿用 TranslateView 的做法，只驱动页面本身的 hooks。内存 API 的 Promise 在下一轮渲染前完成。
function mount(t, sections, suggestOutline, options = {}) {
  let stored = {
    id: 'paper-g01', title: '试验设计', author: '', affiliation: '', abstract: '测试摘要', keywords: [],
    lang: 'zh', sections: structuredClone(sections), refs: [], templateId: '', projectId: '',
    kind: 'paper', pinned: false, createdAt: 1, updatedAt: 1
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const previousWindow = globalThis.window
  globalThis.window = {
    setTimeout, clearTimeout,
    api: {
      openPaper: async (id) => { assert.equal(id, stored.id); return structuredClone(stored) },
      savePaper: async (doc) => { stored = structuredClone(doc); return structuredClone(stored) },
      paperDraft: async () => null, clearPaperDraft: async () => true,
      listPapers: emptyList, libraryList: emptyList, getGlossary: emptyList,
      listTemplates: emptyList, glossaryLibs: emptyList,
      onPaperDelta: () => noop, onPaperStatus: () => noop, suggestOutline,
      paperSources: emptyList, gatherFacts: async () => ({ ok: true, cards: [] }),
      abortPaper: async () => true, savePaperDraft: async () => true,
      ...options.api
    }
  }

  const slots = []
  let index = 0
  let dirty = true
  let tree
  const effects = []
  const memo = (fn, deps) => {
    const i = index++
    const prior = slots[i]?.deps
    if (!deps || !prior || deps.length !== prior.length || deps.some((v, j) => !Object.is(v, prior[j]))) {
      slots[i] = { value: fn(), deps }
    }
    return slots[i].value
  }
  const hooks = {
    useState(initial) {
      const i = index++
      slots[i] ??= { value: typeof initial === 'function' ? initial() : initial }
      const slot = slots[i]
      slot.set ??= (update) => {
        const value = typeof update === 'function' ? update(slot.value) : update
        if (!Object.is(value, slot.value)) dirty = true
        slot.value = value
      }
      return [slot.value, slot.set]
    },
    useRef: (initial) => memo(() => ({ current: initial }), []),
    useMemo: memo,
    useCallback: (fn, deps) => memo(() => fn, deps),
    useEffect(fn, deps) {
      const slot = memo(() => ({}), [])
      memo(() => effects.push(() => { slot.cleanup?.(); slot.cleanup = fn() }), deps)
    }
  }
  t.after(() => {
    try {
      for (const slot of slots) slot.value?.cleanup?.()
    } finally {
      if (previousWindow === undefined) delete globalThis.window
      else globalThis.window = previousWindow
    }
  })

  const props = { cfg: null, openId: stored.id, snippets: [], onSaveSnippet: async () => null, onChanged: noop, ...options.props }
  async function settle() {
    // 事件可以只启动异步工作（例如 onOutline 返回 void）。
    await new Promise(setImmediate)
    for (let pass = 0; dirty; pass++) {
      assert.ok(pass < 20, 'PaperView 的状态更新应当收敛')
      index = 0
      dirty = false
      const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
      const previous = internals.H
      internals.H = hooks
      try { tree = PaperView(props) } finally { internals.H = previous }
      for (const effect of effects.splice(0)) effect()
      await new Promise(setImmediate)
    }
  }

  return {
    get tree() { return tree },
    settle,
    async click(element) {
      assert.ok(!element.props.disabled, '操作应可用')
      await element.props.onClick()
      await settle()
    },
    async savedSections() {
      t.mock.timers.tick(5_000) // 越过自动保存防抖，读取内存 API 实际收到的文档
      await settle()
      return structuredClone(stored.sections)
    }
  }
}

function nodes(root) {
  if (Array.isArray(root)) return root.flatMap(nodes)
  if (!React.isValidElement(root)) return []
  // 展开真实面板，保留事件回调，继续验证页面与子组件之间的接线。
  if ([PaperEmptyState, PaperMetadataPanel, PaperReferencesPanel, PaperCheckPanel].includes(root.type)) return nodes(root.type(root.props))
  return [root, ...nodes(root.props.children)]
}

function one(root, predicate, label) {
  const found = nodes(root).filter(predicate)
  assert.equal(found.length, 1, `应找到唯一的${label}`)
  return found[0]
}

const hasClass = (name) => (node) => node.props.className?.split(/\s+/).includes(name)
const area = (root, name) => one(root, hasClass(name), name)
const button = (root, label) => one(root, (node) => node.type === 'button' && node.props.children === label, label)
const isGuide = (node) => node.props.role === 'region' && node.props['aria-label'] === '开始写作'
const guide = (page) => one(area(page.tree, 'pp-meta'), isGuide, '空稿引导')
const directoryTitles = (page) => nodes(area(page.tree, 'pp-tree')).filter(hasClass('pp-node-title')).map((n) => n.props.children)

function editor(page, title) {
  const panel = area(page.tree, 'pp-editor')
  assert.equal(area(panel, 'pp-sec-title').props.value, title)
  const rich = one(panel, (node) => node.type === RichEditor, '正文编辑器')
  assert.match(renderToStaticMarkup(rich), /contentEditable="true"/i)
  return rich
}

test('G-01 目录收起时从主区开始写作，选中首节；有正文后返回标题页不再显示引导', async (t) => {
  const page = mount(t, [section('first', '研究问题'), section('second', '方法', '  \n')])
  await page.settle()
  assert.equal(button(page.tree, '目录').props['aria-expanded'], false)
  assert.equal(nodes(area(page.tree, 'pp-tree')).filter(isGuide).length, 0)
  await page.click(button(guide(page), '开始写作'))
  const rich = editor(page, '研究问题')
  const body = '第一节的人工正文。'
  rich.props.onChange(body)
  await page.settle()
  assert.equal(editor(page, '研究问题').props.value, body)

  await page.click(button(page.tree, '目录'))
  const metaLink = one(area(page.tree, 'pp-tree'), (n) => n.type === 'button' && hasClass('meta')(n), '标题与摘要入口')
  await page.click(metaLink)
  area(page.tree, 'pp-meta')
  assert.equal(nodes(page.tree).filter(isGuide).length, 0)
  assert.deepEqual((await page.savedSections()).map((s) => s.content), [body, '  \n'])
})

test('G-01 零章节从主区加一节，新增的唯一章节进入正文编辑器', async (t) => {
  const page = mount(t, [])
  await page.settle()
  await page.click(button(guide(page), '＋ 加一节'))
  const rich = editor(page, '新章节')
  rich.props.onChange('新节正文。')
  await page.settle()
  assert.deepEqual(directoryTitles(page), ['标题与摘要', '新章节'])
  const saved = await page.savedSections()
  assert.equal(saved.length, 1)
  assert.ok(saved[0].id)
  assert.deepEqual([saved[0].title, saved[0].level, saved[0].content], ['新章节', 1, '新节正文。'])
})

test('G-01 生成大纲只展示计划；应用勾选项并保留确认前写入的正文', async (t) => {
  const original = [section('method', '研究方法'), section('notes', '原始记录')]
  const items = [{ title: '引言', level: 1 }, { title: '研究方法', level: 2 }, { title: '可选附录', level: 1 }]
  const suggest = t.mock.fn(async () => ({ ok: true, items }))
  const page = mount(t, original, suggest)
  await page.settle()
  await page.click(button(guide(page), '生成大纲'))
  assert.equal(suggest.mock.callCount(), 1)
  assert.deepEqual(suggest.mock.calls[0].arguments[0].doc.sections, original)
  const plan = area(page.tree, 'pp-plan')
  const rows = nodes(plan).filter(hasClass('pp-plan-row'))
  assert.deepEqual(rows.map((row) => area(row, 'pp-plan-title').props.children), items.map((item) => item.title))
  assert.deepEqual(directoryTitles(page), ['标题与摘要', '研究方法', '原始记录'])
  assert.deepEqual(await page.savedSections(), original, '打开计划后原章节仍完整')

  const checkbox = one(rows[2], (n) => n.type === 'input' && n.props.type === 'checkbox', '附录勾选框')
  checkbox.props.onChange({ target: { checked: false } })
  await page.settle()
  await page.click(button(guide(page), '开始写作'))
  const body = '作者在确认大纲前写入的方法。'
  editor(page, '研究方法').props.onChange(body)
  await page.settle()
  await page.click(button(area(page.tree, 'pp-plan'), '应用大纲'))

  assert.equal(nodes(page.tree).filter(hasClass('pp-plan')).length, 0)
  assert.deepEqual(directoryTitles(page), ['标题与摘要', '引言', '研究方法', '原始记录'])
  assert.equal(editor(page, '研究方法').props.value, body)
  const saved = await page.savedSections()
  assert.deepEqual(saved.map(({ title, level }) => [title, level]), [['引言', 1], ['研究方法', 2], ['原始记录', 1]])
  assert.equal(saved[0].content, '')
  assert.deepEqual(saved.slice(1), [{ ...original[0], content: body, status: 'draft', level: 2 }, original[1]])
})

const component = (page, type) => one(page.tree, (node) => node.type === type, type.name)
const toolbar = (page) => component(page, PaperToolbar)
const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

async function selectSection(page, title) {
  const entry = one(area(page.tree, 'pp-tree'), (n) => hasClass('pp-node')(n) && nodes(n).some((child) => hasClass('pp-node-title')(child) && child.props.children === title), title)
  await page.click(entry)
}

async function selectRichText(t, page, rendered, selected, start) {
  const previousDocument = globalThis.document
  const root = { textContent: rendered, contains: () => true }
  const wrapper = area(page.tree, 'pp-text-wrap')
  wrapper.props.ref.current = { querySelector: () => root }
  globalThis.document = {
    createRange: () => ({ selectNodeContents: noop, setEnd: noop, toString: () => rendered.slice(0, start) })
  }
  globalThis.window.getSelection = () => ({
    isCollapsed: false, rangeCount: 1, anchorNode: {}, focusNode: {},
    getRangeAt: () => ({ startContainer: {}, startOffset: start }), toString: () => selected
  })
  t.after(() => { globalThis.document = previousDocument })
  wrapper.props.onMouseUp()
  await page.settle()
}

test('B-06 写全篇在各节已有正文时不调用模型，也不覆盖原稿', async (t) => {
  const write = t.mock.fn(async () => ({ ok: true, text: '意外覆盖。' }))
  const original = [section('one', '方法', '第一节人工稿。'), section('two', '讨论', '第二节人工稿。')]
  const page = mount(t, original, undefined, { api: { writeSection: write } })
  await page.settle()
  await selectSection(page, '方法')
  toolbar(page).props.onWriteAll()
  await page.settle()
  assert.equal(write.mock.callCount(), 0)
  assert.deepEqual(await page.savedSections(), original)
})

test('B-06 连续重写两节仍各自保留首次原稿，恢复同时还原状态与契约', async (t) => {
  const original = [
    { ...section('one', '方法', '第一节原稿。'), status: 'done', contract: { targetChars: 500 } },
    { ...section('two', '讨论', '第二节原稿。'), status: 'done', contract: { targetChars: 700 } }
  ]
  let call = 0
  const write = t.mock.fn(async () => ({ ok: true, text: `第${++call}次新稿。` }))
  const page = mount(t, original, undefined, { api: { writeSection: write } })
  await page.settle()
  await selectSection(page, '方法')
  toolbar(page).props.onRewrite()
  await page.settle()
  assert.equal(component(page, RewriteCompare).props.before, original[0].content)
  toolbar(page).props.onRewrite()
  await page.settle()
  assert.equal(component(page, RewriteCompare).props.before, original[0].content, '再次重写不能把首份原稿替成上次新稿')
  await selectSection(page, '讨论')
  toolbar(page).props.onRewrite()
  await page.settle()
  assert.equal(component(page, RewriteCompare).props.before, original[1].content)
  component(page, RewriteCompare).props.onRestore()
  await page.settle()
  await selectSection(page, '方法')
  assert.equal(component(page, RewriteCompare).props.before, original[0].content)
  component(page, RewriteCompare).props.onRestore()
  await page.settle()
  assert.equal(nodes(page.tree).filter((n) => n.type === RewriteCompare).length, 0)
  assert.deepEqual(await page.savedSections(), original)
})

test('B-06 重写流式期间不能提前恢复，停止写入后才能恢复原稿', async (t) => {
  const pending = deferred()
  let emit
  const page = mount(t, [section('one', '方法', '完整原稿。')], undefined, { api: {
    onPaperDelta: (callback) => { emit = callback; return noop }, writeSection: () => pending.promise
  } })
  await page.settle()
  await selectSection(page, '方法')
  toolbar(page).props.onRewrite()
  await page.settle()
  emit({ sectionId: 'one', text: '流式新稿。', seq: 1 })
  t.mock.timers.tick(50)
  await page.settle()
  const compare = component(page, RewriteCompare)
  assert.equal(compare.props.busy, true)
  assert.match(renderToStaticMarkup(compare), /disabled=""/)
  compare.props.onRestore()
  await page.settle()
  assert.equal(editor(page, '方法').props.value, '流式新稿。')
  pending.resolve({ ok: true, text: '完成新稿。' })
  await page.settle()
  assert.equal(component(page, RewriteCompare).props.busy, false)
  component(page, RewriteCompare).props.onRestore()
  await page.settle()
  assert.equal(editor(page, '方法').props.value, '完整原稿。')
})

test('B-06 富文本选区请求保留内部 Markdown，替换只改选定范围并保留两端空白', async (t) => {
  const body = '前文。  **选中粗体**和正文  。后文。'
  const rendered = '前文。  选中粗体和正文  。后文。'
  const translate = t.mock.fn(async () => ({ ok: true, text: '译文。' }))
  const page = mount(t, [section('one', '方法', body)], undefined, { api: { translateOne: translate } })
  await page.settle()
  await selectSection(page, '方法')
  await selectRichText(t, page, rendered, '  选中粗体和正文  ', 3)
  component(page, PaperSelectionActions).props.onTranslate()
  await page.settle()
  assert.equal(translate.mock.calls[0].arguments[0].text, '**选中粗体**和正文')
  await page.click(button(area(page.tree, 'pp-tr'), '替换原文'))
  assert.equal(editor(page, '方法').props.value, '前文。  译文。  。后文。')
})

test('B-06 选区处理期间改写正文，结果仍可复制但不能覆盖作者的新内容', async (t) => {
  const pending = deferred()
  const page = mount(t, [section('one', '方法', '选中的原段落。其余原文。')], undefined, { api: { paperAsk: () => pending.promise } })
  await page.settle()
  await selectSection(page, '方法')
  await selectRichText(t, page, '选中的原段落。其余原文。', '选中的原段落', 0)
  component(page, PaperSelectionActions).props.onPolish()
  await page.settle()
  editor(page, '方法').props.onChange('作者已经修订的段落。其余原文。')
  await page.settle()
  pending.resolve({ ok: true, text: '迟到的润色稿。' })
  await page.settle()
  assert.equal(area(page.tree, 'pp-tr-body').props.children, '迟到的润色稿。')
  const replace = button(area(page.tree, 'pp-tr'), '替换原文')
  assert.equal(replace.props.disabled, true)
  replace.props.onClick() // 回调自身也必须防止旧闭包或程序触发写入
  await page.settle()
  assert.equal(editor(page, '方法').props.value, '作者已经修订的段落。其余原文。')
})

test('B-06 切换章节或关闭选区结果后，迟到响应不会在新位置复活', async (t) => {
  const queue = [deferred(), deferred()]
  let call = 0
  const page = mount(t, [section('one', '方法', '选中的原段落。'), section('two', '讨论', '另一节人工稿。')], undefined, { api: { translateOne: () => queue[call++].promise } })
  await page.settle()
  await selectSection(page, '方法')
  await selectRichText(t, page, '选中的原段落。', '选中的原段落', 0)
  component(page, PaperSelectionActions).props.onTranslate()
  await page.settle()
  await selectSection(page, '讨论')
  queue[0].resolve({ ok: true, text: '旧章节的译文。' })
  await page.settle()
  assert.equal(nodes(page.tree).filter(hasClass('pp-tr')).length, 0)
  assert.equal(editor(page, '讨论').props.value, '另一节人工稿。')
  await selectRichText(t, page, '另一节人工稿。', '另一节人工稿', 0)
  component(page, PaperSelectionActions).props.onTranslate()
  await page.settle()
  await page.click(button(area(page.tree, 'pp-tr'), '×'))
  queue[1].resolve({ ok: true, text: '已经关闭的译文。' })
  await page.settle()
  assert.equal(nodes(page.tree).filter(hasClass('pp-tr')).length, 0)
})

test('B-05 重复数字定位第二处；核验后正文偏移已失效时拒绝跳到第一处', async (t) => {
  const body = '样本312家。\n\n对照样本312家。'
  const page = mount(t, [section('one', '方法', body)])
  await page.settle()
  await selectSection(page, '方法')
  await page.click(button(page.tree, '资料'))
  const at = body.lastIndexOf('312家')
  component(page, PaperMaterials).props.onLocate('312家', at)
  await page.settle()
  const textarea = () => one(page.tree, (node) => node.type === 'textarea' && hasClass('pp-text')(node), '源码编辑器')
  let selected
  const el = { focus: noop, setSelectionRange: (start, end) => { selected = [start, end]; el.selectionStart = start; el.selectionEnd = end }, scrollHeight: 100, clientHeight: 50 }
  textarea().props.ref.current = el
  component(page, PaperMaterials).props.onLocate('312家', at)
  await page.settle()
  assert.deepEqual(selected, [at, at + 4])
  textarea().props.onChange({ target: { value: `新增前缀。${body}` } })
  await page.settle()
  selected = null
  component(page, PaperMaterials).props.onLocate('312家', at)
  await page.settle()
  assert.equal(selected, null)
  assert.match(area(page.tree, 'pp-toast').props.children, /正文已变化/)
})

test('B-05 点击译文数字候选先展示完整来源并高亮，再可返回确切译文段', async (t) => {
  const opened = []
  const source = { key: 'translation-2', label: '译文第二段', text: '完整调查资料：样本312 家。原文中还包含方法说明。', excerpt: '样本312 家。', canOpen: true, docId: 'translated-doc', segIndex: 1 }
  const original = { ...section('one', '方法', '样本312家。'), sources: [{ docId: source.docId, segIndex: 1 }] }
  const page = mount(t, [original], undefined, {
    api: { paperSources: async () => [source] },
    props: { onOpenTranslate: (...args) => opened.push(args) }
  })
  await page.settle()
  await selectSection(page, '方法')
  await page.click(button(page.tree, '资料'))
  const materials = component(page, PaperMaterials)
  assert.deepEqual(materials.props.sources, [source])
  materials.props.onOpenSource(0, '312家')
  await page.settle()
  const modal = area(page.tree, 'pp-modal')
  const html = renderToStaticMarkup(modal)
  assert.ok(html.includes('原文中还包含方法说明'))
  assert.ok(html.includes('<mark>312 家</mark>'))
  assert.deepEqual(opened, [], '数字候选应先展示片段供核对')
  await page.click(button(modal, '回到翻译页核对这一段'))
  assert.deepEqual(opened, [[source.docId, 1]])
  assert.equal(nodes(page.tree).filter(hasClass('pp-modal')).length, 0)
})

test('B-05 挂载资料更新后重取事实卡；取材通信失败会退出生成且不调用正文模型', async (t) => {
  const original = { ...section('one', '方法', '人工稿。'), sources: [{ snippetId: 'updated-material' }], facts: ['旧样本999家。'] }
  let gatherCalls = 0
  const write = t.mock.fn(async () => ({ ok: true, text: '更新后的正文。' }))
  const page = mount(t, [original], undefined, { api: {
    gatherFacts: async () => {
      if (++gatherCalls > 1) throw new Error('隔离的取材通信失败')
      return { ok: true, cards: ['新样本312家。'] }
    }, writeSection: write
  } })
  await page.settle()
  await selectSection(page, '方法')
  toolbar(page).props.onRewrite()
  await page.settle()
  assert.equal(gatherCalls, 1, '挂载来源可能在别处更新，不能绕过取材沿用旧卡片')
  assert.deepEqual(write.mock.calls[0].arguments[0].doc.sections[0].facts, ['新样本312家。'])
  toolbar(page).props.onRewrite()
  await page.settle()
  assert.equal(write.mock.callCount(), 1, '取材失败不得继续把旧事实卡送入正文轮')
  assert.notEqual(toolbar(page).props.action, 'running', '通信异常也必须释放生成状态')
  assert.equal(editor(page, '方法').props.value, '更新后的正文。')
  assert.match(area(page.tree, 'pp-error').props.children, /隔离的取材通信失败/)
})

test('章节流程缺省固定，生成保留固定取材链路并透传fixed', async (t) => {
  const gather = t.mock.fn(async () => ({ ok: true, cards: ['隔离事实卡'] }))
  const write = t.mock.fn(async () => ({ ok: true, text: '隔离生成的章节。' }))
  const page = mount(t, [section('one', '方法')], undefined, { api: { gatherFacts: gather, writeSection: write } })
  await page.settle()
  assert.equal(nodes(page.tree).some((n) => n.props['aria-label'] === '章节写作流程'), false, '标题页不宣称支持章节流程选择')
  await selectSection(page, '方法')
  const picker = () => one(toolbar(page).props.tools, (n) => n.props['aria-label'] === '章节写作流程', '章节写作流程')
  assert.equal(picker().props.value, 'fixed')
  assert.deepEqual(nodes(picker()).filter((n) => n.type === 'option').map((n) => [n.props.value, n.props.children]), [['fixed', '固定流程'], ['autonomous', '自主取材写作']])
  toolbar(page).props.onPrimary(); await page.settle()
  assert.equal(gather.mock.callCount(), 1)
  assert.equal(write.mock.calls[0].arguments[0].workflow, 'fixed')
  assert.deepEqual(write.mock.calls[0].arguments[0].doc.sections[0].facts, ['隔离事实卡'])
})

test('自主取材写作显式选择后生成/重写直达章节后端，不额外调用固定取材轮', async (t) => {
  const gather = t.mock.fn(async () => { throw new Error('自主流程不应调用渲染端固定取材') })
  const write = t.mock.fn(async () => ({ ok: true, text: '自主章节正文。' }))
  const page = mount(t, [{ ...section('one', '方法'), sources: [{ snippetId: 'source' }] }], undefined, { api: { gatherFacts: gather, writeSection: write } })
  await page.settle(); await selectSection(page, '方法')
  const picker = () => one(toolbar(page).props.tools, (n) => n.props['aria-label'] === '章节写作流程', '章节写作流程')
  picker().props.onChange({ target: { value: 'autonomous' } }); await page.settle()
  toolbar(page).props.onPrimary(); await page.settle()
  toolbar(page).props.onRewrite(); await page.settle()
  assert.equal(gather.mock.callCount(), 0)
  assert.equal(write.mock.callCount(), 2)
  assert.ok(write.mock.calls.every((call) => call.arguments[0].workflow === 'autonomous'))
  assert.equal(editor(page, '方法').props.value, '自主章节正文。')
})

for (const workflow of ['fixed', 'autonomous']) test(`章节${workflow}续写透传流程与resume，保留原文，运行中锁定选择`, async (t) => {
  const pending = deferred()
  const write = t.mock.fn(() => pending.promise)
  const page = mount(t, [section('one', '方法', '人工原文。')], undefined, { api: { writeSection: write } })
  await page.settle(); await selectSection(page, '方法')
  const picker = () => one(toolbar(page).props.tools, (n) => n.props['aria-label'] === '章节写作流程', '章节写作流程')
  picker().props.onChange({ target: { value: workflow } }); await page.settle()
  toolbar(page).props.onPrimary(); await page.settle()
  assert.equal(picker().props.disabled, true)
  assert.deepEqual([write.mock.calls[0].arguments[0].workflow, write.mock.calls[0].arguments[0].mode], [workflow, 'resume'])
  pending.resolve({ ok: true, text: '新增内容。' }); await page.settle()
  assert.equal(picker().props.disabled, false)
  assert.match(editor(page, '方法').props.value, /^人工原文。/)
  assert.match(editor(page, '方法').props.value, /新增内容。$/)
})

test('B-06 同一选区后发请求先返回时，旧请求不能覆盖新结果', async (t) => {
  const requests = [deferred(), deferred()]
  let call = 0
  const page = mount(t, [section('one', '方法', '选中的原段落。')], undefined, { api: { translateOne: () => requests[call++].promise } })
  await page.settle()
  await selectSection(page, '方法')
  await selectRichText(t, page, '选中的原段落。', '选中的原段落', 0)
  component(page, PaperSelectionActions).props.onTranslate()
  await page.settle()
  component(page, PaperSelectionActions).props.onTranslate()
  await page.settle()
  requests[1].resolve({ ok: true, text: '最新结果。' })
  await page.settle()
  requests[0].resolve({ ok: true, text: '过期结果。' })
  await page.settle()
  assert.equal(area(page.tree, 'pp-tr-body').props.children, '最新结果。')
  await page.click(button(area(page.tree, 'pp-tr'), '替换原文'))
  assert.equal(editor(page, '方法').props.value, '最新结果。。')
})

test('H-05 书架搜索结果和查询在资料/文献切换后保留，引用仍写回当前节和文献表', async (t) => {
  const hit = { bookId: 'book-1', index: 3, title: '社区调查', text: '本次调查覆盖24户居民。' }
  const search = t.mock.fn(async () => [hit])
  const page = mount(t, [section('one', '方法', '已有正文。')], undefined, { api: {
    librarySearch: search,
    libraryList: async () => [{ id: hit.bookId, title: hit.title, path: 'memory://book', chars: 100 }],
    libraryRef: async () => ({ key: 'survey', title: hit.title, year: '2026', publisher: '测试出版社' })
  } })
  await page.settle()
  await selectSection(page, '方法')
  const searchInput = () => one(area(page.tree, 'pp-shelf'), (n) => n.type === 'input', '书架查询')
  searchInput().props.onChange({ target: { value: '居民调查' } })
  await page.settle()
  await page.click(button(area(page.tree, 'pp-shelf'), '搜索'))
  assert.deepEqual(search.mock.calls[0].arguments, [{ query: '居民调查', limit: 24 }])
  assert.equal(area(page.tree, 'pp-shelf-text').props.children, hit.text)
  const tab = (label) => one(page.tree, (n) => n.type === 'button' && textOf(renderToStaticMarkup(n)) === label, label)
  await page.click(tab('资料'))
  assert.equal(nodes(page.tree).filter(hasClass('pp-shelf')).length, 0)
  await page.click(tab('文献 0'))
  assert.equal(searchInput().props.value, '居民调查')
  assert.equal(area(page.tree, 'pp-shelf-text').props.children, hit.text)
  await page.click(button(area(page.tree, 'pp-shelf'), '引用这段'))
  assert.equal(editor(page, '方法').props.value, '已有正文。\n\n> 本次调查覆盖24户居民。\n\n[@survey]')
  assert.equal(area(page.tree, 'pp-ref-key').props.children, 'survey')
  assert.match((await page.savedSections())[0].content, /\[@survey\]$/)
})

test('H-05 书架导入、上下文和移除保留实际参数，取消导入不刷新或清空结果', async (t) => {
  const hit = { bookId: 'book-1', index: 1, title: '社区调查', text: '居民访谈原始资料。' }
  let books = [{ id: hit.bookId, title: hit.title, path: 'memory://book', chars: 100 }]
  const list = t.mock.fn(async () => books)
  const read = t.mock.fn(async () => ({ ok: true, text: '前后六段原文。' }))
  const remove = t.mock.fn(async () => { books = []; return true })
  const add = t.mock.fn(async () => ({ canceled: true, added: [], errors: [] }))
  const page = mount(t, [], undefined, { api: {
    libraryList: list, librarySearch: async () => [hit], libraryRead: read,
    libraryRemove: remove, libraryImport: add
  } })
  await page.settle()
  const shelf = () => area(page.tree, 'pp-shelf')
  one(shelf(), (n) => n.type === 'input', '书架查询').props.onChange({ target: { value: '访谈' } })
  await page.settle()
  await page.click(button(shelf(), '搜索'))
  await page.click(button(shelf(), '看上下文'))
  assert.deepEqual(read.mock.calls[0].arguments, [{ id: 'book-1', index: 0, count: 6 }])
  assert.equal(area(page.tree, 'pp-shelf-msg').props.children, '前后六段原文。')
  const before = list.mock.callCount()
  await page.click(button(shelf(), '添加书籍'))
  assert.equal(add.mock.callCount(), 1)
  assert.equal(list.mock.callCount(), before)
  assert.equal(area(page.tree, 'pp-shelf-text').props.children, hit.text)
  await page.click(one(shelf(), (n) => n.type === 'button' && n.props.title === '从书架移除（不删原文件）', '移除书籍'))
  assert.deepEqual(remove.mock.calls[0].arguments, ['book-1'])
  assert.equal(nodes(page.tree).filter(hasClass('pp-shelf-book')).length, 0)
})

