import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { register } from './helpers/ts-loader.mjs'
register()
const { default: TranslateView, checkTranslationFacts } = await import('../src/renderer/src/TranslateView.tsx')

// 用 React 的公开 hooks 经 dispatcher 驱动真实页面函数；执行真实事件与 effects，
// 再用 React 服务端渲染器检查实际 JSX 产物。无需安装 DOM 模拟依赖。
function mount(doc = null, { rejectSave = false } = {}) {
  const slots = []
  let at = 0
  let tree
  let effects = []
  const calls = { saves: [], subsets: [], runs: [], exports: [], scrolls: [] }
  const equal = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const memo = (fn, deps) => {
    const i = at++
    if (!slots[i] || !equal(slots[i].deps, deps)) slots[i] = { value: fn(), deps }
    return slots[i].value
  }
  const hooks = {
    useState(initial) {
      const i = at++
      if (!slots[i]) slots[i] = { value: typeof initial === 'function' ? initial() : initial }
      return [slots[i].value, (value) => { slots[i].value = typeof value === 'function' ? value(slots[i].value) : value }]
    },
    useRef(initial) { return memo(() => ({ current: initial }), []) },
    useMemo: memo,
    useCallback(fn, deps) { return memo(() => fn, deps) },
    useEffect(fn, deps) {
      const i = at++
      if (!slots[i] || !equal(slots[i].deps, deps)) {
        const old = slots[i]
        slots[i] = { deps }
        effects.push(() => { old?.cleanup?.(); slots[i].cleanup = fn() })
      }
    }
  }
  const noop = () => {}
  globalThis.window = {
    addEventListener: noop, removeEventListener: noop, setTimeout, clearTimeout,
    api: {
      getGlossary: async () => [], glossaryLibs: async () => [], getTranslateConcurrency: async () => 4,
      getProjectGlossary: async () => [], openDoc: async () => doc,
      listDocs: async () => [],
      saveDoc: async (input) => {
        calls.saves.push(structuredClone(input))
        if (rejectSave) throw new Error('REV_CONFLICT')
        return { ...doc, ...input, id: input.id || 'td-test', rev: (input.rev ?? 0) + 1 }
      },
      onTranslateDelta: () => noop, onTranslateSegment: () => noop,
      onTranslateProgress: () => noop, onTranslateFail: () => noop, translateAbort: async () => true,
      translateRun: async (input) => { calls.runs.push(input); return { ok: true, segments: ['首段译文。'] } },
      translateSubset: async (input) => { calls.subsets.push(input); return { ok: true, segments: ['更新后的译文 5 千克 [1]。'] } },
      translateExport: async (input) => { calls.exports.push(input); return { ok: true } }
    }
  }
  globalThis.document = { querySelector: (selector) => ({ scrollIntoView: () => calls.scrolls.push(selector) }) }
  globalThis.requestAnimationFrame = (fn) => { fn(); return 1 }
  globalThis.cancelAnimationFrame = noop
  const props = { cfg: null, openId: doc?.id ?? '', snippets: [], onSaveSnippet: async () => null, onChanged: noop }
  const render = () => {
    at = 0
    const internal = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    const old = internal.H
    internal.H = hooks
    try { tree = TranslateView(props) } finally { internal.H = old }
    const pending = effects
    effects = []
    pending.forEach((effect) => effect())
    return tree
  }
  const settle = async () => {
    for (let i = 0; i < 5; i++) { render(); await new Promise((resolve) => setImmediate(resolve)) }
    return tree
  }
  const nodes = (value) => Array.isArray(value) ? value.flatMap((child) => nodes(child)) :
    value && typeof value === 'object' && value.props ? [value, ...nodes(value.props.children)] : []
  const text = (value) => Array.isArray(value) ? value.map(text).join('') :
    value && typeof value === 'object' && value.props ? text(value.props.children) : String(value ?? '')
  const button = (label) => {
    const found = nodes(tree).find((node) => node.type === 'button' && text(node) === label)
    assert.ok(found, `找得到可操作按钮：${label}`)
    return found
  }
  return {
    calls, settle, render, nodes: () => nodes(tree), button,
    click: async (label) => { await button(label).props.onClick(); await settle() },
    html: () => renderToStaticMarkup(tree),
    close: () => { for (const slot of slots) slot?.cleanup?.() }
  }
}

