import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { register, srcUrl } from './helpers/ts-loader.mjs'
import { installBrowserGlobals, textOf } from './helpers/test-env.mjs'
register()
installBrowserGlobals()
const { default: TaskConsole, TaskConsoleView, runArtifacts, runConclusion } = await import(srcUrl('renderer', 'src', 'TaskConsole.tsx'))
const paper = { id: 'p', type: 'paper', title: '低碳社区研究', projectId: 'topic', updatedAt: 20 }
const doc = { id: 'd', type: 'doc', title: '城市调研译文', projectId: 'topic', updatedAt: 10 }
const review = { id: 'd', name: doc.title, projectId: 'topic', segs: 8, reviewed: 3, needsVerification: 2 }
const step = (id, status = 'done', extra = {}) => ({ id, index: 1, title: id, status, ...extra })
const run = (id, status, extra = {}) => ({ id, sessionId: `session-${id}`, title: `调研任务 ${id}`, prompt: '整理访谈', status, updatedAt: 20, steps: [step('读取访谈')], ...extra })
const paused = run('paused', 'paused', { steps: [step('读取访谈'), step('整理材料', 'pending')] })
const done = run('done', 'done')
function props(overrides = {}) {
  return { runs: [paused, done], docs: [review], items: [paper, doc], selected: null, events: [], loading: false, error: '', onSelect() {}, onRefresh() {}, onCancel: async () => {}, onOpenPath() {}, onOpenRun() {}, onOpenItem() {}, onNewTask() {}, onNewPaper() {}, onNewDoc() {}, onConfigureModel() {}, ...overrides }
}
function nodes(tree, predicate) {
  if (Array.isArray(tree)) return tree.flatMap((n) => nodes(n, predicate))
  if (!React.isValidElement(tree)) return []
  return [...(predicate(tree) ? [tree] : []), ...nodes(tree.props.children, predicate)]
}
const text = (n) => n == null || typeof n === 'boolean' ? '' : Array.isArray(n) ? n.map(text).join('') : React.isValidElement(n) ? text(n.props.children) : String(n)
const button = (tree, label) => nodes(tree, (n) => n.type === 'button' && text(n).includes(label))[0]
const htmlOf = (overrides) => renderToStaticMarkup(React.createElement(TaskConsoleView, props(overrides)))
const tick = () => new Promise((resolve) => setImmediate(resolve))

function host(Component, input) {
  const slots = []
  let cursor = 0
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const hooks = {
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial; return [slots[i], (v) => { slots[i] = typeof v === 'function' ? v(slots[i]) : v }] },
    useCallback(fn) { return fn }, useEffect() {}
  }
  return () => { cursor = 0; const old = internals.H; internals.H = hooks; try { return Component(input) } finally { internals.H = old } }
}

test('G-02 任务结果与内容审阅使用独立状态，不把任务完成当作审阅通过', () => {
  const html = htmlOf()
  assert.match(html, /data-status-kind="task" data-state="paused"/)
  assert.match(html, /data-status-kind="task" data-state="done"/)
  assert.match(html, /data-status-kind="quality" data-state="needs-check"/)
  assert.doesNotMatch(html, /data-status-kind="quality" data-state="reviewed"/)
  const pending = htmlOf({ docs: [{ ...review, needsVerification: 0 }] })
  assert.match(pending, /data-status-kind="quality" data-state="unreviewed"/)
  const reviewed = htmlOf({ docs: [{ ...review, reviewed: review.segs, needsVerification: 0 }] })
  assert.match(reviewed, /data-status-kind="quality" data-state="reviewed"/)
  const empty = htmlOf({ docs: [{ ...review, segs: 0, reviewed: 0, needsVerification: 0 }] })
  assert.doesNotMatch(empty, /data-status-kind="quality" data-state="reviewed"/)
  const detail = htmlOf({ selected: done.id })
  assert.match(detail, /<p data-status-kind="task" data-state="done">/)
  assert.doesNotMatch(detail, /data-status-kind="save"/)
})

