import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { register, srcUrl } from './helpers/ts-loader.mjs'

register()
const { default: GlossaryPanel } = await import(srcUrl('renderer', 'src', 'GlossaryPanel.tsx'))
const { default: TracePane } = await import(srcUrl('renderer', 'src', 'TracePane.tsx'))
const { default: UsagePane } = await import(srcUrl('renderer', 'src', 'UsagePane.tsx'))
const { default: McpPane } = await import(srcUrl('renderer', 'src', 'McpPane.tsx'))
const { default: PiModelPane } = await import(srcUrl('renderer', 'src', 'PiModelPane.tsx'))
const { default: DiagPane } = await import(srcUrl('renderer', 'src', 'DiagPane.tsx'))
const { default: TaskResourcesPanel } = await import(srcUrl('renderer', 'src', 'TaskResourcesPanel.tsx'))
const { default: ConfirmChangePreview } = await import(srcUrl('renderer', 'src', 'ConfirmChangePreview.tsx'))
const { default: SessionTree } = await import(srcUrl('renderer', 'src', 'SessionTree.tsx'))
const { default: SettingsView } = await import(srcUrl('renderer', 'src', 'SettingsView.tsx'))

// 驱动真实组件的 hooks、effects 和事件；所有 IPC 都是内存桩，不连接桌面进程或真实数据。
function mount(t, Component, props = {}, api = {}) {
  const slots = []
  let at = 0
  let tree
  let effects = []
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const memo = (fn, deps) => {
    const i = at++
    if (!slots[i] || !same(slots[i].deps, deps)) slots[i] = { value: fn(), deps }
    return slots[i].value
  }
  const hooks = {
    useState(initial) {
      const i = at++
      if (!slots[i]) slots[i] = { value: typeof initial === 'function' ? initial() : initial }
      return [slots[i].value, (next) => { slots[i].value = typeof next === 'function' ? next(slots[i].value) : next }]
    },
    useRef(initial) {
      const i = at++
      if (!slots[i]) slots[i] = { value: { current: initial } }
      return slots[i].value
    },
    useMemo: memo,
    useEffect(fn, deps) {
      const i = at++
      if (!slots[i] || !same(slots[i].deps, deps)) {
        const old = slots[i]
        slots[i] = { deps }
        effects.push(() => { old?.cleanup?.(); slots[i].cleanup = fn() })
      }
    }
  }
  const previousWindow = globalThis.window
  globalThis.window = { api: new Proxy(api, {
    get(target, key) {
      if (!(key in target)) throw new Error(`测试未提供 IPC 桩：${String(key)}`)
      return target[key]
    }
  }) }
  const render = () => {
    at = 0
    const internal = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    const previous = internal.H
    internal.H = hooks
    try { tree = Component(props) } finally { internal.H = previous }
    const pending = effects
    effects = []
    pending.forEach((effect) => effect())
    return tree
  }
  const settle = async () => {
    for (let i = 0; i < 8; i++) { render(); await new Promise((resolve) => setImmediate(resolve)) }
  }
  const nodes = (value) => Array.isArray(value) ? value.flatMap(nodes) :
    React.isValidElement(value) ? [value, ...nodes(value.props.children)] : []
  const text = (value) => Array.isArray(value) ? value.map(text).join('') :
    React.isValidElement(value) ? text(value.props.children) : value == null || typeof value === 'boolean' ? '' : String(value)
  const find = (predicate) => {
    const node = nodes(tree).find(predicate)
    assert.ok(node, '真实 JSX 中存在目标控件')
    return node
  }
  const button = (label) => find((node) => node.type === 'button' && text(node) === label)
  const unmount = () => {
    for (const slot of slots) {
      slot?.cleanup?.()
      if (slot) slot.cleanup = undefined
    }
  }
  t.after(() => {
    unmount()
    globalThis.window = previousWindow
  })
  return {
    render, settle, unmount, find, button, nodes: () => nodes(tree), text: () => text(tree),
    html: () => renderToStaticMarkup(tree),
    click: async (label) => { await button(label).props.onClick(); await settle() }
  }
}

function glossaryProps(overrides = {}) {
  return {
    tab: 'doc', onTab() {}, layers: { project: [], global: [], doc: [] }, libs: [], use: { mode: 'all' },
    onUse() {}, onLibs() {}, projectId: 'project-fixture', conflicts: [], onSave() {}, onClose() {}, onManage() {},
    text: 'Source text for the glossary.', target: '中文', getSelection: () => '', ...overrides
  }
}

