import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { register, srcUrl } from './helpers/ts-loader.mjs'
import { installBrowserGlobals, textOf } from './helpers/test-env.mjs'
register()
installBrowserGlobals()
const { default: App } = await import(srcUrl('renderer', 'src', 'App.tsx'))
const { default: Sidebar } = await import(srcUrl('renderer', 'src', 'Sidebar.tsx'))
const { contentTitle, currentWorkItem, hasChatModel, nameWorkItems, taskWorkItem } = await import(srcUrl('renderer', 'src', 'navigation.ts'))

// 真实React元素与回调；只替代根组件的hook宿主，不模拟导航实现。
function host(Component, props = {}, initialStates = {}) {
  const slots = []
  let cursor = 0
  let stateNumber = 0
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const hooks = {
    useState(initial) {
      const i = cursor++
      const state = stateNumber++
      if (!(i in slots)) slots[i] = state in initialStates ? initialStates[state] : typeof initial === 'function' ? initial() : initial
      return [slots[i], (v) => { slots[i] = typeof v === 'function' ? v(slots[i]) : v }]
    },
    useRef(initial) { const i = cursor++; return slots[i] ??= { current: initial } },
    useMemo(fn) { return fn() }, useCallback(fn) { return fn }, useEffect() {}, useLayoutEffect() {}
  }
  return () => {
    cursor = 0
    stateNumber = 0
    const previous = internals.H
    internals.H = hooks
    try { return Component(props) } finally { internals.H = previous }
  }
}
function nodes(tree, predicate) {
  if (tree == null || typeof tree === 'boolean') return []
  if (Array.isArray(tree)) return tree.flatMap((child) => nodes(child, predicate))
  if (!React.isValidElement(tree)) return []
  return [...(predicate(tree) ? [tree] : []), ...nodes(tree.props.children, predicate)]
}
const component = (tree, name) => nodes(tree, (e) => typeof e.type === 'function' && e.type.name === name)[0]
const text = (node) => node == null || typeof node === 'boolean' ? '' : Array.isArray(node) ? node.map(text).join('') : React.isValidElement(node) ? text(node.props.children) : String(node)
const button = (tree, label) => nodes(tree, (e) => e.type === 'button' && text(e) === label)[0]
const tick = () => new Promise((resolve) => setImmediate(resolve))
const item = (id, type, title, projectId = 'topic') => ({ id, type, title, projectId, updatedAt: 10, pinned: false, archived: false })
const topic = { id: 'topic', name: '城市更新课题', color: '#456', workspaceDir: '', archived: false }

function apiForNavigation() {
  const calls = []
  const paper = item('p1', 'paper', '城市更新研究')
  const doc = item('d1', 'doc', 'Urban renewal')
  window.api = {
    createItem: async (args) => { calls.push(['createItem', args]); return args.type === 'paper' ? paper : doc },
    workbenchIndex: async () => ({ items: [paper, doc], projects: [topic] }),
    activateSession: async (id) => ({ id, title: '整理调研材料', projectId: 'topic', workspaceDir: 'X:\\work', ui: [{ id: 'u1', role: 'user', content: '保留这段原始上下文', tools: [] }], model: null, resumeAvailable: true }),
    newSession: async (args) => { calls.push(['newSession', args]); return { id: 'new-session', workspaceDir: '' } },
    patchSession: async (args) => { calls.push(['patchSession', args]); return true },
    send: async (...args) => { calls.push(['send', ...args]); return { ok: true } }
  }
  return { calls, paper, doc }
}

test('E-03 可用对话模型判断排除禁用供应商、禁用模型和生图槽', () => {
  const cfg = (enabled, models) => ({ providers: [{ enabled, models }] })
  assert.equal(hasChatModel(null), false)
  assert.equal(hasChatModel(cfg(false, [{ enabled: true }])), false)
  assert.equal(hasChatModel(cfg(true, [{ enabled: false }])), false)
  assert.equal(hasChatModel(cfg(true, [{ enabled: true, kind: 'image' }])), false)
  assert.equal(hasChatModel(cfg(true, [{ enabled: true, kind: 'chat' }])), true)
})