test('F-01 文稿任务只打开关联文稿，待保存不显示产物或聊天控制，事件说明可见', () => {
  const target = run('document', 'done', {
    sessionId: '', documentJob: { kind: 'paper', jobId: 'paper:write' },
    documentRefs: [{ type: 'paper', id: paper.id, role: 'target' }]
  })
  const calls = []
  const tree = TaskConsoleView(props({
    runs: [target], selected: target.id, activeSessionId: '',
    events: [{ id: 'note', runId: target.id, type: 'note', at: 10, data: { note: '请保存生成内容' } }],
    onOpenRun: (value) => calls.push(value)
  }))
  const visible = textOf(renderToStaticMarkup(tree))
  assert.match(visible, /请保存生成内容|尚无已确认保存的产物/)
  assert.ok(visible.includes('请保存生成内容'))
  assert.doesNotMatch(visible, /打开任务对话|继续任务|取消任务|打开产物/)
  button(tree, '打开关联文稿').props.onClick()
  assert.deepEqual(calls, [target])
  assert.deepEqual(runArtifacts(target, [], [paper]), [])
  assert.deepEqual(runArtifacts({ ...target, documentRefs: [{ type: 'paper', id: paper.id, role: 'artifact' }] }, [], [paper]), [{ item: paper }])
})

test('F-01 无明确文稿引用的Job不给出无效打开入口', () => {
  const target = run('unbound', 'done', { sessionId: '', documentJob: { kind: 'translate' }, documentRefs: [] })
  const html = htmlOf({ runs: [target], docs: [], items: [], selected: target.id })
  assert.doesNotMatch(textOf(html), /打开关联文稿|打开任务对话|取消任务/)
})

test('F-02 首页呈现三组和结果摘要，运行步骤与事件不会占首屏', () => {
  const html = htmlOf()
  const visible = textOf(html)
  assert.match(visible, /继续工作/)
  assert.match(visible, /待处理/)
  assert.match(visible, /最近成果/)
  assert.match(visible, /已完成 1 步，1 步待处理/)
  assert.match(visible, /已审阅 3，待核实 2，待审阅 3/)
  assert.doesNotMatch(visible, /事件与审批|运行记录详情|读取访谈/)
  assert.doesNotMatch(html, /task-console-grid|task-detail/)
})

test('F-02 暂停任务和未审阅译文可一步打开对应对象', () => {
  const calls = []
  const tree = TaskConsoleView(props({ onOpenRun: (r) => calls.push(['run', r]), onOpenItem: (i) => calls.push(['item', i]), onSelect: (id) => calls.push(['select', id]) }))
  button(tree, '继续任务').props.onClick()
  button(tree, '城市调研译文').props.onClick()
  button(tree, '调研任务 paused').props.onClick()
  assert.deepEqual(calls, [['run', paused], ['item', doc], ['select', paused.id]])
})

test('F-02 审阅完毕的译文退出待处理，待核实项仍留下', () => {
  const reviewed = htmlOf({ docs: [{ ...review, reviewed: 8, needsVerification: 0 }] })
  const pendingSection = reviewed.split('<h2>待处理</h2>')[1].split('</section>')[0]
  assert.doesNotMatch(textOf(pendingSection), /城市调研译文/)
  const verify = htmlOf({ docs: [{ ...review, reviewed: 8, needsVerification: 1 }] })
  assert.match(textOf(verify.split('<h2>待处理</h2>')[1].split('</section>')[0]), /城市调研译文/)
})

test('F-01/F-02 任务详情默认收起运行记录，并将真实产物传给打开接口', () => {
  const completed = run('complete', 'done', { steps: [step('创建论文', 'done', { tool: 'paper_create', detail: JSON.stringify({ ok: true, id: 'p' }) })] })
  const events = [{ id: 'e', runId: completed.id, type: 'change', at: 10, data: { path: 'X:\\work\\报告.md' } }]
  const calls = []
  const tree = TaskConsoleView(props({ runs: [completed], selected: completed.id, events, onOpenItem: (i) => calls.push(['item', i]), onOpenPath: (p) => calls.push(['path', p]) }))
  const html = renderToStaticMarkup(tree)
  assert.match(html, /<details><summary/)
  assert.doesNotMatch(html, /<details open/)
  button(tree, '打开产物 · 低碳社区研究').props.onClick()
  button(tree, '打开产物 · X:').props.onClick()
  assert.deepEqual(calls, [['item', paper], ['path', 'X:\\work\\报告.md']])
})