test('GlossaryPanel 搜索/分页保留原始索引，删除只改当前层，切层重置页码且卸载退订', async (t) => {
  const items = Array.from({ length: 25 }, (_, i) => ({ src: `term${i}`, dst: `译法${i}` }))
  const saves = []
  let listener
  let unsubscribed = 0
  const props = glossaryProps({ layers: { project: items, global: [], doc: items }, onSave: (...args) => saves.push(args) })
  const page = mount(t, GlossaryPanel, props, { onGlossaryProgress: (fn) => { listener = fn; return () => { unsubscribed++ } } })
  t.after(() => assert.equal(unsubscribed, 1))
  await page.settle()
  assert.equal(typeof listener, 'function')
  assert.equal(page.nodes().filter((n) => n.props.className?.startsWith('tr-gloss-row')).length, 20)
  await page.click('下一页')
  assert.match(page.text(), /21–25 \/ 25/)
  const last = page.find((n) => n.props.className?.startsWith('tr-gloss-row') && n.props.children[0].props.children === 'term24')
  await last.props.children.at(-1).props.onClick()
  assert.deepEqual(saves[0], ['doc', items.slice(0, 24)])
  const search = page.find((n) => n.type === 'input' && n.props.placeholder?.includes('层搜索'))
  search.props.onChange({ target: { value: 'TERM23' } })
  await page.settle()
  assert.match(page.text(), /1–1 \/ 1/)
  assert.equal(page.nodes().filter((n) => n.props.className?.startsWith('tr-gloss-row')).length, 1)
  search.props.onChange({ target: { value: '不存在' } })
  await page.settle()
  assert.match(page.text(), /没有匹配的术语/)
  search.props.onChange({ target: { value: '' } })
  await page.settle()
  await page.click('下一页')
  props.tab = 'project'
  await page.settle()
  assert.match(page.text(), /1–20 \/ 25/)
})

test('GlossaryPanel 抽取使用选中范围、响应进度，候选去重后保存并恢复失败状态', async (t) => {
  let progress
  let complete
  const calls = []
  const saves = []
  const selected = 'Selected source paragraph with enough characters.'
  const existing = { src: ' transformer ', dst: '既有译法' }
  const props = glossaryProps({ getSelection: () => selected, layers: { project: [], global: [], doc: [existing] }, onSave: (...args) => saves.push(args) })
  const page = mount(t, GlossaryPanel, props, {
    onGlossaryProgress: (fn) => { progress = fn; return () => {} },
    suggestGlossary: (input) => { calls.push(input); return new Promise((resolve) => { complete = resolve }) }
  })
  await page.settle()
  page.button('从原文抽取').props.onClick()
  await page.settle()
  progress({ done: 1, total: 3 })
  page.render()
  assert.equal(page.button('抽取中 1/3').props.disabled, true)
  assert.deepEqual(calls, [{ text: selected, target: '中文' }])
  complete({ ok: true, items: [{ src: 'Transformer', dst: '新译法', count: 2 }, { src: 'attention', dst: '注意力', count: 1 }] })
  await page.settle()
  assert.match(page.text(), /选中片段抽到 2 条候选/)
  await page.click('全不选')
  assert.equal(page.button('加入「文档」层').props.disabled, true)
  await page.click('全选')
  await page.click('加入「文档」层')
  assert.deepEqual(saves[0], ['doc', [existing, { src: 'attention', dst: '注意力' }]])
  assert.doesNotMatch(page.text(), /候选 2 条/)
  page.button('从原文抽取').props.onClick()
  await page.settle()
  complete({ ok: false, error: '离线抽取失败' })
  await page.settle()
  assert.match(page.text(), /离线抽取失败/)
  assert.equal(page.button('从原文抽取').props.disabled, false)
})