test('F-08 未命名文稿按实际内容显示名字，人工命名和空稿不被覆盖', async () => {
  const explicit = item('custom', 'paper', '作者填写的标题')
  const empty = item('empty', 'doc', '未命名翻译')
  const source = [item('d', 'doc', '未命名翻译'), item('p', 'paper', '未命名论文'), explicit, empty]
  const calls = []
  const result = await nameWorkItems(source, {
    openDoc: async (id) => { calls.push(id); return { text: id === 'empty' ? '' : '\n# 街区更新访谈\n正文', out: [] } },
    openPaper: async (id) => { calls.push(id); return { abstract: '', sections: [{ content: '低碳社区的空间治理。' }] } }
  })
  assert.equal(result[0].title, '街区更新访谈')
  assert.equal(result[1].title, '低碳社区的空间治理。')
  assert.equal(result[2], explicit)
  assert.equal(result[3], empty)
  assert.equal(source[0].title, '未命名翻译')
  assert.deepEqual(calls.sort(), ['d', 'empty', 'p'])
  assert.equal(contentTitle('  \n> 城市  更新\n第二段'), '城市 更新')
  assert.equal((await nameWorkItems([source[0]], { openDoc: async () => { throw Error('missing') } }))[0], source[0])
})

test('F-04 论文与译文以类型和id联合定位，其他视图不误取文稿', () => {
  const docs = [item('same', 'doc', '译文标题'), item('same', 'paper', '论文标题')]
  assert.equal(currentWorkItem('paper', docs, 'same', 'same').title, '论文标题')
  assert.equal(currentWorkItem('translate', docs, 'same', 'same').title, '译文标题')
  assert.equal(currentWorkItem('chat', docs, 'same', 'same'), undefined)
})

test('F-01/F-04 新建文稿后顶栏取文稿标题和归属，返回对话保留原标题和上下文', async () => {
  localStorage.clear()
  const { calls, paper, doc } = apiForNavigation()
  const render = host(App)
  let tree = render()
  component(tree, 'Sidebar').props.onOpen(item('s1', 'task', '整理调研材料'))
  await tick()
  tree = render()
  button(tree, '任务').props.onClick()
  tree = render()
  component(tree, 'TaskConsole').props.onNewPaper()
  await tick()
  tree = render()
  assert.equal(nodes(tree, (e) => e.props.className === 'tb-title').map(text)[0], paper.title)
  assert.match(text(button(tree, '城市更新课题 · 文稿')), /城市更新课题/)
  assert.deepEqual(calls[0], ['createItem', { type: 'paper', projectId: 'topic', kind: undefined }])
  component(tree, 'Sidebar').props.onOpen(doc)
  await tick()
  tree = render()
  assert.equal(nodes(tree, (e) => e.props.className === 'tb-title').map(text)[0], doc.title)
  button(tree, '任务').props.onClick()
  component(render(), 'TaskConsole').props.onContinueConversation()
  tree = render()
  assert.equal(nodes(tree, (e) => e.props.className === 'tb-title').map(text)[0], '整理调研材料')
  assert.match(text(tree), /保留这段原始上下文/)
})

test('F-03 新建任务真正清除旧对话与续跑状态；继续当前对话保持会话', async () => {
  apiForNavigation()
  const render = host(App)
  component(render(), 'Sidebar').props.onOpen(item('s1', 'task', '整理调研材料'))
  await tick()
  button(render(), '任务').props.onClick()
  let consoleProps = component(render(), 'TaskConsole').props
  assert.equal(consoleProps.activeSessionId, 's1')
  consoleProps.onContinueConversation()
  assert.match(text(render()), /保留这段原始上下文/)
  button(render(), '任务').props.onClick()
  consoleProps = component(render(), 'TaskConsole').props
  consoleProps.onNewTask()
  const tree = render()
  assert.doesNotMatch(text(tree), /保留这段原始上下文/)
  assert.match(text(tree), /今天想让我做什么/)
  assert.equal(nodes(tree, (e) => e.props.className === 'tb-title').map(text)[0], '新任务')
  button(tree, '任务').props.onClick()
  assert.equal(component(render(), 'TaskConsole').props.activeSessionId, null)
})