const doc = {
  id: 'td-view', name: '测试译文', text: 'A paragraph with 5 kg [1].\n\nAnother paragraph at 8 ms [2].',
  out: ['本段为 5 千克 [1]。', '另一段为 9 秒 [3]。'], target: '中文', style: 'academic', glossary: [], projectId: '', rev: 1
}

test('G-02 已翻译不等于已审阅，质量状态随人工核验独立更新', async () => {
  const page = mount({ ...doc, text: 'An isolated paragraph.', out: ['隔离样例译文。'] })
  try {
    await page.settle()
    assert.match(page.html(), /class="tr-prog-num" data-status-kind="quality" data-state="unreviewed"/)
    await page.click('校对')
    assert.match(page.html(), /class="tr-review-state" data-status-kind="quality" data-state="unreviewed"/)
    await page.click('标记已审阅')
    assert.match(page.html(), /class="tr-prog-num" data-status-kind="quality" data-state="reviewed"/)
    assert.match(page.html(), /class="tr-review-state" data-status-kind="quality" data-state="reviewed"/)
    await page.click('标记待核实')
    assert.match(page.html(), /class="tr-prog-num" data-status-kind="quality" data-state="needs-check"/)
    assert.match(page.html(), /class="tr-review-state" data-status-kind="quality" data-state="needs-check"/)
    assert.doesNotMatch(page.html(), /data-status-kind="task"|data-status-kind="save"/)
  } finally { page.close() }
})