test('GlossaryPanel 冲突裁决统一三层；库选择仅改本文，库总开关与导入走原 IPC', async (t) => {
  const saves = []
  const libSaves = []
  const term = (dst) => ({ src: 'Term', dst })
  const other = { src: 'other', dst: '其他' }
  const imported = { id: 'imported', source: 'imported', enabled: true, name: '导入库', category: '', entries: [] }
  const props = glossaryProps({
    layers: { project: [term('项目译法'), other], global: [{ src: ' term ', dst: '全局译法' }], doc: [term('文档译法')] },
    libs: [imported, { ...imported, id: 'disabled', enabled: false }, { ...imported, id: 'base', source: 'global' }],
    conflicts: [{ key: 'term', src: 'Term', dst: '项目译法', hits: [{ layer: 'project', dst: '项目译法' }, { layer: 'global', dst: '全局译法' }] }],
    onSave: (...args) => saves.push(args), onUse: (next) => { props.use = next }, onLibs: (next) => { props.libs = next }
  })
  const page = mount(t, GlossaryPanel, props, {
    onGlossaryProgress: () => () => {},
    saveGlossaryLib: async (lib) => { libSaves.push(lib); return props.libs },
    importGlossaryLib: async (projectId) => {
      assert.equal(projectId, 'project-fixture')
      return { ok: true, libs: [imported], lib: imported }
    }
  })
  await page.settle()
  await page.click('全局全局译法')
  assert.deepEqual(saves, [['project', [other]], ['global', [term('全局译法')]], ['doc', []]])
  assert.match(page.text(), /已统一为「全局译法」/)
  page.find((n) => n.props.className === 'tr-libs-mode').props.onChange({ target: { value: 'selected' } })
  await page.settle()
  assert.deepEqual(props.use, { mode: 'selected', libIds: ['imported'] })
  const checkbox = () => page.nodes().filter((n) => n.type === 'input' && n.props.type === 'checkbox')[0]
  await checkbox().props.onChange()
  await page.settle()
  assert.deepEqual(props.use, { mode: 'selected', libIds: [] })
  assert.equal(libSaves.length, 0)
  props.use = { mode: 'all' }
  await page.settle()
  await checkbox().props.onChange()
  await page.settle()
  assert.equal(libSaves[0].enabled, false)
  await page.click('导入文件')
  assert.equal(props.libs.length, 1)
  assert.match(page.text(), /已导入「导入库」0 条/)
})

test('TracePane 挂载与刷新读取原诊断源，工具/section/任务/批量操作保留参数和状态刷新', async (t) => {
  const calls = []
  let reads = 0
  const inspection = { systemPrompt: 'fixture system', model: 'fixture-model', tools: ['read'], allTools: [{ name: 'read', label: '读取', enabled: true }], messages: 2, pendingToolCalls: 0, isStreaming: false, queue: { queued: 0, preview: '' } }
  const page = mount(t, TracePane, {}, {
    traces: async () => { reads++; return [{ sessionId: 'session-fixture', at: 1, spans: 2, tools: 1, errors: 2, durationMs: 1200 }] },
    runtimeInfo: async () => ({ piVersion: 'test', telemetrySchema: 3, overflowPatterns: ['context-limit'] }),
    inspect: async () => inspection,
    jobs: async () => [{ id: 'job-fixture', status: 'waiting', provider: 'p', model: 'm', createdAt: 1 }],
    metrics: async () => ({ turns: 2, tools: 1, errors: 0, input: 20, output: 4, cost: 0.1234 }),
    diagnostics: async () => Array.from({ length: 13 }, (_, i) => ({ at: i, kind: 'fixture', payload: { index: i } })),
    setToolEnabled: async (...args) => calls.push(['tool', ...args]),
    setSection: async (...args) => calls.push(['section', ...args]),
    cancelJob: async (id) => { calls.push(['cancel', id]); return { ok: true } },
    resumeJob: async (id) => { calls.push(['resume', id]); return { ok: true, result: '继续结果' } },
    batch: async (prompts) => { calls.push(['batch', prompts]); return [{ prompt: prompts[0], text: '批量结果' }, { prompt: prompts[1], error: '单条失败' }] },
    exportMetrics: async () => ({ path: 'fixture-metrics.json' })
  })
  page.render()
  assert.match(page.text(), /正在读取 trace/)
  await page.settle()
  assert.match(page.text(), /2 个错误/)
  assert.match(page.text(), /估算 \$0\.1234/)
  assert.equal(page.nodes().filter((n) => n.type === 'details').length, 12)
  await page.find((n) => n.type === 'input' && n.props.type === 'checkbox').props.onChange({ target: { checked: false } })
  page.find((n) => n.type === 'input' && n.props.placeholder === 'section 名称').props.onChange({ target: { value: 'workbench:test' } })
  page.find((n) => n.type === 'textarea' && n.props.placeholder?.includes('本轮只做审稿')).props.onChange({ target: { value: '   ' } })
  await page.settle()
  await page.click('应用')
  assert.deepEqual(calls.slice(0, 2), [['tool', 'read', false], ['section', 'workbench:test', null]])
  await page.click('取消')
  assert.match(page.text(), /已取消延迟任务/)
  await page.click('恢复')
  assert.match(page.text(), /已恢复：继续结果/)
  page.find((n) => n.type === 'textarea' && n.props.placeholder?.includes('总结这篇文章')).props.onChange({ target: { value: ' 第一项 \n\n 第二项 ' } })
  await page.settle()
  await page.click('顺序执行')
  assert.deepEqual(calls.at(-1), ['batch', ['第一项', '第二项']])
  assert.match(page.text(), /【第一项】\n批量结果\n\n【第二项】\n单条失败/)
  await page.click('导出指标')
  assert.match(page.text(), /指标已导出：fixture-metrics.json/)
  await page.click('刷新')
  assert.equal(reads, 2)
  assert.ok(calls.some((c) => c[0] === 'cancel' && c[1] === 'job-fixture'))
  assert.ok(calls.some((c) => c[0] === 'resume' && c[1] === 'job-fixture'))
})