test('F-08 首次发送先创建独立会话并持久化内容标题，再交给模型执行', async () => {
  const { calls } = apiForNavigation()
  const render = host(App)
  component(render(), 'TaskConsole').props.onNewTask()
  let tree = render()
  nodes(tree, (e) => e.type === 'textarea')[0].props.onChange({ target: { value: '分析城市更新的访谈记录' } })
  tree = render()
  const send = nodes(tree, (e) => e.type === 'button' && e.props.title === '发送')[0]
  assert.ok(send, '真实发送按钮必须存在')
  await send.props.onClick()
  assert.deepEqual(calls.map((c) => c[0]), ['newSession', 'patchSession', 'send'])
  assert.deepEqual(calls[1][1], { id: 'new-session', title: '分析城市更新的访谈记录' })
  assert.equal(calls[2][1], '分析城市更新的访谈记录')
})

test('F-06/F-07 设置顶栏保留可操作检查器，返回原视图，四入口有短标签', async () => {
  apiForNavigation()
  const render = host(App)
  let tree = render()
  await button(tree, '设置').props.onClick()
  tree = render()
  assert.ok(button(tree, '检查器'))
  assert.equal(component(tree, 'SettingsView'), undefined, '配置尚未加载时不渲染编辑表单')
  const before = button(tree, '检查器').props.className
  button(tree, '检查器').props.onClick()
  tree = render()
  assert.notEqual(button(tree, '检查器').props.className, before)
  assert.equal(button(tree, '返回').props.title, '返回工作台')
  await button(tree, '返回').props.onClick()
  assert.ok(component(render(), 'TaskConsole'), '从首页进入设置后返回首页')
  assert.deepEqual(nodes(render(), (e) => e.type === 'span' && e.props.className?.includes('tb-chip-text-short')).map(text), ['生成', '检查器', '任务', '设置'])
})

test('F-01/F-05 侧栏新建文稿保持任务流tab，课题视图不再出现项目文案', () => {
  localStorage.clear()
  const calls = []
  const props = { items: [], projects: [topic], runs: [], activeId: null, width: 264, scope: 'test', onNew: (...args) => calls.push(args) }
  const render = host(Sidebar, props)
  let tree = render()
  nodes(tree, (e) => e.props.className === 'side-new')[0].props.onClick({ stopPropagation() {}, currentTarget: { getBoundingClientRect: () => ({ left: 0, bottom: 0 }) } })
  tree = render()
  button(tree, '论文').props.onClick()
  tree = render()
  assert.deepEqual(calls, [['paper', '', undefined]])
  assert.equal(button(tree, '任务流').props.className, 'on')
  assert.equal(localStorage.getItem('side.home'), null)
  button(tree, '课题').props.onClick()
  const html = renderToStaticMarkup(render())
  assert.doesNotMatch(textOf(html), /项目/)
  assert.match(textOf(html), /课题/)
})