test('F-01 产物只认成功步骤和所属任务变更，不把失败结果或提示词路径当成果', () => {
  const target = run('r', 'done', { prompt: '请写 X:\\not-written.md', steps: [step('失败', 'failed', { tool: 'write_file', detail: '{"path":"X:\\bad.md"}' }), step('拒绝', 'done', { tool: 'paper_create', detail: '{"ok":false,"id":"p"}' }), step('普通文本', 'done', { detail: 'X:\\not-written.md' })] })
  assert.deepEqual(runArtifacts(target, [
    { runId: 'other', type: 'change', data: { path: 'wrong' } },
    { runId: 'r', type: 'step_end', data: { isError: true, path: 'failed' } },
    { runId: 'r', type: 'change', data: { path: 'correct' } },
    { runId: 'r', type: 'change', data: { path: 'correct' } }
  ], [paper]), [{ path: 'correct' }])
  assert.match(runConclusion(run('r', 'failed', { steps: [step('成功'), step('失败', 'failed')] })), /1 步失败/)
})

test('F-01 同 id 的论文和译文只打开匹配类型产物，读取目标与通用 id 不冒充产物', () => {
  const samePaper = { ...paper, id: 'same' }
  const sameDoc = { ...doc, id: 'same' }
  const items = [sameDoc, samePaper]
  const legacy = run('legacy', 'done', { steps: [
    step('普通 id', 'done', { tool: 'lookup', detail: '{"id":"same"}' }),
    step('读取目标', 'done', { tool: 'read_doc', detail: '{"docId":"same"}' }),
    step('实际论文', 'done', { tool: 'paper_create', detail: '{"paperId":"same"}' })
  ] })
  assert.deepEqual(runArtifacts(legacy, [], items), [{ item: samePaper }])
  const persisted = run('persisted', 'done', { documentRefs: [
    { type: 'paper', id: 'same', role: 'target' },
    { type: 'doc', id: 'same', role: 'artifact' }
  ], steps: [step('截断', 'done', { tool: 'paper_create', detail: '{"paperId":"same"}' })] })
  assert.deepEqual(runArtifacts(persisted, [], items), [{ item: sameDoc }], '持久化角色与类型优先于旧详情')
  const calls = []
  const tree = TaskConsoleView(props({ runs: [persisted], selected: persisted.id, items, onOpenItem: (it) => calls.push(it) }))
  button(tree, `打开产物 · ${sameDoc.title}`).props.onClick()
  assert.deepEqual(calls, [sameDoc])
  assert.equal(button(tree, `打开产物 · ${samePaper.title}`), undefined)
})

test('F-01 两类同 id 产物保持独立入口与 React key，明确空引用不回退旧详情', () => {
  const samePaper = { ...paper, id: 'same' }
  const sameDoc = { ...doc, id: 'same' }
  const completed = run('both', 'done', { documentRefs: [
    { type: 'paper', id: 'same', role: 'artifact' },
    { type: 'doc', id: 'same', role: 'artifact' }
  ] })
  const tree = TaskConsoleView(props({ runs: [completed], selected: completed.id, items: [sameDoc, samePaper] }))
  const artifacts = nodes(tree, (n) => n.type === 'button' && text(n).includes('打开产物 ·'))
  assert.deepEqual(artifacts.map((n) => n.key), ['item:paper:same', 'item:doc:same'])
  assert.deepEqual(runArtifacts({ ...completed, documentRefs: [], steps: [step('旧结果', 'done', { tool: 'paper_create', detail: '{"id":"same"}' })] }, [], [samePaper, sameDoc]), [])
})

test('Pi24 E02 任务卡用持久化文件引用打开交付物，不依赖截断的详情或临时事件', () => {
  const file = 'X:\\交付目录\\核验译文.docx'
  const completed = run('typed-artifact', 'done', {
    documentRefs: [{ type: 'doc', id: doc.id, rev: 3, role: 'artifact' }],
    artifactRefs: [{ type: 'artifact', id: file, rev: 'a'.repeat(64) }],
    steps: [step('导出', 'done', { tool: 'academic_export', detail: '领域导出已保存且正文核验通过' })]
  })
  const calls = []
  const tree = TaskConsoleView(props({ runs: [completed], selected: completed.id,
    onOpenItem: (it) => calls.push(['item', it]), onOpenPath: (p) => calls.push(['path', p]) }))
  button(tree, `打开产物 · ${doc.title}`).props.onClick()
  assert.ok(button(tree, `打开产物 · ${file}`))
  button(tree, `打开产物 · ${file}`).props.onClick()
  assert.deepEqual(calls, [['item', doc], ['path', file]])
})