test('UsagePane 读取账本后保留人民币、token缩写、任务/模型明细和空表提示', async (t) => {
  const bucket = { calls: 3, input: 1234, output: 1500000, cost: 2.345 }
  const page = mount(t, UsagePane, {}, { usage: async () => ({ currency: 'CNY', today: bucket, total: bucket, byTask: [{ ...bucket, task: 'translate' }], byModel: [] }) })
  page.render()
  assert.match(page.text(), /正在读取用量账本/)
  await page.settle()
  assert.match(page.text(), /3 次 · 入 1\.2k \/ 出 1\.5M · ¥2\.35/)
  assert.match(page.text(), /translate3 次 · ¥2\.35/)
  assert.match(page.text(), /还没有记录/)
  assert.match(page.html(), /class="set-mono"/)
})

test('UsagePane 读取失败显示原错误而非永久 loading', async (t) => {
  const page = mount(t, UsagePane, {}, { usage: async () => { throw new Error('fixture ledger unavailable') } })
  await page.settle()
  assert.equal(page.text(), '读取账本失败：fixture ledger unavailable')
})

test('McpPane 验证拒绝非对象，导入覆盖同名配置而预置保留手改，未应用不改父草稿', async (t) => {
  const changes = []
  let cfg = { mcpServers: { shared: { command: 'manual' }, keep: { command: 'keep' } } }
  const props = { get cfg() { return cfg }, onChange: (next) => { cfg = next; changes.push(next) } }
  const page = mount(t, McpPane, props, {
    mcpStatus: async () => [],
    importMcp: async () => ({ ok: true, servers: { shared: { command: 'imported' } }, files: ['fixture.json'] }),
    mcpPresets: async () => ({ shared: { command: 'preset' }, added: { command: 'new' } })
  })
  await page.settle()
  await page.click('从 pi 导入')
  assert.equal(changes.length, 0)
  assert.equal(JSON.parse(page.find((n) => n.type === 'textarea').props.value).shared.command, 'imported')
  await page.click('安装五个预置')
  const merged = JSON.parse(page.find((n) => n.type === 'textarea').props.value)
  assert.deepEqual(merged, { shared: { command: 'imported' }, added: { command: 'new' }, keep: { command: 'keep' } })
  await page.click('校验并写入')
  assert.deepEqual(cfg.mcpServers, merged)
  assert.match(page.text(), /保存设置后生效/)
  page.find((n) => n.type === 'textarea').props.onChange({ target: { value: '[]' } })
  await page.settle()
  await page.click('校验并写入')
  assert.equal(changes.length, 1)
  assert.match(page.text(), /顶层必须是一个对象/)
  page.find((n) => n.type === 'textarea').props.onChange({ target: { value: '{broken' } })
  await page.settle()
  await page.click('校验并写入')
  assert.equal(changes.length, 1)
  assert.match(page.text(), /JSON 有误/)
  await page.click('重置')
  assert.deepEqual(JSON.parse(page.find((n) => n.type === 'textarea').props.value), cfg.mcpServers)
})