const run = (id, sessionId, title, extra = {}) => ({ id, sessionId, title, prompt: '', status: 'done', createdAt: 1, updatedAt: 20, steps: [], stepSeq: 0, eventCount: 0, ...extra })
const resultStep = (result, extra = {}) => ({ id: 'step', index: 1, title: '处理文稿', status: 'done', detail: JSON.stringify(result), ...extra })
const projectGroup = (tree, id) => nodes(tree, (e) => e.props['data-project-id'] === id)[0]
const sidebarSection = (tree, label) => nodes(tree, (e) => e.type === 'section' && e.props['aria-label'] === label)[0]
const itemNodes = (tree) => nodes(tree, (e) => e.props['data-item-id'] !== undefined)
const runNodes = (tree) => nodes(tree, (e) => e.props['data-run-id'] !== undefined)
function sidebarHost(extra = {}) {
  localStorage.clear()
  localStorage.setItem('side.home', 'projects')
  const calls = []
  const render = host(Sidebar, { items: [], projects: [topic], runs: [], activeId: null, width: 264, scope: 'test', onOpen: (it) => calls.push(['item', it]), onOpenRun: (r) => calls.push(['run', r]), onMoveItem: (...args) => calls.push(['move', ...args]), ...extra })
  return { render, calls }
}
const searchSidebar = (tree, value) => nodes(tree, (e) => e.type === 'input' && e.props.placeholder === '搜索任务、论文、译文')[0].props.onChange({ target: { value } })

test('F-01 课题将文稿与任务分层，会话运行按真实sessionId展示并保留打开回调', () => {
  const paper = item('p', 'paper', '论文')
  const doc = { ...item('d', 'doc', '译文'), pinned: true }
  const task = item('s', 'task', '资料整理')
  const old = run('old', 's', '旧一轮', { updatedAt: 10 })
  const latest = run('latest', 's', '新一轮')
  const { render, calls } = sidebarHost({ items: [task, paper, doc], runs: [old, latest] })
  const group = projectGroup(render(), 'topic')
  assert.ok(group, '课题分组必须存在')
  const documents = sidebarSection(group, '文稿')
  const tasks = sidebarSection(group, '任务')
  assert.deepEqual(itemNodes(documents).map((e) => e.props['data-item-id']), ['d', 'p'], '文稿仍按置顶和更新时间排序')
  assert.deepEqual(itemNodes(tasks).map((e) => e.props['data-item-id']), ['s'])
  assert.deepEqual(runNodes(tasks).map((e) => e.props['data-run-id']), ['latest', 'old'])
  assert.ok(text(group).indexOf('文稿') < text(group).indexOf('任务'))
  itemNodes(documents).forEach((e) => e.props.onClick())
  itemNodes(tasks)[0].props.onClick()
  runNodes(tasks).forEach((e) => e.props.onClick())
  assert.deepEqual(calls, [['item', doc], ['item', paper], ['item', task], ['run', latest], ['run', old]])
})

test('F-01 文稿相关任务只认成功结果的明确类型ID，不按同课题、同名或通用id猜关系', () => {
  const paper = item('same', 'paper', '同名文稿')
  const doc = item('same', 'doc', '同名文稿')
  const other = { ...topic, id: 'other', name: '另一个课题' }
  const task = item('s', 'task', '同名文稿', 'other')
  const linked = run('linked', 's', '有可验证关联', { steps: [resultStep({ paperId: 'same' }), resultStep({ paperId: 'same' })] })
  const docLinked = run('doc-linked', 's', '译文关联', { steps: [resultStep({ docId: 'same' })] })
  const unrelated = run('unrelated', 's', '同名文稿', { prompt: 'same', steps: [
    resultStep({ id: 'same' }), resultStep({ paperId: 'same' }, { status: 'failed' }), resultStep({ paperId: 'same', ok: false }),
    resultStep({ docId: 'same' }, { status: 'running' }), resultStep({ paperId: 'missing' }), resultStep(null), resultStep([]),
    resultStep({}, { detail: '{"paperId":"same"' }), resultStep({}, { detail: '同名文稿 same' })
  ] })
  const { render, calls } = sidebarHost({ items: [paper, doc, task], projects: [topic, other], runs: [linked, docLinked, unrelated] })
  const documents = sidebarSection(projectGroup(render(), 'topic'), '文稿')
  const documentRows = nodes(documents, (e) => e.props.className === 'side-document')
  assert.equal(documentRows.length, 2)
  assert.deepEqual(runNodes(documentRows[0]).map((e) => e.props['data-run-id']), ['linked'])
  assert.deepEqual(runNodes(documentRows[1]).map((e) => e.props['data-run-id']), ['doc-linked'])
  assert.match(text(documentRows[0]), /相关任务/)
  assert.deepEqual(runNodes(sidebarSection(projectGroup(render(), 'other'), '任务')).map((e) => e.props['data-run-id']), ['linked', 'doc-linked', 'unrelated'])
  runNodes(documentRows[0])[0].props.onClick()
  itemNodes(documentRows[0])[0].props.onClick()
  assert.deepEqual(calls, [['run', linked], ['item', paper]], '关联是入口，不改写文稿或会话的真实课题归属')
})