test('Pi24 E02 路径预览和普通 step_end 不能伪造成文件产物，失败步骤的变更事件也不能提升', () => {
  const target = run('paths', 'done', { artifactRefs: [], steps: [
    step('path-only', 'done', { tool: 'write_file', detail: JSON.stringify({ path: 'only-path.md' }) }),
    step('success-path-only', 'done', { tool: 'academic_export', detail: JSON.stringify({ ok: true, path: 'still-only-path.docx' }) }),
    step('failed', 'failed', { tool: 'write_file' })
  ] })
  assert.deepEqual(runArtifacts(target, [
    { runId: target.id, type: 'step_end', data: { path: 'step-end-path.md' } },
    { runId: target.id, type: 'change', stepId: 'failed', data: { path: 'failed-change.md' } }
  ], []), [])
  assert.deepEqual(runArtifacts({ ...target, artifactRefs: [{ type: 'artifact', id: 'missing-hash' }] }, [], []), [])
  const legacy = { ...target, steps: [step('旧完整引用', 'done', { tool: 'academic_export', detail: JSON.stringify({ refs: [{ type: 'artifact', id: 'verified.md', rev: 'b'.repeat(64) }] }) })] }
  delete legacy.artifactRefs
  assert.deepEqual(runArtifacts(legacy, [], []), [{ path: 'verified.md' }])
  assert.deepEqual(runArtifacts({ ...legacy, artifactRefs: [] }, [], []), [], '明确空持久化引用不回退详情')
})

test('E-03/G-01 全新首页解释内容、第一步和产出，配置与文稿入口实际调用回调', () => {
  const calls = []
  const tree = TaskConsoleView(props({ runs: [], items: [], docs: [], needsModel: true, onConfigureModel: () => calls.push('configure'), onNewTask: () => calls.push('task'), onNewPaper: () => calls.push('paper'), onNewDoc: () => calls.push('doc') }))
  const html = renderToStaticMarkup(tree)
  assert.match(textOf(html), /添加供应商和模型/)
  assert.match(textOf(html), /完成后在这里打开成果、处理审阅/)
  assert.doesNotMatch(html, /task-console-grid|task-detail|task-home-sections/)
  for (const label of ['去配置模型', '新建任务', '新建论文', '新建译文']) button(tree, label).props.onClick()
  assert.deepEqual(calls, ['configure', 'task', 'paper', 'doc'])
})

test('F-03 新任务和继续当前对话调用独立回调；运行中禁用新任务', () => {
  const calls = []
  const tree = TaskConsoleView(props({ activeSessionId: 'current', newTaskDisabled: true, onNewTask: () => calls.push('new'), onContinueConversation: () => calls.push('continue') }))
  assert.equal(button(tree, '新建任务').props.disabled, true)
  button(tree, '继续当前对话').props.onClick()
  assert.deepEqual(calls, ['continue'])
  const enabled = TaskConsoleView(props({ onNewTask: () => calls.push('new') }))
  button(enabled, '新建任务').props.onClick()
  assert.deepEqual(calls, ['continue', 'new'])
})

test('刷新实际读取任务和审阅元数据，某一读取失败仍保留另一份数据', async () => {
  window.api = { listTasks: async () => [paused], listDocs: async () => [review] }
  const render = host(TaskConsole, {})
  render().props.onRefresh()
  await tick()
  let view = render().props
  assert.equal(view.runs[0], paused)
  assert.equal(view.docs[0], review)
  assert.equal(view.loading, false)
  window.api.listTasks = async () => { throw Error('任务账读取失败') }
  window.api.listDocs = async () => [{ ...review, reviewed: 8 }]
  view.onRefresh()
  await tick()
  view = render().props
  assert.match(view.error, /任务账读取失败/)
  assert.equal(view.docs[0].reviewed, 8)
  assert.equal(view.runs[0], paused)
})

test('取消任务遵守确认结果，打开产物将原始路径传给实际API并显示失败', async () => {
  const calls = []
  window.api = {
    cancelTask: async () => { calls.push('cancel'); return true },
    listTasks: async () => { calls.push('tasks'); return [] }, listDocs: async () => [],
    openPath: async (path) => { calls.push(['path', path]); return { ok: false, error: '文件不存在' } }
  }
  const render = host(TaskConsole, {})
  window.confirm = () => false
  await render().props.onCancel()
  assert.deepEqual(calls, [])
  window.confirm = () => true
  await render().props.onCancel()
  assert.deepEqual(calls, ['cancel', 'tasks'])
  render().props.onOpenPath('X:\\work\\报告.md')
  await tick()
  assert.deepEqual(calls[2], ['path', 'X:\\work\\报告.md'])
  assert.match(render().props.error, /文件不存在/)
  window.confirm = () => false
})