test('McpPane 状态与定向重连可见，资源分页/模板读取通过原IPC且不串旧内容', async (t) => {
  const calls = []
  const rows = [
    { name: 'alpha', state: 'connected', toolCount: 3, resources: true },
    { name: 'beta', state: 'error', toolCount: 0, resources: false, error: 'fixture auth failed' },
    { name: 'off', state: 'disabled', toolCount: 0, resources: false }
  ]
  const page = mount(t, McpPane, { cfg: {}, onChange() {} }, {
    mcpStatus: async () => { calls.push(['status']); return rows },
    mcpReconnect: async (name) => { calls.push(['reconnect', name]); return rows.map((row) => row.name === name ? { ...row, state: 'connected', resources: true } : row) },
    mcpResources: async (request) => {
      calls.push(['list', request])
      return request.kind === 'templates'
        ? { items: [{ name: 'template', uriTemplate: 'fixture://alpha/{id}' }], untrusted: true }
        : { items: [{ name: request.cursor ? 'second' : 'first', uri: `fixture://alpha/${request.cursor ? '2' : '1'}` }], nextCursor: request.cursor ? undefined : 'page-2', truncated: !request.cursor, untrusted: true }
    },
    mcpReadResource: async (request) => { calls.push(['read', request]); return { contents: [{ text: 'UNTRUSTED_FIXTURE_BODY' }], truncated: false, untrusted: true } },
    mcpCancelResource: async (id) => { calls.push(['cancel', id]); return true }
  })
  await page.settle()
  assert.match(page.text(), /alpha · connected · 3 个工具/)
  assert.match(page.text(), /fixture auth failed/)
  const serverButton = (name, label) => {
    const row = page.find((n) => n.props.className === 'set-row' && String(n.props.children[0]?.props?.children?.[0]) === name)
    return React.Children.toArray(row.props.children).find((n) => n.type === 'button' && n.props.children === label)
  }
  assert.equal(serverButton('off', '仅重连此服务器').props.disabled, true)
  await serverButton('beta', '仅重连此服务器').props.onClick()
  await page.settle()
  assert.deepEqual(calls.filter((c) => c[0] === 'reconnect'), [['reconnect', 'beta']])
  await serverButton('alpha', '资源').props.onClick()
  await page.settle()
  assert.match(page.text(), /已截断/)
  await page.click('下一页')
  assert.equal(calls.filter((c) => c[0] === 'list')[1][1].cursor, 'page-2')
  assert.equal(page.button('下一页').props.disabled, true)
  await page.click('读取')
  assert.match(page.html(), /aria-label="不可信资源内容"/)
  assert.match(page.text(), /UNTRUSTED_FIXTURE_BODY/)
  await serverButton('alpha', '资源模板').props.onClick()
  await page.settle()
  assert.doesNotMatch(page.text(), /UNTRUSTED_FIXTURE_BODY/)
  assert.equal(page.find((n) => n.type === 'input').props.value, '')
  page.find((n) => n.type === 'input').props.onChange({ target: { value: 'fixture://alpha/42' } })
  await page.settle()
  await page.click('读取 URI')
  assert.equal(calls.filter((c) => c[0] === 'read').at(-1)[1].uri, 'fixture://alpha/42')
  assert.ok(calls.filter((c) => ['list', 'read'].includes(c[0])).every((c) => c[1].server === 'alpha' && c[1].requestId))
  assert.equal(calls.filter((c) => c[0] === 'status').length, 1, 'useRef/effect 在重渲染时保持稳定')
})

test('McpPane 取消与卸载传递请求ID，迟到资源结果不能覆盖新页', async (t) => {
  const pending = []
  const cancelled = []
  const page = mount(t, McpPane, { cfg: {}, onChange() {} }, {
    mcpStatus: async () => [{ name: 'local', state: 'connected', toolCount: 0, resources: true }],
    mcpResources: (request) => new Promise((resolve) => pending.push({ request, resolve })),
    mcpCancelResource: async (id) => { cancelled.push(id); return true }
  })
  await page.settle()
  await page.click('资源')
  assert.equal(page.button('资源').props.disabled, true)
  await page.click('取消资源请求')
  assert.deepEqual(cancelled, [pending[0].request.requestId])
  await page.click('资源模板')
  pending[1].resolve({ items: [{ name: 'CURRENT_TEMPLATE', uriTemplate: 'fixture://{id}' }], untrusted: true })
  await page.settle()
  pending[0].resolve({ items: [{ name: 'STALE_RESOURCE', uri: 'fixture://stale' }], untrusted: true })
  await page.settle()
  assert.match(page.text(), /CURRENT_TEMPLATE/)
  assert.doesNotMatch(page.text(), /STALE_RESOURCE/)
  await page.click('资源')
  page.unmount()
  assert.deepEqual(cancelled, [pending[0].request.requestId, pending[2].request.requestId])
  pending[2].resolve({ items: [], untrusted: true })
})