test('F-01 持久化引用优先并区分同 id 文稿，会话缺失仍可搜索和打开明确文稿任务', () => {
  const paper = item('same', 'paper', '论文')
  const doc = item('same', 'doc', '译文')
  const linked = run('persisted', 'missing-session', '持久化独有关键词', {
    documentRefs: [{ type: 'doc', id: 'same', role: 'target' }],
    steps: [resultStep({ paperId: 'same' })]
  })
  const empty = run('empty', 'missing-session', '新空引用', { documentRefs: [], steps: [resultStep({ paperId: 'same' })] })
  const { render, calls } = sidebarHost({ items: [paper, doc], runs: [linked, empty] })
  let tree = render()
  const rows = nodes(sidebarSection(projectGroup(tree, 'topic'), '文稿'), (e) => e.props.className === 'side-document')
  assert.deepEqual(runNodes(rows[0]).map((e) => e.props['data-run-id']), [])
  assert.deepEqual(runNodes(rows[1]).map((e) => e.props['data-run-id']), ['persisted'])
  assert.deepEqual(runNodes(sidebarSection(tree, '归属待确认的任务')).map((e) => e.props['data-run-id']), ['empty'])
  searchSidebar(tree, '独有关键词')
  tree = render()
  assert.deepEqual(itemNodes(tree).map((e) => e.props['data-item-id']), ['same'])
  assert.deepEqual(runNodes(tree).map((e) => e.props['data-run-id']), ['persisted'])
  itemNodes(tree)[0].props.onClick()
  runNodes(tree)[0].props.onClick()
  assert.deepEqual(calls, [['item', doc], ['run', linked]])
})

test('F-01 未归属、课题不可用及来源会话缺失使用准确文案，所有入口仍可打开', () => {
  const archivedProject = { ...topic, id: 'archived-topic', archived: true }
  const loose = item('loose', 'doc', '游离译文', '')
  const missingProject = item('missing-project', 'paper', '旧课题论文', 'missing')
  const archivedProjectTask = item('s-old', 'task', '已归档课题会话', 'archived-topic')
  const archivedTask = { ...item('s-archived', 'task', '已归档会话'), archived: true }
  const orphan = run('orphan', 'not-indexed', '来源未找到')
  const archivedRun = run('archived-run', 's-archived', '归档会话的运行')
  const { render, calls } = sidebarHost({ items: [loose, missingProject, archivedProjectTask, archivedTask], projects: [topic, archivedProject], runs: [orphan, archivedRun] })
  let tree = render()
  const looseGroup = projectGroup(tree, '__none__')
  assert.match(text(looseGroup), /未归属课题/)
  assert.deepEqual(itemNodes(sidebarSection(looseGroup, '文稿')).map((e) => e.props['data-item-id']), ['loose'])
  assert.match(text(projectGroup(tree, '__unavailable__')), /课题不可用/)
  const unresolved = sidebarSection(tree, '归属待确认的任务')
  assert.match(text(unresolved), /来源会话未在列表中/)
  assert.deepEqual(runNodes(unresolved).map((e) => e.props['data-run-id']), ['orphan'])
  assert.deepEqual(itemNodes(tree).map((e) => e.props['data-item-id']).sort(), ['loose', 'missing-project', 's-archived', 's-old'])
  itemNodes(tree).forEach((e) => e.props.onClick())
  runNodes(tree).forEach((e) => e.props.onClick())
  assert.equal(calls.length, 6)
  const archived = nodes(tree, (e) => e.props.className === 'side-group' && text(e).includes('已归档会话'))[0]
  assert.ok(archived)
  assert.deepEqual(runNodes(archived).map((e) => e.props['data-run-id']), ['archived-run'])
  searchSidebar(tree, '归档会话的运行')
  tree = render()
  assert.equal(itemNodes(tree)[0].props['data-item-id'], 's-archived', '搜索归档运行仍保留来源会话')
})