test('C-04 空文档只渲染一个引导操作；点击后进入可粘贴/导入的原文区，无空对照区', async () => {
  const page = mount()
  try {
    await page.settle()
    assert.equal(page.nodes().filter((n) => n.type === 'button').length, 1)
    assert.match(page.html(), /添加原文/)
    assert.doesNotMatch(page.html(), /tr-viewswitch|tr-outcol|右侧是逐段对照区/)
    assert.match(page.html(), /class="tr-body source-only/)
    await page.click('添加原文')
    assert.ok(page.nodes().some((n) => n.type === 'textarea' && n.props.className === 'tr-src'))
    page.button('导入')
    assert.doesNotMatch(page.html(), /tr-viewswitch|tr-outcol/)
    assert.match(page.html(), /class="tr-body source-only/)
    const input = page.nodes().find((n) => n.type === 'textarea' && n.props.className === 'tr-src')
    input.props.onChange({ target: { value: 'First source paragraph.' } })
    await page.settle()
    assert.match(page.html(), /class="tr-body source-only/)
    await page.click('翻译')
    assert.equal(page.calls.runs[0].docId, 'td-test')
    assert.ok(page.calls.saves.some((save) => save.text === 'First source paragraph.'))
    assert.doesNotMatch(page.html(), /class="tr-body source-only/)
    assert.match(page.html(), /tr-viewswitch/)
  } finally { page.close() }
})

test('F-01 新译文保存失败时不启动模型任务，并显示可操作的保存错误', async () => {
  const page = mount(null, { rejectSave: true })
  try {
    await page.settle()
    await page.click('添加原文')
    const input = page.nodes().find((n) => n.type === 'textarea' && n.props.className === 'tr-src')
    input.props.onChange({ target: { value: 'An unsaved source.' } })
    await page.settle()
    await page.click('翻译')
    assert.equal(page.calls.runs.length, 0)
    assert.equal(page.calls.subsets.length, 0)
    assert.match(page.html(), /无法保存翻译目标文稿/)
  } finally { page.close() }
})

test('C-01/C-02 真实组件：人工审阅持久化，直接重译发送绕缓存标记并撤销旧审阅，问题可定位', async () => {
  const page = mount(doc)
  try {
    await page.settle()
    await page.click('校对')
    assert.match(page.html(), /已审阅 0 · 待核实 1/)
    assert.equal(page.nodes().filter((n) => n.type === 'button' && n.props.children === '重新翻译').length, 2)
    await page.click('标记已审阅')
    assert.match(page.html(), /已审阅 1 · 待核实 1/)
    await new Promise((resolve) => setTimeout(resolve, 850))
    assert.equal(page.calls.saves.at(-1).reviews[0].state, 'reviewed')
    assert.equal(page.calls.saves.at(-1).reviews[0].source, 'A paragraph with 5 kg [1].')
    assert.equal(page.calls.saves.at(-1).reviews[1].state, 'needs-verification')
    await page.click('待核实 1')
    await page.click('下一条 0/1')
    assert.ok(page.calls.scrolls.includes('[data-seg="1"]'))
    await page.click('重新翻译')
    assert.equal(page.calls.subsets[0].bypassCache, true)
    assert.equal(page.calls.subsets[0].docId, doc.id)
    assert.equal(page.calls.subsets[0].sourceText, doc.text)
    assert.deepEqual(page.calls.subsets[0].outputIndexes, [0])
    assert.deepEqual(page.calls.subsets[0].texts, ['A paragraph with 5 kg [1].'])
    assert.match(page.html(), /更新后的译文 5 千克/)
    assert.match(page.html(), /已审阅 0 · 待核实 1/)
    await page.click('标记待核实')
    assert.match(page.html(), /待核实 2/)
  } finally { page.close() }
})

test('C-02 编辑已审阅译文使快照失效；旧审阅不会跟随修改后的文字', async () => {
  const page = mount({ ...doc, reviews: [{ state: 'reviewed', source: 'A paragraph with 5 kg [1].', translation: doc.out[0] }] })
  try {
    await page.settle()
    await page.click('校对')
    assert.match(page.html(), /已审阅 1/)
    await page.click('改')
    const edit = page.nodes().find((n) => n.type === 'textarea' && n.props.className === 'tr-card-edit')
    edit.props.onBlur({ target: { value: '改成 6 千克 [1]。' } })
    await page.settle()
    assert.match(page.html(), /已审阅 0 · 待核实 2/)
  } finally { page.close() }
})

test('C-03 页面单语与双语 DOCX 导出传逐段正文，空译段位置不变', async () => {
  const page = mount({ ...doc, out: ['译文甲', ''] })
  try {
    await page.settle()
    await page.click('导出 ▾')
    await page.click('单语 DOCX每段译文独立排版')
    await page.click('导出 ▾')
    await page.click('双语对照 DOCX原文与译文逐段成对')
    assert.deepEqual(page.calls.exports.map((p) => p.mode), ['mono', 'dual'])
    for (const payload of page.calls.exports) {
      assert.equal(payload.format, 'docx')
      assert.equal(payload.segments.length, 2)
      assert.deepEqual(payload.out, ['译文甲', ''])
      assert.match(payload.name, /\.docx$/)
    }
  } finally { page.close() }
})

test('C-02 保存版本冲突明确提示磁盘稿未覆盖', async () => {
  const page = mount(doc, { rejectSave: true })
  try {
    await page.settle()
    await page.click('校对')
    await page.click('标记已审阅')
    await new Promise((resolve) => setTimeout(resolve, 850))
    await page.settle()
    assert.match(page.html(), /保存冲突.*本次未覆盖/)
  } finally { page.close() }
})

test('C-02 客观核对：数字、绑定单位、引用三类可分别失败，重复次数不能丢', () => {
  const kinds = (a, b) => checkTranslationFacts(a, b).map((issue) => issue.kind)
  assert.deepEqual(kinds('5 kg at 8 ms [1].', '5 千克，8 毫秒 [1]。'), [])
  assert.ok(kinds('Value 5.', '值 6。').includes('number'))
  assert.deepEqual(kinds('5 kg.', '5 g。'), ['unit'])
  assert.deepEqual(kinds('5 kg and 8 g.', '8 kg，5 g。'), ['unit'])
  assert.deepEqual(kinds('Value [1].', '值 [2]。'), ['citation'])
  assert.deepEqual(kinds('See \\cite{one}.', '参见 \\cite{two}。'), ['citation'])
  assert.ok(kinds('Values 5 and 5.', '值 5。').includes('number'))
  assert.deepEqual(kinds('1,000 kg and 50 percent.', '1000 千克，50%。'), [])
  assert.deepEqual(kinds('1e-3 g [1, 2].', '0.001 克 [1,2]。'), [])
})