test('设置任务资源子页可从导航和搜索打开，外部跳转直接显示管理面板', async (t) => {
  const cfg = { providers: [], defaults: { chat: {}, paper: {}, translate: {}, vision: {} }, runtime: {}, workspace: {}, ui: {}, network: {}, paper: {}, translate: {} }
  const sections = []
  const props = { cfg, info: null, onChange() {}, onSave: async () => true, onSection: (id) => sections.push(id), taskResources: React.createElement('section', { 'aria-label': 'fixture资源管理' }, 'RESOURCE_MANAGEMENT_PANEL') }
  const page = mount(t, SettingsView, props, { pathsAudit: async () => ({ violations: [], legacy: [] }) })
  await page.settle()
  await page.click('任务资源')
  assert.deepEqual(sections, ['task-resources'])
  assert.match(page.text(), /RESOURCE_MANAGEMENT_PANEL/)
  await page.click('常规')
  assert.doesNotMatch(page.text(), /RESOURCE_MANAGEMENT_PANEL/)
  props.section = 'task-resources'
  await page.settle()
  assert.match(page.text(), /RESOURCE_MANAGEMENT_PANEL/)
  page.find((n) => n.type === 'input' && n.props.placeholder === '搜索设置').props.onChange({ target: { value: '技能' } })
  await page.settle()
  assert.match(page.text(), /RESOURCE_MANAGEMENT_PANEL/)
  assert.equal(page.nodes().filter((n) => n.props.className?.startsWith('set-nav-item')).length, 1)
})

test('任务资源技能/模板入口传原始命令，预览只读且禁用/同名覆盖不可使用', async (t) => {
  const used = []
  const calls = []
  const resource = (id, kind, extra = {}) => ({ id, kind, name: id, scope: 'workspace', path: `X:/fixture/${id}`, enabled: true, selected: true, description: 'fixture resource', ...extra })
  const resources = [resource('review', 'skill'), resource('summary', 'prompt'), resource('disabled', 'skill', { enabled: false, selected: false }), resource('shadow', 'prompt', { selected: false })]
  const api = {
    list: async () => ({ ok: true, value: { resources, issues: [] } }),
    loadSkill: async (name) => { calls.push(['load', name]); return { ok: true, value: { text: 'SKILL_BODY_PREVIEW', resourceId: 'review' } } },
    expand: async (command) => { calls.push(['expand', command]); return { ok: true, value: { text: 'EXPANDED_PREVIEW_ONLY' } } }
  }
  const page = mount(t, TaskResourcesPanel, { api, onUsePrompt: (command) => used.push(command) })
  await page.settle()
  assert.equal(page.button('放入任务输入框（不发送）').props.disabled, true)
  assert.equal(page.nodes().filter((n) => n.type === 'button' && ['使用技能', '使用模板'].includes(n.props.children) && n.props.disabled).length, 2)
  await page.click('使用技能')
  const command = () => page.find((n) => n.type === 'textarea')
  assert.equal(command().props.value, '/skill:review ')
  command().props.onChange({ target: { value: '/skill:review 检查证据' } })
  await page.settle()
  await page.click('按需查看正文')
  assert.match(page.text(), /SKILL_BODY_PREVIEW/)
  await page.click('放入任务输入框（不发送）')
  assert.deepEqual(used, ['/skill:review 检查证据'])
  assert.deepEqual(calls, [['load', 'review']], '使用不请求展开，也不发送预览正文')
  await page.click('使用模板')
  command().props.onChange({ target: { value: '/prompt:summary topic="论文"' } })
  await page.settle()
  await page.click('展开预览（不执行）')
  assert.match(page.text(), /EXPANDED_PREVIEW_ONLY/)
  await page.click('放入任务输入框（不发送）')
  assert.deepEqual(used, ['/skill:review 检查证据', '/prompt:summary topic="论文"'])
  assert.deepEqual(calls.at(-1), ['expand', '/prompt:summary topic="论文"'])
})