test('F-01 课题搜索保留文稿、会话及任务运行标题，并展示关联上下文和折叠课题内命中', () => {
  const task = item('s', 'task', '访谈整理')
  const paper = item('p', 'paper', '社区治理论文')
  const otherPaper = item('p2', 'paper', '另一个文稿')
  const linked = run('linked', 's', '核验独有关键词', { steps: [resultStep({ paperId: 'p' })] })
  const { render } = sidebarHost({ items: [task, paper, otherPaper], runs: [linked] })
  let tree = render()
  nodes(projectGroup(tree, 'topic'), (e) => e.props.className === 'side-group-row')[0].props.onClick()
  assert.equal(itemNodes(projectGroup(render(), 'topic')).length, 0, '课题支持折叠')
  searchSidebar(render(), '独有关键词')
  tree = render()
  const group = projectGroup(tree, 'topic')
  assert.deepEqual(itemNodes(group).map((e) => e.props['data-item-id']), ['p', 's'])
  assert.deepEqual(runNodes(sidebarSection(group, '文稿')).map((e) => e.props['data-run-id']), ['linked'])
  assert.deepEqual(runNodes(sidebarSection(group, '任务')).map((e) => e.props['data-run-id']), ['linked'])
  searchSidebar(tree, '社区治理')
  assert.deepEqual(itemNodes(render()).map((e) => e.props['data-item-id']), ['p'])
  assert.deepEqual(runNodes(render()).map((e) => e.props['data-run-id']), ['linked'], '匹配文稿保留相关任务上下文')
  searchSidebar(render(), '访谈')
  assert.deepEqual(itemNodes(render()).map((e) => e.props['data-item-id']), ['s'])
  searchSidebar(render(), '城市更新课题')
  assert.equal(itemNodes(render()).length, 3, '课题名匹配时保留该课题内容')
  searchSidebar(render(), '不存在的关键词')
  assert.equal(itemNodes(render()).length, 0)
  assert.equal(runNodes(render()).length, 0)
  searchSidebar(render(), '')
  assert.equal(itemNodes(projectGroup(render(), 'topic')).length, 0, '清除搜索不改写用户的折叠记忆')
})

test('F-01 文稿移出课题菜单不再误称任务，沿用真实移动回调', () => {
  const paper = item('p', 'paper', '待移动论文')
  const { render, calls } = sidebarHost({ items: [paper] })
  itemNodes(render())[0].props.onContextMenu({ preventDefault() {}, clientX: 0, clientY: 0 })
  const tree = render()
  assert.doesNotMatch(text(tree), /移到任务/)
  const move = button(tree, '移出课题（未归属课题）')
  assert.ok(move)
  move.props.onClick()
  assert.deepEqual(calls, [['move', paper, '']])
})

test('F-01/F-05 分层后任务流的运行、最近任务和文稿入口及搜索仍有效', () => {
  const paper = item('p', 'paper', '最近论文')
  const active = run('active', 's', '待继续任务', { status: 'paused' })
  const completed = run('completed', 's', '最近完成任务')
  const { render, calls } = sidebarHost({ items: [paper], runs: [active, completed] })
  button(render(), '任务流').props.onClick()
  let tree = render()
  assert.deepEqual(runNodes(tree).map((e) => e.props['data-run-id']), ['active', 'completed'])
  runNodes(tree).forEach((e) => e.props.onClick())
  itemNodes(tree)[0].props.onClick()
  assert.deepEqual(calls, [['run', active], ['run', completed], ['item', paper]])
  searchSidebar(tree, '最近')
  tree = render()
  assert.deepEqual(runNodes(tree).map((e) => e.props['data-run-id']), ['completed'])
  assert.deepEqual(itemNodes(tree).map((e) => e.props['data-item-id']), ['p'])
  assert.equal(button(tree, '任务流').props.className, 'on')
})

test('E-03/F-06/G-01 配置入口定位模型页；设置页空检查器给出行动而不是零计数', () => {
  localStorage.clear()
  apiForNavigation()
  const cfg = { providers: [], defaults: { chat: { thinking: 'off' } }, runtime: { thinkingLevel: 'off' }, ui: { sidebarWidth: 264 }, workspace: { roots: [] }, llm: { contextWindow: 4096 } }
  const render = host(App, {}, { 1: cfg })
  component(render(), 'TaskConsole').props.onConfigureModel()
  let tree = render()
  assert.equal(component(tree, 'SettingsView').props.section, 'model')
  assert.ok(nodes(tree, (e) => e.type === 'aside' && e.props.className === 'insp').length)
  assert.match(text(tree), /上下文用量与读写过的文件/)
  assert.ok(button(tree, '开始任务'))
  button(tree, '检查器').props.onClick()
  tree = render()
  assert.equal(nodes(tree, (e) => e.type === 'aside' && e.props.className === 'insp').length, 0)
  assert.ok(button(tree, '返回'))
})

test('G-01 App真实React首屏提供首页和新任务入口', () => {
  const html = renderToStaticMarkup(React.createElement(App))
  assert.match(textOf(html), /工作台/)
  assert.match(textOf(html), /新建任务/)
})

test('F-01 直接任务按文稿类型与ID打开，普通任务保留原会话，空引用不猜文稿', () => {
  const paper = item('same', 'paper', '论文')
  const doc = item('same', 'doc', '译文')
  const chat = item('session', 'task', '对话')
  const run = { title: '执行任务', sessionId: '', updatedAt: 10, steps: [], documentJob: { kind: 'translate' }, documentRefs: [{ type: 'doc', id: 'same', role: 'target' }] }
  assert.equal(taskWorkItem(run, [paper, doc, chat]), doc)
  assert.equal(taskWorkItem({ ...run, sessionId: 'fake-session' }, [paper, doc, chat]), doc)
  assert.equal(taskWorkItem({ ...run, documentRefs: [] }, [paper, doc, chat]), undefined)
  assert.equal(taskWorkItem({ ...run, documentJob: undefined, sessionId: 'session' }, [paper, doc, chat]), chat)
})

test('F-01 App侧栏与任务台打开直接任务均跳到精确文稿，不激活聊天会话', () => {
  localStorage.clear()
  apiForNavigation()
  let activated = 0
  window.api.activateSession = async () => { activated += 1; throw new Error('不应打开聊天') }
  const cfg = { providers: [], defaults: { chat: { thinking: 'off' } }, runtime: { thinkingLevel: 'off' }, ui: { sidebarWidth: 264 }, workspace: { roots: [] }, llm: { contextWindow: 4096 } }
  for (const source of ['Sidebar', 'TaskConsole']) {
    for (const [type, name] of [['paper', 'PaperView'], ['doc', 'TranslateView']]) {
      const render = host(App, {}, { 1: cfg })
      component(render(), source).props.onOpenRun({
        title: '直接生成', sessionId: '', updatedAt: 10, steps: [], documentJob: { kind: type === 'paper' ? 'paper' : 'translate' },
        documentRefs: [{ type, id: 'exact-document', role: 'target' }]
      })
      assert.equal(component(render(), name).props.openId, 'exact-document', `${source}/${type}`)
    }
  }
  assert.equal(activated, 0)
})