test('任务资源管理启停/重载立即显示权威快照与错误诊断', async (t) => {
  const calls = []
  const row = { id: 'skill-id', name: 'review', kind: 'skill', enabled: true, selected: true, scope: 'user', path: 'X:/fixture/review', description: 'review' }
  const snapshot = { resources: [row], issues: [] }
  const api = {
    list: async () => ({ ok: true, value: snapshot }),
    setEnabled: async (id, enabled) => { calls.push([id, enabled]); return { ok: true, value: { ...snapshot, resources: [{ ...row, enabled, selected: enabled }] } } },
    reload: async () => ({ ok: false, error: 'FIXTURE_RELOAD_FAILED' })
  }
  const page = mount(t, TaskResourcesPanel, { api })
  await page.settle()
  await page.click('禁用')
  assert.deepEqual(calls, [['skill-id', false]])
  assert.equal(page.button('使用技能').props.disabled, true)
  await page.click('启用')
  assert.equal(page.button('使用技能').props.disabled, false)
  await page.click('重新加载')
  assert.match(page.text(), /FIXTURE_RELOAD_FAILED/)
  assert.equal(page.find((n) => n.props.role === 'alert').props.children, 'FIXTURE_RELOAD_FAILED')
  assert.equal(page.button('重新加载').props.disabled, false)
})

test('确认预览批准前翻页可见唯一正文marker，参数逐页拼回无丢失', async (t) => {
  const marker = 'UNIQUE_APPROVAL_PAGE_TWO_MARKER'
  const args = { path: 'X:/fixture/output.txt', content: 'x'.repeat(13000) + marker + 'y'.repeat(12000) }
  const original = JSON.stringify(args, null, 2)
  const page = mount(t, ConfirmChangePreview, { name: 'write_file', args })
  await page.settle()
  assert.doesNotMatch(page.text(), new RegExp(marker))
  await page.click('查看完整待提交参数（批准前）')
  assert.match(page.text(), /第 1 \/ 3 页/)
  assert.equal(page.button('上一页参数').props.disabled, true)
  const content = () => page.find((n) => n.props['aria-label'] === '完整待提交参数分页').props.children
  const parts = [content()]
  assert.doesNotMatch(content(), new RegExp(marker))
  await page.click('下一页参数')
  assert.match(content(), new RegExp(marker))
  assert.match(page.html(), /UNIQUE_APPROVAL_PAGE_TWO_MARKER/)
  parts.push(content())
  await page.click('下一页参数')
  parts.push(content())
  assert.equal(page.button('下一页参数').props.disabled, true)
  assert.equal(parts.join(''), original)
  await page.click('上一页参数')
  assert.equal(content(), parts[1])
  await page.click('收起完整待提交参数')
  assert.doesNotMatch(page.text(), new RegExp(marker))
  assert.equal(JSON.stringify(args, null, 2), original)
})

test('SessionTree 挂载和刷新调用持久化树接口，按权威parentId导航', async (t) => {
  let reads = 0
  const props = { activeId: 'A', busy: false, revision: 1, onSelect() {} }
  const page = mount(t, SessionTree, props, { sessionTree: async () => { reads++; return { activeId: 'A', nodes: [{ id: 'A', title: '根' }, { id: 'B', title: '分支', parentId: 'A', branchAt: 'a1' }] } } })
  await page.settle()
  const child = () => page.find((n) => typeof n.type === 'function' && n.type.name === 'SessionTreeView')
  assert.deepEqual(child().props.nodes[1], { id: 'B', title: '分支', parentId: 'A', branchAt: 'a1' })
  child().props.onRefresh()
  await page.settle()
  assert.equal(reads, 2)
  props.activeId = 'B'
  await page.settle()
  assert.equal(reads, 3)
  assert.equal(child().props.activeId, 'B')
})

test('PiModelPane 自持目录/Key草稿，模型注册保留其他默认且不重复，媒体选择回写原配置', async (t) => {
  const keys = []
  const model = { id: 'model-fixture', name: '测试模型', api: 'anthropic-messages', contextWindow: 10000, maxTokens: 2000, vision: true, reasoning: true }
  const provider = { id: 'p-fixture', name: '测试供应商', configured: true, apiKey: true, oauth: false, models: [model] }
  let cfg = { providers: [], defaults: { chat: {}, paper: { providerId: 'paper', modelId: 'paper-model' } }, media: {} }
  const props = { get cfg() { return cfg }, onChange: (next) => { cfg = next } }
  const page = mount(t, PiModelPane, props, {
    listBuiltin: async () => [{ ...provider, id: 'unconfigured', configured: false }, provider],
    mediaStatus: async () => ({ images: [{ provider: 'img', id: 'image', name: '生图' }], classifiers: [{ provider: 'cls', id: 'classifier', name: '分类' }] }),
    saveBuiltinKey: async (...args) => keys.push(args)
  })
  await page.settle()
  assert.match(page.text(), /测试模型/)
  page.find((n) => n.type === 'input' && n.props.type === 'password').props.onChange({ target: { value: 'synthetic-fixture-key' } })
  await page.settle()
  await page.click('保存 Key')
  assert.deepEqual(keys, [['p-fixture', 'synthetic-fixture-key']])
  assert.equal(page.find((n) => n.type === 'input' && n.props.type === 'password').props.value, '')
  assert.match(page.text(), /已保存 测试供应商 的 Key/)
  await page.click('设为对话默认')
  assert.equal(cfg.providers[0].id, 'builtin:p-fixture')
  assert.equal(cfg.providers[0].apiFormat, 'anthropic')
  assert.deepEqual(cfg.activeModel, { providerId: 'builtin:p-fixture', modelId: model.id })
  assert.deepEqual(cfg.defaults.chat, cfg.activeModel)
  assert.deepEqual(cfg.defaults.paper, { providerId: 'paper', modelId: 'paper-model' })
  await page.click('设为对话默认')
  assert.equal(cfg.providers.length, 1)
  assert.equal(cfg.providers[0].models.length, 1)
  const selectContaining = (label) => page.find((n) => typeof n.type === 'function' && React.Children.toArray(n.props.children).some((c) => c.props?.children === label))
  selectContaining('图像模型：自动选第一个').props.onChange({ target: { value: 'img/image' } })
  await page.settle()
  selectContaining('分类模型：自动选第一个').props.onChange({ target: { value: 'cls/classifier' } })
  await page.settle()
  assert.deepEqual(cfg.media.imageModel, { providerId: 'img', modelId: 'image' })
  assert.deepEqual(cfg.media.classifierModel, { providerId: 'cls', modelId: 'classifier' })
})

test('DiagPane 自持日志加载/刷新，连通性仍交父组件，失败截断与运行环境不变', async (t) => {
  let complete
  let tests = 0
  const props = { info: { version: 'test', electron: 'e', chrome: 'c', node: 'n' }, testing: false, testResult: { ok: false, error: '连接失败' }, onTest: () => { tests++ } }
  const page = mount(t, DiagPane, props, { diagLogs: (limit) => { assert.equal(limit, 300); return new Promise((resolve) => { complete = resolve }) } })
  await page.settle()
  assert.match(page.text(), /读取中…/)
  assert.equal(page.button('刷新').props.disabled, true)
  const longFailure = 'x'.repeat(250)
  complete({ ok: true, text: 'fixture log text', fails: [longFailure], total: 456, path: 'fixture.log' })
  await page.settle()
  assert.match(page.text(), /共 456 行，这里显示最后 300 行/)
  assert.match(page.text(), /fixture log text/)
  assert.match(page.text(), /fixture.log/)
  assert.ok(page.text().includes('x'.repeat(200) + '…'))
  assert.ok(!page.text().includes(longFailure))
  assert.match(page.text(), /失败 · 连接失败/)
  await page.click('测试连接')
  assert.equal(tests, 1)
  props.testing = true
  page.render()
  assert.equal(page.button('测试中…').props.disabled, true)
  props.testing = false
  props.testResult = { ok: true, latencyMs: 7 }
  page.render()
  assert.match(page.text(), /通过 · 7ms/)
  page.button('刷新').props.onClick()
  await page.settle()
  complete({ ok: true, text: 'refreshed', fails: [], total: 1 })
  await page.settle()
  assert.match(page.text(), /最近没有失败记录/)
  assert.match(page.text(), /refreshed/)
  assert.equal(page.button('刷新').props.disabled, false)
})
