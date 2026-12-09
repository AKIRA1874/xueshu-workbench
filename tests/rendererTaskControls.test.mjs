import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { register, srcUrl } from './helpers/ts-loader.mjs'
import { installBrowserGlobals, textOf } from './helpers/test-env.mjs'
register()
installBrowserGlobals()
const { default: App, settleTaskRunOnDone } = await import(srcUrl('renderer', 'src', 'App.tsx'))
const { default: InstructionQueue } = await import(srcUrl('renderer', 'src', 'InstructionQueue.tsx'))
const { orderSessionTree, SessionTreeView } = await import(srcUrl('renderer', 'src', 'SessionTree.tsx'))
const { default: SessionNodeTree, SessionNodeTreeView } = await import(srcUrl('renderer', 'src', 'SessionNodeTree.tsx'))
const { default: SessionCompactionControl } = await import(srcUrl('renderer', 'src', 'SessionCompactionControl.tsx'))
const { TaskConsoleView } = await import(srcUrl('renderer', 'src', 'TaskConsole.tsx'))
const { appendRunningInstruction, withdrawInstruction } = await import(srcUrl('renderer', 'src', 'taskControls.ts'))

function host(Component, initialStates = {}, runEffects = false) {
  const slots = []
  const effects = []
  let cursor = 0, stateNumber = 0
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const hooks = {
    useState(initial) { const i = cursor++, state = stateNumber++; if (!(i in slots)) slots[i] = state in initialStates ? initialStates[state] : typeof initial === 'function' ? initial() : initial; return [slots[i], (v) => { slots[i] = typeof v === 'function' ? v(slots[i]) : v }] },
    useRef(initial) { const i = cursor++; return slots[i] ??= { current: initial } },
    useMemo(fn) { return fn() }, useCallback(fn, deps) { const i = cursor++; if (!slots[i] || deps.some((d, j) => d !== slots[i].deps[j])) slots[i] = { fn, deps }; return slots[i].fn },
    useEffect(fn, deps) {
      if (!runEffects) return
      const i = cursor++
      if (!slots[i] || !deps || deps.some((value, index) => !Object.is(value, slots[i].deps?.[index]))) {
        const previous = slots[i]
        slots[i] = { deps }
        effects.push(() => { previous?.cleanup?.(); slots[i].cleanup = fn() })
      }
    }, useLayoutEffect() {}
  }
  const render = () => {
    cursor = stateNumber = 0
    const previous = internals.H
    internals.H = hooks
    let tree
    try { tree = Component({}) } finally { internals.H = previous }
    effects.splice(0).forEach((fn) => fn())
    return tree
  }
  render.dispose = () => slots.forEach((slot) => slot?.cleanup?.())
  return render}
function nodes(tree, predicate) {
  if (Array.isArray(tree)) return tree.flatMap((n) => nodes(n, predicate))
  if (!React.isValidElement(tree)) return []
  return [...(predicate(tree) ? [tree] : []), ...nodes(tree.props.children, predicate)]
}
const text = (n) => n == null || typeof n === 'boolean' ? '' : Array.isArray(n) ? n.map(text).join('') : React.isValidElement(n) ? text(n.props.children) : String(n)
const buttons = (tree, label) => nodes(tree, (n) => n.type === 'button' && text(n) === label)
const component = (tree, name) => nodes(tree, (n) => typeof n.type === 'function' && n.type.name === name)[0]
const tick = () => new Promise((resolve) => setImmediate(resolve))
const msg = (id, role, content) => ({ id, role, content, tools: [] })
const history = [msg('u1', 'user', '第一问'), msg('a1', 'assistant', '第一答'), msg('u2', 'user', '第二问'), msg('a2', 'assistant', '第二答'), msg('u3', 'user', '第三问'), msg('a3', 'assistant', '第三答')]
const snapshot = (ui, extra = {}) => ({ ui, title: '权威分支', projectId: 'topic', project: 'X:/work', workspaceDir: 'X:/work', model: { providerId: 'chosen', modelId: 'm2' }, usage: { input: 0, output: 0 }, resumeAvailable: false, ...extra })
const queue = { queued: 1, preview: '追加', items: [{ id: 'q1', kind: 'followUp', text: '追加内容', status: 'pending', at: 10 }] }

function setup(extra = {}) {
  localStorage.clear()
  window.api = {
    workbenchIndex: async () => ({ items: [], projects: [] }),
    activateSession: async () => snapshot(history),
    send: async () => ({ ok: true }),
    queueStatus: async () => queue,
    ...extra
  }
  return host(App, { 0: 'chat', 3: history, 34: 's1' })
}

function eventApp(t, initialStates = {}, extra = {}) {
  const oldMedia = window.matchMedia, oldRoot = document.documentElement
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  document.documentElement = { dataset: {}, style: {} }
  t.after(() => { window.matchMedia = oldMedia; document.documentElement = oldRoot })
  const listeners = {}
  window.api = {
    getConfig: () => new Promise(() => {}), setTheme: async () => true,
    listTasks: async () => [], queueStatus: async () => ({ queued: 0, preview: '', items: [] }),
    onWorkbenchChanged: () => () => {}, onRecovered: () => () => {}, onDataDamaged: () => () => {},
    onAgentEvent: (fn) => { listeners.event = fn; return () => {} },
    onConfirmRequest: (fn) => { listeners.confirm = fn; return () => {} },
    onConfirmClose: (fn) => { listeners.close = fn; return () => {} },
    send: async () => ({ ok: true }), ...extra
  }
  const previousRaf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame')
  const previousCancelRaf = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame')
  const animationFrames = new Map()
  let frameId = 0
  globalThis.requestAnimationFrame = (fn) => { animationFrames.set(++frameId, fn); return frameId }
  globalThis.cancelAnimationFrame = (id) => animationFrames.delete(id)
  const flushAnimationFrames = () => {
    const pending = [...animationFrames.values()]
    animationFrames.clear()
    for (const frame of pending) frame(Date.now())
  }
  const render = host(App, { 0: 'chat', 34: 's1', 49: '已有标题', ...initialStates }, true)
  t.after(() => {
    try { render.dispose() } finally {
      animationFrames.clear()
      for (const [key, descriptor] of [['requestAnimationFrame', previousRaf], ['cancelAnimationFrame', previousCancelRaf]]) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else delete globalThis[key]
      }
    }
  })
  render()
  return { render, flushAnimationFrames, ...listeners }
}

test('C16 usage settled totals replace already-counted summaries and reject stale or foreign projections', async (t) => {
  const stable = [{ ...msg('pi-u', 'user', 'usage question'), entryId: 'u' }, { ...msg('pi-a', 'assistant', 'usage answer'), entryId: 'a' }]
  const before = { input: 60, output: 10, cacheRead: 5, cacheWrite: 3 }
  const total = { input: 70, output: 20, cacheRead: 7, cacheWrite: 5 }
  const { render, event } = eventApp(t, { 3: stable }, {
    navigateSessionTree: async () => ({ ok: true, navigation: { cancelled: false }, snapshot: snapshot(stable, { usage: before }) })
  })
  const note = () => text(nodes(render(), (node) => node.props.className === 'composer-note')[0])
  await component(render(), 'SessionNodeTree').props.onNavigate({ sessionId: 's1', entryId: 'a', expectedLeafId: 'old', summarize: true })
  assert.match(note(), /68 in \/ 10 out/)
  nodes(render(), (node) => node.type === 'textarea')[0].props.onChange({ target: { value: 'next question' } })
  await nodes(render(), (node) => node.type === 'button' && node.props['aria-label'] === '发送')[0].props.onClick()
  event({ type: 'done', sessionId: 's1', seq: 20, text: 'next answer',
    usage: { input: 20, output: 15, cacheRead: 2, cacheWrite: 2 }, sessionUsage: total })
  assert.match(note(), /82 in \/ 20 out/, 'authoritative total replaces the legacy delta that includes an earlier summary')
  event({ type: 'ui_projection', sessionId: 's1', seq: 20, turnRevision: 2, ui: stable, usage: total })
  assert.match(note(), /82 in \/ 20 out/)
  for (const payload of [
    { sessionId: 'foreign', seq: 21, turnRevision: 3 },
    { sessionId: 's1', seq: 19, turnRevision: 1 },
    { sessionId: 's1', seq: 20, turnRevision: 2 }
  ]) event({ type: 'ui_projection', ...payload, ui: stable, usage: { input: 999, output: 999 } })
  assert.match(note(), /82 in \/ 20 out/, 'duplicate, older and foreign totals never replace the adopted total')
  nodes(render(), (node) => node.type === 'textarea')[0].props.onChange({ target: { value: 'settled projection correction' } })
  await nodes(render(), (node) => node.type === 'button' && node.props['aria-label'] === '发送')[0].props.onClick()
  event({ type: 'done', sessionId: 's1', seq: 30, text: 'projection answer', usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0 } })
  assert.match(note(), /102 in \/ 30 out/, 'legacy completions retain their incremental compatibility path')
  event({ type: 'ui_projection', sessionId: 's1', seq: 30, turnRevision: 3, ui: stable,
    usage: { input: 80, output: 25, cacheRead: 7, cacheWrite: 5 } })
  assert.match(note(), /92 in \/ 25 out/, 'committed canonical projection reconciles a previously incremental completion')
})

test('done event settles a running TaskRun and preserves other terminal states', async (t) => {
  const run = { id: 'chat-run', sessionId: 's1', title: '完成态核验', prompt: '完成态核验', status: 'running',
    createdAt: 1, updatedAt: 1, steps: [], stepSeq: 0, eventCount: 1 }
  const stop = { type: 'done', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, finishReason: 'stop' }
  const failed = { ...stop, error: 'provider error' }
  const aborted = { ...stop, finishReason: 'abort' }

  assert.equal(settleTaskRunOnDone(run, stop).status, 'done')
  assert.equal(settleTaskRunOnDone(run, failed).status, 'failed')
  assert.equal(settleTaskRunOnDone(run, aborted).status, 'paused')
  assert.equal(settleTaskRunOnDone({ ...run, status: 'cancelled' }, stop).status, 'cancelled')
  assert.equal(settleTaskRunOnDone(undefined, stop), undefined)

  const { render, event } = eventApp(t, { 3: [], 34: 's1', 49: '任务' }, { send: async () => ({ ok: true }) })
  await tick()
  nodes(render(), (node) => node.type === 'textarea')[0].props.onChange({ target: { value: '完成态核验' } })
  await nodes(render(), (node) => node.type === 'button' && node.props['aria-label'] === '发送')[0].props.onClick()
  event({ type: 'run', sessionId: 's1', run })
  event({ type: 'done', sessionId: 's1', seq: 1, text: '已完成', finishReason: 'stop', usage: stop.usage })
  assert.equal(component(render(), 'RunTrace')?.props.run.status, 'done')
})

test('C16 same-session reopen refreshes canonical usage while retaining editor and displayed messages', async () => {
  const render = setup({ activateSession: async () => snapshot([], { usage: { input: 71, output: 23, cacheRead: 11, cacheWrite: 5 } }) })
  nodes(render(), (node) => node.type === 'textarea')[0].props.onChange({ target: { value: 'PRESERVED-USAGE-DRAFT' } })
  await component(render(), 'Sidebar').props.onOpen({ id: 's1', type: 'task', title: 'same task', projectId: '', pinned: false, archived: false, updatedAt: 1 })
  assert.match(text(nodes(render(), (node) => node.props.className === 'composer-note')[0]), /87 in \/ 23 out/)
  assert.equal(nodes(render(), (node) => node.type === 'textarea')[0].props.value, 'PRESERVED-USAGE-DRAFT')
  assert.match(text(render()), /第三问/)
})

test('legacy projection preserves queue identity, rejects incompatible rows, and retries by exact identity', async (t) => {
  const queueOwnerId = 'queue-owner-1'
  const queueUserId = `q-${encodeURIComponent(queueOwnerId)}`
  const existing = [msg('legacy-u1', 'user', '已有问题'), msg('legacy-a1', 'assistant', '已有回答')]
  const queuedUser = { ...msg(queueUserId, 'user', 'QUEUED-USER'), request: { text: 'QUEUED-REQUEST-ONLY', images: ['X:/queue-owned.png'] } }
  const projected = [...existing, queuedUser, msg('legacy-a2', 'assistant', 'QUEUED-ANSWER')]
  const calls = []
  const { render, event } = eventApp(t, { 3: existing }, {
    rewindToUsers: async (...args) => { calls.push(['rewind', ...args]); return { ok: true, snapshot: snapshot([]) } },
    send: async (...args) => { calls.push(['send', ...args]); return { ok: true } }
  })
  event({ type: 'ui_projection', backend: 'legacy', sessionId: 's1', seq: 1, turnRevision: 1, ui: projected })
  let tree = render()
  assert.equal(nodes(tree, (node) => node.props.id === `msg-${queueUserId}`).length, 1, 'a legacy q-id projection is adopted')
  event({ type: 'ui_projection', backend: 'legacy', sessionId: 's1', seq: 2, turnRevision: 2, ui: projected })
  event({ type: 'ui_projection', backend: 'legacy', sessionId: 's1', seq: 1, turnRevision: 1, ui: [] })
  event({ type: 'ui_projection', backend: 'legacy', sessionId: 'foreign', seq: 3, turnRevision: 3, ui: [] })
  event({ type: 'ui_projection', backend: 'pi-session-manager', sessionId: 's1', seq: 3, turnRevision: 3, ui: [msg(queueUserId, 'user', 'REJECTED')] })
  tree = render()
  assert.equal(nodes(tree, (node) => node.props.id === `msg-${queueUserId}`).length, 1, 'SDK projections without entryId are rejected')
  assert.doesNotMatch(text(tree), /REJECTED/)

  const wrongIdentityUser = msg(`q-${encodeURIComponent('different-owner')}`, 'user', 'QUEUED-USER')
  event({ type: 'ui_projection', backend: 'legacy', sessionId: 's1', seq: 4, turnRevision: 4, ui: [...existing, queuedUser, wrongIdentityUser] })
  tree = render()
  assert.equal(nodes(tree, (node) => node.props.id === `msg-${queueUserId}`).length, 1)
  buttons(tree, '改')[2].props.onClick()
  tree = render()
  assert.equal(nodes(tree, (node) => node.type === 'textarea')[0].props.value, 'QUEUED-USER')
  buttons(tree, '重发')[0].props.onClick()
  await tick()
  assert.deepEqual(calls[0].slice(1, 2), [2])
  assert.deepEqual(calls[0][3], { userId: wrongIdentityUser.id, userTurnIndex: 2 })
  assert.deepEqual(calls[1].slice(1), ['QUEUED-USER', [], { text: 'QUEUED-USER', images: [], context: undefined }])
})

test('D01 manual compaction keeps draft/attachments, locks history and leaves identity-bound cancellation reachable', async () => {
  let release, payload, cancelled = 0
  const render = host(App, { 0: 'chat', 3: history, 7: 'COMPACT-DRAFT', 28: ['X:/figure.png'], 34: 's1' })
  window.api = {
    sessionEntryTree: async () => ({ available: true, tree: { sessionId: 's1', leafId: 'leaf-1' } }),
    compactSession: (request) => { payload = request; return new Promise((resolve) => { release = resolve }) },
    cancelSessionCompaction: async (sid) => { assert.equal(sid, 's1'); cancelled++; return { ok: true } },
  }
  component(render(), 'SessionCompactionControl').props.onCompact()
  await tick()
  assert.deepEqual(payload, { sessionId: 's1', expectedLeafId: 'leaf-1' })
  const pending = component(render(), 'SessionCompactionControl')
  assert.equal(pending.props.pending, true)
  assert.equal(pending.props.disabled, true)
  pending.props.onCancel(); await tick(); assert.equal(cancelled, 1)
  const info = { id: 'c1', reason: 'manual', status: 'cancelled', provider: 'p', model: 'm',
    source: { leafId: 'leaf-1', firstEntryId: 'first', lastEntryId: 'leaf-1', entryCount: 6 }, beforeTokens: 100, afterTokens: 100, tokensEstimated: true, requests: [] }
  release({ ok: false, error: 'cancelled', compaction: info }); await tick()
  const page = render()
  assert.equal(nodes(page, (node) => node.type === 'textarea')[0].props.value, 'COMPACT-DRAFT')
  assert.equal(nodes(page, (node) => node.props.className === 'attachment').length, 1)
  assert.equal(component(page, 'SessionCompactionControl').props.info.status, 'cancelled')
  const markup = renderToStaticMarkup(SessionCompactionControl({ info: { ...info, status: 'succeeded', afterTokens: 20,
    requests: [{ requestId: 'r1', provider: 'p', model: 'm', input: 10, output: 5, estimated: true, incomplete: true, estimatedCost: 0.1, currency: 'CNY', reportedCost: 0.2 }] },
    disabled: false, pending: false, onCompact() {}, onCancel() {} }))
  assert.match(markup, /压缩完成/)
  assert.match(markup, /first/)
  assert.match(markup, /用量估算/)
  assert.match(markup, /本地费用估算/)
  assert.match(markup, /未经真实账单核验/)
})

// Hook state numbers are the pre-existing navigation test contract; new state is appended.
test('SDK tree navigation keeps composer draft and attachments, locks concurrent operations and adopts only committed snapshot', async () => {
  let release, payload
  const render = host(App, { 0: 'chat', 3: history, 7: 'PRESERVED-DRAFT', 28: ['X:/figure.png'], 34: 's1' })
  window.api = { navigateSessionTree: (request) => { payload = request; return new Promise((resolve) => { release = resolve }) } }
  const request = { sessionId: 's1', entryId: 'entry-A', expectedLeafId: 'entry-B', summarize: false }
  const pending = component(render(), 'SessionNodeTree').props.onNavigate(request)
  assert.deepEqual(payload, request)
  assert.equal(component(render(), 'SessionTree').props.busy, true)
  assert.match(text(render()), /第三问/)
  assert.equal((await component(render(), 'SessionNodeTree').props.onNavigate(request)).ok, false)
  release({ ok: true, navigation: { cancelled: false }, snapshot: snapshot(history.slice(0, 2)) })
  await pending
  assert.doesNotMatch(text(render()), /第三答/)
  assert.equal(nodes(render(), (node) => node.type === 'textarea')[0].props.value, 'PRESERVED-DRAFT')
  assert.equal(nodes(render(), (node) => node.props.className === 'attachment').length, 1)
  assert.equal(component(render(), 'SessionTree').props.busy, false)
})

for (const origin of ['paper', 'chat']) for (const target of ['s1', 's2']) {
  test(`SDK activation handoff from ${origin} to ${target} reads nodes only after commit and keeps drafts session-bound`, async (t) => {
    let finishActivation, activating = false, currentId = 's1', prematureReads = 0, nodeProps, renderNodes
    const activations = [], reads = []
    const gate = new Promise((resolve) => { finishActivation = resolve })
    window.api = {
      activateSession: async (id) => {
        activations.push(id); activating = true
        await gate
        currentId = id; activating = false
        return snapshot([msg('target-user', 'user', 'TARGET_SESSION_HISTORY')], { id, resumeAvailable: true })
      },
      sessionEntryTree: async () => {
        reads.push(currentId)
        if (activating) { prematureReads++; throw new Error('会话历史提交或切换中，请稍后重试') }
        return { available: true, tree: { sessionId: currentId, leafId: `ready-${currentId}`, nodes: [] } }
      }
    }
    const render = host(App, { 0: origin, 3: history, 7: 'SESSION_ONE_DRAFT', 28: ['X:/figure.png'], 34: 's1' })
    t.after(() => { finishActivation(); renderNodes?.dispose(); render.dispose() })
    const renderPage = () => {
      const page = render(), element = component(page, 'SessionNodeTree')
      if (!element) { renderNodes?.dispose(); renderNodes = undefined; nodeProps = undefined; return page }
      if (!renderNodes || nodeProps.activeId !== element.props.activeId) {
        renderNodes?.dispose()
        renderNodes = host(() => SessionNodeTree(nodeProps), {}, true)
      }
      nodeProps = element.props
      renderNodes()
      return page
    }
    let page = renderPage(); await tick()
    const open = component(page, 'Sidebar').props.onOpen
    const item = { id: target, type: 'task', title: '已完成任务', projectId: 'topic', pinned: false, archived: false, updatedAt: 1 }
    const before = reads.length
    open(item)
    page = renderPage(); await tick()
    assert.equal(prematureReads, 0, 'the mounted tree must never race the activation transaction')
    assert.equal(reads.length, before, 'a mounted tree must defer reads until the activation acknowledgement')
    const pendingTree = component(page, 'SessionNodeTree')
    if (pendingTree) assert.equal(pendingTree.props.busy, true, 'history controls must be locked until activation commits')
    open(item)
    renderPage(); await tick()
    assert.deepEqual(activations, [target], 'a second click before React rerenders must not start a second activation')
    finishActivation(); await tick()
    page = renderPage(); await tick()
    const view = component(renderNodes(), 'SessionNodeTreeView')
    assert.ok(view, 'the committed session must expose its historical-node controls without another click')
    assert.equal(view.props.tree.sessionId, target)
    assert.equal(view.props.tree.leafId, `ready-${target}`)
    assert.equal(view.props.error, '')
    assert.equal(component(page, 'SessionNodeTree').props.busy, false)
    assert.equal(reads.length, before + 1, 'one completion event causes one fresh read even for the same id and unchanged messages')
    assert.equal(nodes(page, (node) => node.type === 'textarea')[0].props.value, target === 's1' ? 'SESSION_ONE_DRAFT' : '')
    assert.equal(nodes(page, (node) => node.props.className === 'attachment').length, target === 's1' ? 1 : 0)
    assert.deepEqual(component(page, 'SessionNodeTree').props.revision, target === 's1' ? history : [msg('target-user', 'user', 'TARGET_SESSION_HISTORY')])
  })
}

test('SDK same-session activation completion refreshes mounted nodes even when React batches away the busy state', async (t) => {
  let leafId = 'before-activation', reads = 0, nodeProps
  window.api = {
    activateSession: async () => { leafId = 'after-activation'; return snapshot(history) },
    sessionEntryTree: async () => { reads++; return { available: true, tree: { sessionId: 's1', leafId, nodes: [] } } }
  }
  const render = host(App, { 0: 'chat', 3: history, 7: 'UNCHANGED_DRAFT', 34: 's1' })
  nodeProps = component(render(), 'SessionNodeTree').props
  const renderNodes = host(() => SessionNodeTree(nodeProps), {}, true)
  t.after(() => { renderNodes.dispose(); render.dispose() })
  renderNodes(); await tick()
  assert.equal(component(renderNodes(), 'SessionNodeTreeView').props.tree.leafId, 'before-activation')
  component(render(), 'Sidebar').props.onOpen({ id: 's1', type: 'task' })
  // No render during the IPC promise: React may batch both busy writes into the final state.
  await tick()
  nodeProps = component(render(), 'SessionNodeTree').props
  assert.equal(nodeProps.busy, false)
  renderNodes(); await tick()
  assert.equal(component(renderNodes(), 'SessionNodeTreeView').props.tree.leafId, 'after-activation')
  assert.equal(reads, 2, 'completion must be observable independently of an intermediate busy render')
  assert.deepEqual(nodeProps.revision, history)
  assert.equal(nodes(render(), (node) => node.type === 'textarea')[0].props.value, 'UNCHANGED_DRAFT')
})

test('SDK activation failure keeps the current session and draft, reports the error and releases the handoff lock', async () => {
  let failActivation, calls = 0
  window.api = { activateSession: () => { calls++; return new Promise((_resolve, reject) => { failActivation = reject }) } }
  const render = host(App, { 0: 'chat', 3: history, 7: 'ORIGINAL_DRAFT', 28: ['X:/figure.png'], 34: 's1' })
  component(render(), 'Sidebar').props.onOpen({ id: 's2', type: 'task' })
  failActivation(new Error('fixture activation failure')); await tick()
  const page = render()
  assert.equal(component(page, 'SessionNodeTree').props.activeId, 's1')
  assert.equal(component(page, 'SessionNodeTree').props.busy, false)
  assert.equal(nodes(page, (node) => node.type === 'textarea')[0].props.value, 'ORIGINAL_DRAFT')
  assert.equal(nodes(page, (node) => node.props.className === 'attachment').length, 1)
  assert.deepEqual(component(page, 'SessionNodeTree').props.revision, history)
  assert.match(text(page), /fixture activation failure/)
  window.api.activateSession = async () => { calls++; return snapshot(history, { id: 's2' }) }
  component(page, 'Sidebar').props.onOpen({ id: 's2', type: 'task' }); await tick()
  assert.equal(calls, 2)
  assert.equal(component(render(), 'SessionNodeTree').props.activeId, 's2')
})

test('SDK node reads wait for busy completion on first send and continue with unchanged revision', async (t) => {
  let busy = true, reads = 0, leafId = 'first-turn'
  window.api = { sessionEntryTree: async () => { reads++; return { available: true, tree: { sessionId: 's1', leafId, nodes: [] } } } }
  const render = host(() => SessionNodeTree({ activeId: 's1', busy, revision: history, onNavigate: async () => ({ ok: true }) }), {}, true)
  t.after(render.dispose)
  render(); await tick()
  assert.equal(reads, 0, 'first-send mounting must wait for the runtime handoff')
  busy = false; render(); await tick()
  assert.equal(component(render(), 'SessionNodeTreeView').props.tree.leafId, 'first-turn')
  assert.equal(reads, 1)
  busy = true; render(); await tick()
  assert.equal(reads, 1, 'continuing a task must not read a mutating tree')
  leafId = 'continued-turn'; busy = false; render(); await tick()
  assert.equal(component(render(), 'SessionNodeTreeView').props.tree.leafId, 'continued-turn')
  assert.equal(reads, 2, 'completion must refresh even when message identity did not change')
})

test('SDK node read recovery clears only recovered read errors and keeps committed navigation failures visible', async (t) => {
  let busy = false, failure = true, reads = 0
  const tree = { sessionId: 's1', leafId: 'committed', nodes: [] }
  window.api = { sessionEntryTree: async () => {
    reads++
    if (failure) throw new Error('fixture tree unavailable')
    return { available: true, tree }
  } }
  const render = host(() => SessionNodeTree({ activeId: 's1', busy, revision: history, onNavigate: async () => ({
    ok: false, historyCommitted: true, requiresReopen: true, error: 'fixture host CAS拒绝，请重新打开会话',
    navigation: { cancelled: false, snapshot: tree }
  }) }), {}, true)
  t.after(render.dispose)
  render(); await tick()
  assert.match(text(render()), /历史节点读取失败.*fixture tree unavailable/)
  render(); await tick()
  assert.equal(reads, 1, 'persistent failures must not cause an unbounded retry loop')
  busy = true; render(); failure = false; busy = false; render(); await tick()
  let view = component(render(), 'SessionNodeTreeView')
  assert.ok(view, 'an explicit handoff completion must recover the previously missing controls')
  assert.equal(view.props.error, '')
  view.props.onNavigate('earlier'); await tick()
  render(); await tick()
  view = component(render(), 'SessionNodeTreeView')
  assert.match(view.props.error, /节点已切换，界面记录未保存.*host CAS拒绝/)
  busy = true; render(); busy = false; render(); await tick()
  assert.match(component(render(), 'SessionNodeTreeView').props.error, /节点已切换，界面记录未保存.*host CAS拒绝/, 'successful reads do not erase committed-navigation failures')
})

for (const outcome of ['resolve', 'reject']) test(`SDK node read ${outcome} from before a handoff cannot replace the completed tree`, async (t) => {
  let busy = false, finishOld, reads = 0
  window.api = { sessionEntryTree: () => {
    reads++
    if (reads === 1) return new Promise((resolve, reject) => { finishOld = outcome === 'resolve' ? resolve : reject })
    return Promise.resolve({ available: true, tree: { sessionId: 's1', leafId: 'after-handoff', nodes: [] } })
  } }
  const render = host(() => SessionNodeTree({ activeId: 's1', busy, revision: history, onNavigate: async () => ({ ok: true }) }), {}, true)
  t.after(render.dispose)
  render()
  busy = true; render()
  busy = false; render(); await tick()
  finishOld(outcome === 'resolve' ? { available: true, tree: { sessionId: 's1', leafId: 'before-handoff', nodes: [] } } : new Error('stale busy rejection'))
  await tick()
  const view = component(render(), 'SessionNodeTreeView')
  assert.ok(view)
  assert.equal(view.props.tree.leafId, 'after-handoff')
  assert.equal(view.props.error, '')
  assert.equal(reads, 2)
})

test('SDK node tree passes stable leaf and summary choice, keeps cancel reachable while navigation is pending', async () => {
  const tree = { sessionId: 's1', leafId: 'B', nodes: [
    { id: 'A', parentId: null, type: 'message', timestamp: '1', label: '问题A', preview: 'A', childrenIds: ['B'], isActive: true, isCurrent: false },
    { id: 'B', parentId: 'A', type: 'message', timestamp: '2', label: '回答B', preview: 'B', childrenIds: [], isActive: true, isCurrent: true }
  ] }
  let release, received, cancelled = 0
  window.api = { sessionEntryTree: async () => ({ available: true, tree }), cancelSessionTreeNavigation: async (sid) => { assert.equal(sid, 's1'); cancelled++; return { ok: true } } }
  const render = host(() => SessionNodeTree({ activeId: 's1', busy: false, revision: 1, onNavigate: (request) => { received = request; return new Promise((resolve) => { release = resolve }) } }), {}, true)
  render(); await tick()
  let view = component(render(), 'SessionNodeTreeView')
  view.props.onSummarize(false)
  view = component(render(), 'SessionNodeTreeView'); view.props.onNavigate('A'); await tick()
  assert.deepEqual(received, { sessionId: 's1', entryId: 'A', expectedLeafId: 'B', summarize: false })
  const pendingView = component(render(), 'SessionNodeTreeView')
  const pendingMarkup = SessionNodeTreeView(pendingView.props)
  assert.equal(buttons(pendingMarkup, '问题A（当前路径）')[0].props.disabled, true)
  assert.equal(buttons(pendingMarkup, '取消节点切换')[0].props.disabled, undefined)
  pendingView.props.onCancel(); await tick(); assert.equal(cancelled, 1)
  release({ ok: true, navigation: { cancelled: true, snapshot: tree } }); await tick()
  assert.equal(component(render(), 'SessionNodeTreeView').props.tree.leafId, 'B')
  assert.match(component(render(), 'SessionNodeTreeView').props.error, /已取消/)
  render.dispose()
})

test('SDK recovered editor text is retained until the editor accepts it and cannot be restored while busy', async (t) => {
  const tree = { sessionId: 's1', leafId: 'B', nodes: [] }
  const recovered = 'RECOVERED-ORIGINAL-QUESTION'
  const received = []
  let accepted = false, busy = false
  window.api = { sessionEntryTree: async () => ({ available: true, tree }) }
  const render = host(() => SessionNodeTree({ activeId: 's1', busy, revision: 1,
    onNavigate: async () => ({ ok: true, navigation: { cancelled: false, snapshot: tree, editorText: recovered } }),
    onRestoreEditorText: (value) => { received.push(value); return accepted }
  }), {}, true)
  t.after(render.dispose)
  render(); await tick()
  component(render(), 'SessionNodeTreeView').props.onNavigate('A'); await tick()
  let view = component(render(), 'SessionNodeTreeView')
  assert.equal(view.props.editorText, recovered)
  assert.equal(view.props.onRestoreEditorText(recovered), false)
  assert.equal(component(render(), 'SessionNodeTreeView').props.editorText, recovered, 'a rejected restoration must leave recovery reachable')
  busy = true
  view = component(render(), 'SessionNodeTreeView')
  assert.equal(buttons(SessionNodeTreeView(view.props), '将恢复的问题放入编辑器')[0].props.disabled, true)
  assert.equal(view.props.onRestoreEditorText(recovered), false)
  assert.deepEqual(received, [recovered], 'busy restoration must not invoke the App editor callback')
  busy = false; accepted = true
  assert.equal(component(render(), 'SessionNodeTreeView').props.onRestoreEditorText(recovered), true)
  assert.equal(component(render(), 'SessionNodeTreeView').props.editorText, null)
  assert.deepEqual(received, [recovered, recovered])
})

test('App editor restoration returns explicit acceptance and preserves existing draft or attachments without sending', () => {
  window.api = new Proxy({}, { get(_target, key) { throw new Error(`恢复问题不应访问IPC: ${String(key)}`) } })
  for (const [draft, attachments] of [['已有输入', []], ['', ['X:/figure.png']]]) {
    const render = host(App, { 0: 'chat', 7: draft, 28: attachments, 34: 's1' })
    assert.equal(component(render(), 'SessionNodeTree').props.onRestoreEditorText('原始问题'), false)
    const tree = render()
    assert.equal(nodes(tree, (n) => n.type === 'textarea')[0].props.value, draft)
    assert.equal(nodes(tree, (n) => n.props.className === 'attachment').length, attachments.length)
    assert.match(text(tree), /原问题已保留在历史节点提示中/)
  }
  const empty = host(App, { 0: 'chat', 34: 's1' })
  assert.equal(component(empty(), 'SessionNodeTree').props.onRestoreEditorText('原始问题'), true)
  assert.equal(nodes(empty(), (n) => n.type === 'textarea')[0].props.value, '原始问题')
})

test('SDK committed navigation projection failure adopts actual UI and reports reopen without claiming unchanged history', async () => {
  const render = setup({ navigateSessionTree: async () => ({ ok: false, historyCommitted: true, requiresReopen: true,
    error: '宿主CAS拒绝，请重新打开会话', snapshot: snapshot(history.slice(0, 2)),
    navigation: { cancelled: false, leafId: 'A', snapshot: { sessionId: 's1', leafId: 'A', nodes: [] } } }) })
  const result = await component(render(), 'SessionNodeTree').props.onNavigate({ sessionId: 's1', entryId: 'A', expectedLeafId: 'B', summarize: false })
  assert.equal(result.historyCommitted, true)
  assert.doesNotMatch(text(render()), /第三答/)
  assert.match(text(render()), /节点已切换，界面记录未保存[\s\S]*重新打开/)
  assert.doesNotMatch(text(render()), /节点切换失败/)
})

for (const historyCommitted of [true, false]) test(`SDK node component distinguishes historyCommitted=${historyCommitted} and retains actual selected tree`, async () => {
  let tree = { sessionId: 's1', leafId: 'B', nodes: [] }
  window.api = { sessionEntryTree: async () => ({ available: true, tree }) }
  const render = host(() => SessionNodeTree({ activeId: 's1', busy: false, revision: 1, onNavigate: async () => {
    if (historyCommitted) tree = { ...tree, leafId: 'A' }
    return { ok: false, historyCommitted, requiresReopen: historyCommitted, error: historyCommitted ? '请重新打开会话' : '无效节点',
      ...(historyCommitted ? { navigation: { cancelled: false, snapshot: tree } } : {}) }
  } }), {}, true)
  render(); await tick()
  component(render(), 'SessionNodeTreeView').props.onNavigate('A'); await tick()
  const view = component(render(), 'SessionNodeTreeView')
  assert.equal(view.props.tree.leafId, historyCommitted ? 'A' : 'B')
  assert.match(view.props.error, historyCommitted ? /节点已切换，界面记录未保存.*重新打开/ : /节点切换失败.*无效节点/)
  if (historyCommitted) assert.doesNotMatch(view.props.error, /原历史节点已保留|节点切换失败/)
  render.dispose()
})

test('A-02 三轮历史重试第一轮提交稳定目标与空前缀，提交后才发送', async () => {
  const calls = []
  let resolveCommit
  const render = setup({
    rewindToUsers: (...args) => { calls.push(['rewind', ...args]); return new Promise((resolve) => { resolveCommit = resolve }) },
    send: async (...args) => { calls.push(['send', ...args]); return { ok: true } }
  })
  buttons(render(), '重试')[0].props.onClick()
  await tick()
  assert.match(text(render()), /第三问/, '提交中不得先裁UI')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], ['rewind', 0, [], { userId: 'u1', userTurnIndex: 0 }])
  resolveCommit({ ok: true, snapshot: snapshot([]) })
  await tick()
  assert.deepEqual(calls[1], ['send', '第一问', [], { text: '第一问', images: [], context: undefined }])
  assert.doesNotMatch(text(render()), /第二问|第三答/)
})

test('A-02 写入失败保留全部消息，编辑草稿可继续修改且不发送', async () => {
  let sent = 0
  const render = setup({ rewindToUsers: async () => ({ ok: false, error: 'disk full' }), send: async () => { sent++; return { ok: true } } })
  buttons(render(), '改')[0].props.onClick()
  const editor = nodes(render(), (n) => n.type === 'textarea' && n.props.autoFocus)[0]
  editor.props.onChange({ target: { value: '修改后的第一问' } })
  buttons(render(), '重发')[0].props.onClick()
  await tick()
  assert.equal(sent, 0)
  assert.match(text(render()), /第三答|disk full/)
  assert.equal(nodes(render(), (n) => n.type === 'textarea' && n.props.autoFocus)[0].props.value, '修改后的第一问')
})

test('A-02 历史重试保留已展开引用和图片路径', async () => {
  const calls = []
  const render = host(App, { 0: 'chat', 3: [{ ...history[0], request: { text: '第一问\n引用证据', images: ['X:/figure.png'] } }, history[1]], 34: 's1' })
  window.api = { rewindToUsers: async () => ({ ok: true, snapshot: snapshot([]) }), send: async (...args) => { calls.push(args); return { ok: true } } }
  buttons(render(), '重试')[0].props.onClick()
  await tick()
  assert.deepEqual(calls, [['第一问\n引用证据', ['X:/figure.png'], { text: '第一问\n引用证据', images: ['X:/figure.png'], context: undefined }]])
})

test('A-02 编辑历史问题重新绑定正文，保留原上下文和图片且metadata与实际发送一致', async () => {
  const calls = []
  const context = '\n\n【引用素材】IMMUTABLE-EVIDENCE'
  const request = { text: `第一问${context}`, images: ['X:/figure.png'], context }
  const render = host(App, { 0: 'chat', 3: [{ ...history[0], request }, history[1]], 34: 's1' })
  window.api = {
    rewindToUsers: async (...args) => { calls.push(['rewind', ...args]); return { ok: true, snapshot: snapshot([]) } },
    send: async (...args) => { calls.push(['send', ...args]); return { ok: true } }
  }
  buttons(render(), '改')[0].props.onClick()
  nodes(render(), (n) => n.type === 'textarea' && n.props.autoFocus)[0].props.onChange({ target: { value: '编辑后的问题' } })
  buttons(render(), '重发')[0].props.onClick(); await tick()
  assert.deepEqual(calls, [
    ['rewind', 0, [], { userId: 'u1', userTurnIndex: 0 }],
    ['send', `编辑后的问题${context}`, ['X:/figure.png'], { text: `编辑后的问题${context}`, images: ['X:/figure.png'], context }]
  ])
  assert.deepEqual(request, { text: `第一问${context}`, images: ['X:/figure.png'], context }, 'editing must not mutate the stored request for the old entry')
})

test('A-03 分叉采用主进程快照及模型用量，发出来源节点协议', async () => {
  let payload
  const render = setup({ forkSession: async (args) => { payload = args; return snapshot([history[0], history[1]], { id: 'fork' }) } })
  await buttons(render(), '分支')[0].props.onClick()
  await tick()
  assert.equal(payload.parentMessageId, 'a1')
  assert.equal(payload.userCount, 1)
  assert.equal(payload.userTurnIndex, 0)
  assert.equal(payload.sourceSessionId, 's1')
  assert.doesNotMatch(text(render()), /第二问|第三答/)
  assert.equal(component(render(), 'SessionTree').props.activeId, 'fork')
  assert.match(text(render()), /权威分支/)
})

test('A-04 输入后切模式、不再打字直接Enter仅调用追加一次；鼠标发送独立于暂停', async (t) => {
  for (const [initialMode, nextMode, sendLabel] of [['steer', 'follow', '发送追加'], ['follow', 'steer', '发送插话']]) {
    for (const [label, draft, attachments, unsupported] of [
      ['纯文本', '追加内容', [], false],
      ['附件', '附件草稿', ['X:/figure.png'], true],
      ['引用', '@资料', [], true]
    ]) await t.test(`${initialMode} -> ${nextMode} / ${label}`, async (t) => {
      const calls = []
      let focusedTarget, queueReads = 0
      const render = host(App, { 0: 'chat', 3: history, 7: '', 8: true, 10: initialMode, 28: attachments, 34: 's1' })
      t.after(render.dispose)
      window.api = {
        followUp: async (s) => { calls.push(['follow', s]); return { ok: true } },
        steer: async (s) => { calls.push(['steer', s]); return { ok: true } },
        queueStatus: async () => { queueReads++; return queue }
      }
      // Keep stable focus targets across renders; only the real App ref can restore composer focus after a click.
      const composerTarget = { element: null, focus() { focusedTarget = this } }
      const modeTarget = { element: null, focus() { focusedTarget = this } }
      const renderPage = () => {
        const tree = render()
        composerTarget.element = nodes(tree, (n) => n.type === 'textarea')[0]
        composerTarget.element.props.ref.current = composerTarget
        modeTarget.element = buttons(tree, '插话')[0] ?? buttons(tree, '追加')[0]
        return tree
      }
      const click = (target) => { target.focus(); target.element.props.onClick() }
      const pressEnter = (overrides = {}) => {
        const target = focusedTarget
        let prevented = false
        target.element.props.onKeyDown?.({
          nativeEvent: { isComposing: false }, key: 'Enter', shiftKey: false, ...overrides,
          preventDefault() { prevented = true }
        })
        // Native Enter goes to the focused element, including button activation if focus was not restored.
        if (!prevented && target.element.type === 'button') click(target)
        return prevented
      }
      renderPage()
      composerTarget.focus()
      composerTarget.element.props.onChange({ target: { value: draft } })
      let tree = renderPage()
      assert.equal(composerTarget.element.props.value, draft, 'input must exist before switching modes')
      assert.deepEqual(nodes(tree, (n) => n.props.className === 'attachment').map((n) => n.props.title), attachments)
      click(modeTarget)
      assert.equal(focusedTarget?.element.type, 'textarea', 'the mode click must synchronously restore composer focus')
      tree = renderPage()
      assert.equal(focusedTarget, composerTarget, 'rerendering must retain the restored focus')
      assert.ok(buttons(tree, sendLabel)[0])
      assert.ok(buttons(tree, '暂停任务')[0])
      assert.equal(composerTarget.element.props.value, draft, 'switching must preserve the draft without another input event')
      assert.deepEqual(nodes(tree, (n) => n.props.className === 'attachment').map((n) => n.props.title), attachments)
      assert.deepEqual(calls, [], 'switching modes must not submit')
      assert.equal(pressEnter({ nativeEvent: { isComposing: true } }), false)
      assert.equal(pressEnter({ shiftKey: true }), false)
      assert.deepEqual(calls, [], 'composing and Shift+Enter must not submit')
      assert.equal(pressEnter(), true)
      assert.equal(pressEnter(), true)
      await tick()
      tree = renderPage()
      assert.deepEqual(calls, unsupported ? [] : [[nextMode, draft]], 'focused Enter must submit only once through the current mode')
      assert.equal(queueReads, unsupported ? 0 : 1)
      assert.equal(composerTarget.element.props.value, unsupported ? draft : '')
      assert.deepEqual(nodes(tree, (n) => n.props.className === 'attachment').map((n) => n.props.title), attachments)
      assert.equal(focusedTarget, composerTarget)
      if (unsupported) assert.match(text(tree), /暂不支持附件或 @ 引用[\s\S]*输入内容已保留/)
      else assert.deepEqual(component(tree, 'InstructionQueue').props.snapshot, queue)
    })
  }
})

test('A-04 运行附件和引用明确拒绝，不触发网络且保持输入', async () => {
  let called = 0
  const api = { steer: async () => { called++; return { ok: true } }, followUp: async () => { called++; return { ok: true } }, queueStatus: async () => queue }
  await assert.rejects(appendRunningInstruction(api, 'steer', 'text', ['figure.png'], false), /暂不支持附件/)
  await assert.rejects(appendRunningInstruction(api, 'follow', '@资料', [], true), /@ 引用/)
  assert.equal(called, 0)
  const render = host(App, { 0: 'chat', 7: '@资料', 8: true, 34: 's1' })
  window.api = api
  await buttons(render(), '发送插话')[0].props.onClick()
  assert.equal(nodes(render(), (n) => n.type === 'textarea')[0].props.value, '@资料')
  assert.match(text(render()), /输入内容已保留/)
  assert.equal(called, 0)
})

test('A-04 空闲发送统一构造文件/素材/译文/论文引用与附件并清理输入', async () => {
  const calls = []
  const refs = [
    { token: '@file', kind: 'file', id: 'X:/source.md', label: 'source' },
    { token: '@snippet', kind: 'snippet', id: 'snip', label: 'evidence' },
    { token: '@doc', kind: 'doc', id: 'doc1', label: 'translation' },
    { token: '@paper', kind: 'paper', id: 'paper1', label: 'paper' }
  ]
  const render = host(App, { 0: 'chat', 7: '核对 @file @snippet @doc @paper', 21: refs, 28: ['X:/figure.png', 'X:/data.csv'], 34: 's1', 48: [{ id: 'snip', text: 'SNIPPET_EVIDENCE' }], 49: '既有任务' })
  window.api = {
    openDoc: async (id) => { calls.push(['doc', id]); return { out: ['TRANSLATION_EVIDENCE'], text: 'source' } },
    openPaper: async (id) => { calls.push(['paper', id]); return { sections: [{ title: '证据', content: 'PAPER_EVIDENCE' }] } },
    send: async (...args) => { calls.push(['send', ...args]); return { ok: true } }
  }
  await nodes(render(), (n) => n.type === 'button' && n.props['aria-label'] === '发送')[0].props.onClick()
  assert.deepEqual(calls.slice(0, 2), [['doc', 'doc1'], ['paper', 'paper1']])
  const [, payload, images, request] = calls[2]
  assert.match(payload, /核对[\s\S]*X:\/source\.md[\s\S]*SNIPPET_EVIDENCE[\s\S]*TRANSLATION_EVIDENCE[\s\S]*PAPER_EVIDENCE[\s\S]*X:\/data\.csv/)
  assert.doesNotMatch(payload, /@file|@snippet|@doc|@paper/)
  assert.deepEqual(images, ['X:/figure.png'])
  assert.deepEqual(request, { text: payload, images, context: payload.slice(payload.indexOf('\n\n')) })
  assert.ok(request.context.startsWith('\n\n【引用文件：'), 'metadata retains only the exact expanded context suffix for later editing')
  const tree = render()
  assert.equal(nodes(tree, (n) => n.type === 'textarea')[0].props.value, '')
  assert.equal(nodes(tree, (n) => n.props.className === 'attachment').length, 0)
})

test('A-04 真实App运行中附带文件明确拒绝，保留输入和附件且不展开引用', async () => {
  const render = host(App, { 0: 'chat', 7: '追加资料', 8: true, 28: ['X:/fixture.txt'], 34: 's1' })
  window.api = new Proxy({}, { get(_target, key) { throw new Error(`不应访问IPC: ${String(key)}`) } })
  await buttons(render(), '发送插话')[0].props.onClick()
  assert.match(text(render()), /暂不支持附件/)
  assert.equal(nodes(render(), (n) => n.type === 'textarea')[0].props.value, '追加资料')
  assert.equal(nodes(render(), (n) => n.props.className === 'attachment').length, 1)
})

test('A-05 App挂载按审批ID隔离的分页预览，批准/拒绝保持原请求ID', async () => {
  const marker = 'APP_CONFIRM_PAGE_TWO_UNIQUE_MARKER'
  const req = { id: 'approve-1', name: 'write_file', args: { path: 'X:/fixture.txt', content: 'x'.repeat(13000) + marker } }
  const render = host(App, { 0: 'chat', 55: req })
  const replies = []
  window.api = { replyConfirm: async (...args) => { replies.push(args); return true } }
  const element = component(render(), 'ConfirmChangePreview')
  assert.ok(element, '实际确认弹窗接入分页组件')
  assert.equal(element.key, req.id)
  assert.deepEqual(element.props, { name: req.name, args: req.args })
  const preview = host(() => element.type(element.props))
  buttons(preview(), '查看完整待提交参数（批准前）')[0].props.onClick()
  assert.doesNotMatch(text(preview()), new RegExp(marker))
  buttons(preview(), '下一页参数')[0].props.onClick()
  assert.match(text(preview()), new RegExp(marker))
  buttons(render(), '拒绝')[0].props.onClick()
  assert.deepEqual(replies, [['approve-1', false]])
  assert.equal(component(render(), 'ConfirmChangePreview'), undefined)
  const another = host(App, { 0: 'chat', 55: { ...req, id: 'approve-2' } })
  assert.equal(component(another(), 'ConfirmChangePreview').key, 'approve-2')
  buttons(another(), '允许')[0].props.onClick()
  assert.deepEqual(replies.at(-1), ['approve-2', true])
})

test('E-02 App审批事件将任务身份接到详情，异会话/异任务请求与迟到关闭不覆盖当前审批', async (t) => {
  const oldMedia = window.matchMedia, oldRoot = document.documentElement
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  document.documentElement = { dataset: {}, style: {} }
  t.after(() => { window.matchMedia = oldMedia; document.documentElement = oldRoot })
  let event, confirm, close
  const run = { id: 'owned-run', sessionId: 's1', title: '现有任务', prompt: '审批接线核验', status: 'running', steps: [], updatedAt: 1 }
  window.api = {
    getConfig: () => new Promise(() => {}), setTheme: async () => true, listTasks: async () => [run],
    queueStatus: async () => ({ queued: 0, preview: '', items: [] }), send: async () => ({ ok: true }),
    onWorkbenchChanged: () => () => {}, onRecovered: () => () => {}, onDataDamaged: () => () => {},
    onAgentEvent: (fn) => { event = fn; return () => {} },
    onConfirmRequest: (fn) => { confirm = fn; return () => {} },
    onConfirmClose: (fn) => { close = fn; return () => {} }
  }
  const render = host(App, { 0: 'chat', 7: '核验审批接线', 34: 's1', 49: '已有任务' }, true)
  t.after(render.dispose)
  await nodes(render(), (n) => n.type === 'button' && n.props['aria-label'] === '发送')[0].props.onClick()
  event({ type: 'run', sessionId: 's1', run })
  buttons(render(), '任务')[0].props.onClick()
  const req = { id: 'owned-confirm', sessionId: 's1', taskRunId: run.id, name: 'write_file', args: { path: 'X:/fixture.txt' } }
  confirm(req)
  const detail = () => {
    const props = component(render(), 'TaskConsole').props
    assert.equal(props.pendingApprovalTaskRunId, run.id)
    return TaskConsoleView({ ...props, runs: [run], docs: [], selected: run.id, events: [], loading: false, error: '', onSelect() {}, onRefresh() {}, onCancel: async () => {}, onOpenPath() {} })
  }
  assert.match(text(detail()), /待审批：write_file/)
  assert.equal(component(render(), 'ConfirmChangePreview').key, req.id)
  for (const foreign of [{ ...req, id: 'foreign-session', sessionId: 'other-session' }, { ...req, id: 'foreign-run', taskRunId: 'other-run' }]) {
    confirm(foreign)
    assert.equal(component(render(), 'ConfirmChangePreview').key, req.id)
    assert.match(text(detail()), /待审批：write_file/)
  }
  for (const stale of [
    undefined, {}, { sessionId: 's1', taskRunId: run.id },
    { id: 'old-confirm', sessionId: 's1', taskRunId: run.id },
    { id: req.id, sessionId: 's1', taskRunId: 'old-run' },
    { id: req.id, sessionId: 'old-session', taskRunId: run.id },
    { id: req.id }, req.id,
    { id: req.id, taskRunId: run.id, runId: 'conflicting-run' }
  ]) {
    close(stale)
    assert.equal(component(render(), 'ConfirmChangePreview').key, req.id)
    assert.match(text(detail()), /待审批：write_file/)
  }
  confirm({ ...req, id: 'replacement-confirm', runId: run.id })
  close({ id: req.id, sessionId: 's1', taskRunId: run.id })
  assert.equal(component(render(), 'ConfirmChangePreview').key, 'replacement-confirm')
  close({ id: 'replacement-confirm', sessionId: 's1', runId: run.id })
  assert.equal(component(render(), 'ConfirmChangePreview'), undefined)
  assert.equal(component(render(), 'TaskConsole').props.pendingApproval, '')
})

test('B-03 App已有分支入口切换真实目标会话，运行中禁止激活', async () => {
  const calls = []
  const render = setup({ activateSession: async (id) => { calls.push(id); return snapshot([msg('other-user', 'user', 'OTHER_BRANCH_CONTENT')]) } })
  component(render(), 'SessionTree').props.onSelect('other-branch')
  await tick()
  assert.deepEqual(calls, ['other-branch'])
  assert.equal(component(render(), 'SessionTree').props.activeId, 'other-branch')
  assert.match(text(render()), /OTHER_BRANCH_CONTENT/)
  const busy = host(App, { 0: 'chat', 8: true, 34: 's1' })
  component(busy(), 'SessionTree').props.onSelect('blocked')
  await tick()
  assert.deepEqual(calls, ['other-branch'])
  assert.match(text(busy()), /请先暂停当前任务/)
})

test('任务资源从App任务入口进入设置子页，原始命令放回输入后只在发送时交主进程', async () => {
  const calls = []
  const cfg = { providers: [], defaults: { chat: {} }, runtime: { thinkingLevel: 'off' }, ui: {}, workspace: { roots: [] }, llm: { contextWindow: 4096 } }
  const render = host(App, { 0: 'chat', 1: cfg, 34: 's1', 49: '既有任务' })
  const api = { list: async () => ({ ok: true, value: { resources: [], issues: [] } }), expand: async () => { throw new Error('App不应展开资源命令') } }
  window.api = { taskResources: api, send: async (...args) => { calls.push(args); return { ok: true } } }
  buttons(render(), '任务资源')[0].props.onClick()
  const settings = component(render(), 'SettingsView')
  assert.equal(settings.props.section, 'task-resources')
  assert.equal(settings.props.taskResources.type.name, 'TaskResourcesPanel')
  assert.equal(settings.props.taskResources.props.api, api)
  await settings.props.taskResources.props.onUsePrompt('/skill:review 检查证据')
  assert.equal(calls.length, 0, '放入输入不会发送')
  assert.equal(component(render(), 'SettingsView'), undefined)
  const composer = nodes(render(), (n) => n.type === 'textarea')[0]
  assert.equal(composer.props.value, '/skill:review 检查证据')
  composer.props.onKeyDown({ nativeEvent: {}, key: 'Enter', shiftKey: false, preventDefault() {} })
  await tick()
  assert.deepEqual(calls, [['/skill:review 检查证据', [], { text: '/skill:review 检查证据', images: [], context: '' }]])
})

test('任务资源回填不覆盖已有草稿，设置保存失败也不离开当前页', async () => {
  const cfg = { providers: [], defaults: { chat: {} }, runtime: { thinkingLevel: 'off' }, ui: {}, workspace: { roots: [] }, llm: { contextWindow: 4096 }, permission: 'full' }
  const render = host(App, { 0: 'chat', 1: cfg, 7: '原输入', 34: 's1' })
  window.api = { taskResources: {}, saveConfig: async () => { throw new Error('fixture save failed') } }
  buttons(render(), '任务资源')[0].props.onClick()
  await component(render(), 'SettingsView').props.taskResources.props.onUsePrompt('/prompt:summary topic="x"')
  assert.match(text(render()), /原输入已保留/)
  assert.ok(component(render(), 'SettingsView'))
  await component(render(), 'SettingsView').props.onBack()
  assert.equal(nodes(render(), (n) => n.type === 'textarea')[0].props.value, '原输入')
  nodes(render(), (n) => n.type === 'textarea')[0].props.onChange({ target: { value: '' } })
  buttons(render(), '任务资源')[0].props.onClick()
  component(render(), 'SettingsView').props.onChange({ ...cfg, project: 'X:/draft' })
  await component(render(), 'SettingsView').props.taskResources.props.onUsePrompt('/skill:review check')
  const settings = component(render(), 'SettingsView')
  assert.ok(settings)
  assert.match(settings.props.saveError, /fixture save failed/)
})

test('E-01 撤回只调用稳定id，已消费项目没有撤回/重排伪入口', async () => {
  const calls = []
  const tree = InstructionQueue({ snapshot: { ...queue, items: [...queue.items, { id: 'done', kind: 'steer', text: '已执行', status: 'consumed', at: 1 }] }, pending: false, onWithdraw: (id) => calls.push(id), onClear() {} })
  assert.equal(buttons(tree, '撤回').length, 1)
  buttons(tree, '撤回')[0].props.onClick()
  assert.deepEqual(calls, ['q1'])
  assert.doesNotMatch(text(tree), /重排|编辑指令/)
  assert.match(text(tree), /已消费/)
  const after = { queued: 0, preview: '', items: [] }
  assert.equal(await withdrawInstruction({ removeQueued: async (id) => { assert.equal(id, 'q1'); return { ok: true, snapshot: after } } }, 'q1'), after)
  await assert.rejects(withdrawInstruction({ removeQueued: async () => ({ ok: false, error: 'already consumed' }) }, 'q1'), /already consumed/)
})

test('B-03 会话树保持A→B与A→C，旧线性/孤立/环状节点可导航且无文件回滚入口', () => {
  const data = [{ id: 'C', title: 'C', parentId: 'A' }, { id: 'A', title: 'A' }, { id: 'B', title: 'B', parentId: 'A' }, { id: 'old', title: '旧会话' }, { id: 'orphan', title: '孤立', parentId: 'missing' }, { id: 'cycle', title: '环', parentId: 'cycle' }]
  assert.deepEqual(orderSessionTree(data).map((x) => [x.node.id, x.depth]), [['A', 0], ['C', 1], ['B', 1], ['old', 0], ['orphan', 0], ['cycle', 0]])
  const calls = []
  const tree = SessionTreeView({ nodes: data, activeId: 'B', busy: false, error: '', onSelect: (id) => calls.push(id), onRefresh() {} })
  buttons(tree, '分支 · C')[0].props.onClick()
  assert.deepEqual(calls, ['C'])
  assert.match(text(tree), /不撤销或重跑文件改动/)
  assert.equal(buttons(SessionTreeView({ nodes: data, activeId: 'B', busy: true, error: '', onSelect() {}, onRefresh() {} }), '分支 · C')[0].props.disabled, true)
})

test('E-02 任务卡继续真正调用原taskId续跑，使用snapshot恢复现场而非新建任务', async () => {
  const calls = []
  const render = setup({ resumeTask: async (id) => { calls.push(['resume', id]); return { ok: true, sessionId: 'original', snapshot: snapshot([history[0]]) } } })
  buttons(render(), '任务')[0].props.onClick()
  component(render(), 'TaskConsole').props.onResumeRun({ id: 'run-id', sessionId: 'original', status: 'paused' })
  await tick()
  assert.deepEqual(calls, [['resume', 'run-id']])
  assert.equal(component(render(), 'SessionTree').props.activeId, 'original')
  assert.ok(buttons(render(), '暂停任务')[0])
  assert.match(text(render()), /第一问/)
  assert.doesNotMatch(text(render()), /第三问/)
})

test('C13 task-console resume preserves an early approval after denying an earlier task in the same session', async (t) => {
  const replies = []
  let finishResume
  const oldRun = { id: 'denied-run', sessionId: 's1', status: 'running', steps: [] }
  const run = { id: 'resume-run', sessionId: 's1', title: 'C13 task', prompt: 'PI_UI_TASK C13-CONSOLE-RESUME', status: 'paused', steps: [] }
  const oldRequest = { id: 'denied-approval', sessionId: 's1', taskRunId: oldRun.id, name: 'write_file', args: {} }
  const request = { id: 'resume-approval', sessionId: 's1', runId: run.id, name: 'academic_save_document', args: { name: 'isolated document' } }
  const { render, event, confirm, close } = eventApp(t, { 7: 'PI_UI_APPROVAL C13-MANUAL-DENY' }, {
    replyConfirm: async (...args) => { replies.push(args); return true },
    resumeTask: (id) => { assert.equal(id, run.id); return new Promise((resolve) => { finishResume = resolve }) }
  })
  const send = () => nodes(render(), (node) => node.type === 'button' && node.props['aria-label'] === '发送')[0].props.onClick()
  await send()
  event({ type: 'run', sessionId: 's1', run: oldRun })
  confirm(oldRequest)
  buttons(render(), '拒绝')[0].props.onClick()
  event({ type: 'run', sessionId: 's1', run: { ...oldRun, status: 'done' } })
  event({ type: 'done', sessionId: 's1', seq: 1, text: 'DENIED' })
  nodes(render(), (node) => node.type === 'textarea')[0].props.onChange({ target: { value: run.prompt } })
  await send()
  event({ type: 'run', sessionId: 's1', run: { ...run, status: 'running' } })
  event({ type: 'tool_start', sessionId: 's1', seq: 2, id: 'read', name: 'read_file', args: {} })
  event({ type: 'tool_end', sessionId: 's1', seq: 2, id: 'read', preview: 'READ_COMPLETE', isError: false })
  window.api.abort = async () => {
    event({ type: 'run', sessionId: 's1', run })
    event({ type: 'done', sessionId: 's1', seq: 2, text: 'PAUSED_AFTER_READ', finishReason: 'abort' })
  }
  await buttons(render(), '暂停任务')[0].props.onClick()
  buttons(render(), '任务')[0].props.onClick()
  const detail = TaskConsoleView({ ...component(render(), 'TaskConsole').props, runs: [run], docs: [], selected: run.id, events: [], loading: false, error: '', onSelect() {}, onRefresh() {}, onCancel: async () => {}, onOpenPath() {} })
  buttons(detail, '继续任务')[0].props.onClick()
  event({ type: 'run', sessionId: 's1', run: { ...run, status: 'running' } })
  confirm(request)
  close(oldRequest)
  assert.equal(component(render(), 'ConfirmChangePreview')?.key, request.id, 'the new task owns the approval before the resume response')
  finishResume({ ok: true, sessionId: 's1', taskRunId: run.id, running: true, status: 'running', snapshot: snapshot([msg('restored', 'user', run.prompt)]) })
  await tick()
  assert.equal(component(render(), 'ConfirmChangePreview')?.key, request.id, 'adopting the resume snapshot must not erase the still-pending approval')
  assert.equal(component(render(), 'SessionTree').props.activeId, 's1')
  assert.equal(buttons(render(), '暂停任务').length, 1)
  buttons(render(), '任务')[0].props.onClick()
  const pending = component(render(), 'TaskConsole').props
  assert.equal(pending.pendingApprovalTaskRunId, run.id)
  assert.equal(pending.pendingApproval, '待审批：academic_save_document')
  buttons(render(), '允许')[0].props.onClick()
  assert.deepEqual(replies, [[oldRequest.id, false], [request.id, true]])
})

for (const scenario of ['timeout-close', 'abort-close', 'user-reply', 'foreign-session', 'foreign-task', 'failed-response', 'rejected-response']) {
  test(`C13 resume approval ownership and cleanup: ${scenario}`, async (t) => {
    let finishResume, rejectResume
    const replies = []
    const run = { id: 'resume-run', sessionId: 's2', status: 'paused', steps: [] }
    const request = { id: 'resume-approval', sessionId: run.sessionId, taskRunId: run.id, name: 'academic_save_document', args: {} }
    const { render, event, confirm, close } = eventApp(t, { 0: 'tasks' }, {
      replyConfirm: async (...args) => { replies.push(args); return true },
      resumeTask: () => new Promise((resolve, reject) => { finishResume = resolve; rejectResume = reject })
    })
    component(render(), 'TaskConsole').props.onResumeRun(run)
    event({ type: 'run', sessionId: run.sessionId, run: { ...run, status: 'running' } })
    const foreign = scenario.startsWith('foreign-')
    confirm({ ...request, ...(scenario === 'foreign-session' ? { sessionId: 's1' } : scenario === 'foreign-task' ? { taskRunId: 'old-run' } : {}) })
    if (foreign) assert.equal(component(render(), 'ConfirmChangePreview'), undefined, 'an unrelated request must not appear during resume')
    else assert.equal(component(render(), 'ConfirmChangePreview')?.key, request.id)
    if (scenario.endsWith('-close')) {
      close({ id: request.id, sessionId: run.sessionId, runId: run.id })
      assert.equal(component(render(), 'ConfirmChangePreview'), undefined)
      if (scenario === 'abort-close') {
        event({ type: 'run', sessionId: run.sessionId, run })
        event({ type: 'done', sessionId: run.sessionId, seq: 1, finishReason: 'abort' })
      }
    }
    if (scenario === 'user-reply') {
      buttons(render(), '拒绝')[0].props.onClick()
      assert.deepEqual(replies, [[request.id, false]])
      assert.equal(component(render(), 'ConfirmChangePreview'), undefined)
    }
    if (scenario === 'rejected-response') rejectResume(new Error('isolated resume failure'))
    else finishResume(scenario === 'failed-response' ? { ok: false, error: 'isolated resume failure' } : {
      ok: true, sessionId: run.sessionId, taskRunId: run.id, running: true, status: 'running', snapshot: snapshot([])
    })
    await tick()
    assert.equal(component(render(), 'ConfirmChangePreview'), undefined, 'closed, foreign or failed-resume approvals must not survive the snapshot')
    if (scenario.endsWith('response')) {
      assert.match(text(render()), /isolated resume failure/)
      assert.equal(component(render(), 'TaskConsole').props.activeSessionId, 's1')
      confirm(request)
      assert.equal(component(render(), 'ConfirmChangePreview'), undefined, 'a late approval from the failed target session must be ignored')
    }
    if (scenario === 'abort-close') assert.equal(buttons(render(), '暂停任务').length, 0)
  })
}

test('E-02 恢复期间done/run终态先到不丢结果，返回后不复活busy且保持原TaskRun', async (t) => {
  for (const scenario of ['done-before-response', 'run-before-response', 'terminal-response', 'running-response']) {
    await t.test(scenario, async (t) => {
      const oldMedia = window.matchMedia
      const oldRoot = document.documentElement
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
      document.documentElement = { dataset: {}, style: {} }
      t.after(() => { window.matchMedia = oldMedia; document.documentElement = oldRoot })
      let listener
      const calls = []
      const original = { id: 'original-run', sessionId: 'original-session', title: '原任务', prompt: '继续核验', status: 'paused', steps: [] }
      window.api = {
        getConfig: () => new Promise(() => {}), setTheme: async () => true,
        listTasks: async () => [], queueStatus: async () => ({ queued: 0, preview: '', items: [] }),
        onWorkbenchChanged: () => () => {}, onConfirmRequest: () => () => {}, onConfirmClose: () => () => {}, onRecovered: () => () => {}, onDataDamaged: () => () => {},
        onAgentEvent: (fn) => { listener = fn; return () => {} },
        resumeTask: async (id) => {
          calls.push(id)
          listener({ type: 'done', sessionId: 'unrelated', text: 'UNRELATED_RESULT' })
          if (scenario === 'done-before-response') listener({ type: 'done', sessionId: original.sessionId, seq: 1, text: 'EARLY_DONE_PRESERVED', usage: { input: 1, output: 2 } })
          if (scenario === 'run-before-response') listener({ type: 'run', sessionId: original.sessionId, run: { ...original, status: 'done' } })
          return { ok: true, sessionId: original.sessionId, snapshot: snapshot([msg('restored', 'user', 'RESTORED_HISTORY')]), taskRunId: original.id, running: scenario !== 'terminal-response', status: scenario === 'terminal-response' ? 'done' : 'running' }
        }
      }
      const render = host(App, { 0: 'tasks', 34: 'old-session' }, true)
      t.after(render.dispose)
      const resume = component(render(), 'TaskConsole').props.onResumeRun
      await resume(original)
      await tick()
      const tree = render()
      assert.deepEqual(calls, ['original-run'])
      assert.equal(component(tree, 'SessionTree').props.activeId, original.sessionId)
      assert.match(text(tree), /RESTORED_HISTORY/)
      assert.doesNotMatch(text(tree), /UNRELATED_RESULT/)
      assert.equal(buttons(tree, '暂停任务').length, scenario === 'running-response' ? 1 : 0)
      if (scenario === 'done-before-response') assert.equal(component(tree, 'StreamText').props.text, 'EARLY_DONE_PRESERVED')
      if (scenario === 'done-before-response' || scenario === 'run-before-response') assert.equal(component(tree, 'RunTrace').props.run.id, original.id)
      if (scenario === 'run-before-response') assert.equal(component(tree, 'RunTrace').props.run.status, 'done')
      if (scenario === 'running-response') {
        assert.equal(component(tree, 'RunTrace'), undefined, '流式恢复期间沿用既有隐藏轨迹规则')
        listener({ type: 'done', sessionId: original.sessionId, seq: 1, text: 'LATE_DONE_PRESERVED' })
        const completed = render()
        assert.equal(buttons(completed, '暂停任务').length, 0)
        assert.equal(component(completed, 'StreamText').props.text, 'LATE_DONE_PRESERVED')
        assert.equal(component(completed, 'RunTrace').props.run.id, original.id, '结束后仍关联原任务而不是新建任务')
      }
    })
  }
})

test('settled SDK projection adopts stable entry identities, preserves matched annotations and refuses foreign or late projections over a new draft', async (t) => {
  const oldMedia = window.matchMedia, oldRoot = document.documentElement
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  document.documentElement = { dataset: {}, style: {} }
  t.after(() => { window.matchMedia = oldMedia; document.documentElement = oldRoot })
  let listener
  window.api = {
    getConfig: () => new Promise(() => {}), setTheme: async () => true,
    listTasks: async () => [], queueStatus: async () => ({ queued: 0, preview: '', items: [] }),
    onWorkbenchChanged: () => () => {}, onConfirmRequest: () => () => {}, onConfirmClose: () => () => {}, onRecovered: () => () => {}, onDataDamaged: () => () => {},
    onAgentEvent: (fn) => { listener = fn; return () => {} }, send: async () => ({ ok: true })
  }
  const stable = [{ ...msg('pi-u1', 'user', '第一问'), entryId: 'u1', request: { text: 'EXPANDED', images: ['X:/figure.png'] } }, { ...msg('pi-a1', 'assistant', '第一答'), entryId: 'a1' }]
  const render = host(App, { 0: 'chat', 3: [{ ...stable[0], request: { text: 'STALE-REQUEST', images: [] } }, stable[1]], 34: 's1', 49: '已有标题' }, true)
  t.after(render.dispose)
  render(); await tick()
  listener({ type: 'ui_projection', sessionId: 's1', seq: 1, turnRevision: 1, ui: stable })
  let tree = render()
  assert.ok(nodes(tree, (node) => node.props.id === 'msg-pi-a1').length > 0)
  assert.ok(nodes(tree, (node) => node.type === 'img').length > 0, 'stable request image paths become retained user message attachments')
  listener({ type: 'ui_projection', sessionId: 'foreign', seq: 2, turnRevision: 2, ui: [] })
  tree = render()
  assert.equal(component(tree, 'StreamText').props.text, '第一答')
  assert.equal(nodes(tree, (node) => node.props.id === 'msg-pi-a1').length, 1, 'foreign projections must retain the stable assistant entry')
  const calls = []
  window.api.rewindToUsers = async () => ({ ok: true, snapshot: snapshot([]) })
  window.api.send = async (...args) => { calls.push(args); return { ok: true } }
  // Exercise the retained request through the real retry control, including attachments.
  buttons(tree, '重试')[0].props.onClick()
  await tick()
  assert.deepEqual(calls, [['EXPANDED', ['X:/figure.png'], { text: 'EXPANDED', images: ['X:/figure.png'], context: undefined }]])
  listener({ type: 'done', sessionId: 's1', seq: 2, text: '第一答' })
  listener({ type: 'ui_projection', sessionId: 's1', seq: 2, turnRevision: 2, ui: stable })
  tree = render()
  assert.equal(component(tree, 'StreamText').props.text, '第一答')
  listener({ type: 'ui_projection', sessionId: 's1', seq: 1, turnRevision: 1, ui: [] })
  tree = render()
  assert.equal(nodes(tree, (node) => node.props.id === 'msg-pi-a1').length, 1, 'an older projection must not erase a later completed turn even without delta events')
  listener({ type: 'ui_projection', sessionId: 's1', seq: 2, turnRevision: 1, ui: [] })
  tree = render()
  assert.equal(nodes(tree, (node) => node.props.id === 'msg-pi-a1').length, 1, 'the turn revision must reject an older projection independently of the SDK sequence')
  nodes(render(), (node) => node.type === 'textarea')[0].props.onChange({ target: { value: 'NEW-DRAFT-QUESTION' } })
  await nodes(render(), (node) => node.type === 'button' && node.props['aria-label'] === '发送')[0].props.onClick()
  listener({ type: 'ui_projection', sessionId: 's1', seq: 1, turnRevision: 1, ui: stable })
  tree = render()
  assert.match(text(tree), /NEW-DRAFT-QUESTION/)
  assert.ok(buttons(tree, '暂停任务')[0], 'a previous settled projection cannot erase the next turn draft')
})

test('E-02 任务详情展示目标、有效模型、审批、失败原因并提供独立继续/暂停', () => {
  const paused = { id: 'run', sessionId: 's', title: '任务', prompt: '核验资料', status: 'paused', steps: [], error: '工具失败' }
  const calls = []
  const base = { runs: [paused], docs: [], items: [], selected: 'run', events: [], loading: false, error: '', activeSessionId: 's', activeModelLabel: 'provider/model', pendingApproval: '待审批：write_file', pendingApprovalTaskRunId: paused.id, onOpenRun() {}, onSelect() {}, onRefresh() {}, onCancel: async () => {}, onOpenPath() {}, onResumeRun: (r) => calls.push(r.id) }
  const tree = TaskConsoleView(base)
  assert.match(textOf(renderToStaticMarkup(tree)), /当前目标.*核验资料.*有效模型：provider\/model.*待审批：write_file/s)
  assert.match(text(tree), /失败原因：工具失败/)
  buttons(tree, '继续任务')[0].props.onClick()
  assert.deepEqual(calls, ['run'])
  assert.equal(buttons(tree, '暂停任务').length, 0)
  const running = TaskConsoleView({ ...base, runs: [{ ...paused, status: 'running' }], onPauseRun: () => calls.push('pause') })
  buttons(running, '暂停任务')[0].props.onClick()
  assert.deepEqual(calls, ['run', 'pause'])
})

test('SDK user-node recovery distinguishes an empty editorText from no recovery and retains rejected text', async (t) => {
  const tree = { sessionId: 's1', leafId: 'B', nodes: [] }
  let recovery = '', accept = false
  const restored = []
  window.api = { sessionEntryTree: async () => ({ available: true, tree }) }
  const render = host(() => SessionNodeTree({ activeId: 's1', busy: false, revision: 1,
    onNavigate: async () => ({ ok: true, navigation: { cancelled: false, snapshot: tree, ...(recovery !== undefined ? { editorText: recovery } : {}) } }),
    onRestoreEditorText: (value) => { restored.push(value); return accept }
  }), {}, true)
  t.after(render.dispose)
  render(); await tick()
  component(render(), 'SessionNodeTreeView').props.onNavigate('user'); await tick()
  let view = component(render(), 'SessionNodeTreeView')
  assert.equal(view.props.editorText, '')
  assert.equal(buttons(SessionNodeTreeView(view.props), '将恢复的问题放入编辑器').length, 1)
  assert.equal(view.props.onRestoreEditorText(''), false)
  assert.equal(component(render(), 'SessionNodeTreeView').props.editorText, '')
  accept = true
  assert.equal(component(render(), 'SessionNodeTreeView').props.onRestoreEditorText(''), true)
  assert.equal(component(render(), 'SessionNodeTreeView').props.editorText, null)
  assert.deepEqual(restored, ['', ''])
  recovery = 'another question'
  component(render(), 'SessionNodeTreeView').props.onNavigate('user'); await tick()
  assert.equal(component(render(), 'SessionNodeTreeView').props.editorText, recovery)
  recovery = undefined
  component(render(), 'SessionNodeTreeView').props.onNavigate('assistant'); await tick()
  view = component(render(), 'SessionNodeTreeView')
  assert.equal(view.props.editorText, null)
  assert.equal(buttons(SessionNodeTreeView(view.props), '将恢复的问题放入编辑器').length, 0)
})

test('App rejects restoration through an older callback after typing and accepts restoration after clearing the editor', () => {
  const render = host(App, { 0: 'chat', 34: 's1' })
  const first = render()
  const restore = component(first, 'SessionNodeTree').props.onRestoreEditorText
  nodes(first, (node) => node.type === 'textarea')[0].props.onChange({ target: { value: 'fresh draft' } })
  assert.equal(restore('recovered question'), false)
  assert.equal(nodes(render(), (node) => node.type === 'textarea')[0].props.value, 'fresh draft')
  nodes(render(), (node) => node.type === 'textarea')[0].props.onChange({ target: { value: '' } })
  assert.equal(restore('recovered question'), true)
  assert.equal(nodes(render(), (node) => node.type === 'textarea')[0].props.value, 'recovered question')
})

test('settled projections cannot overwrite a failed next submission, an unsent draft, or a navigated snapshot', async (t) => {
  const stable = [{ ...msg('pi-u1', 'user', 'first question'), entryId: 'u1' }, { ...msg('pi-a1', 'assistant', 'first answer'), entryId: 'a1' }]
  const { render, event } = eventApp(t, { 3: stable })
  event({ type: 'ui_projection', sessionId: 's1', seq: 10, turnRevision: 1, ui: stable })
  nodes(render(), (node) => node.type === 'textarea')[0].props.onChange({ target: { value: 'UNSENT-DRAFT' } })
  event({ type: 'ui_projection', sessionId: 's1', seq: 10, turnRevision: 1, ui: [] })
  assert.equal(nodes(render(), (node) => node.type === 'textarea')[0].props.value, 'UNSENT-DRAFT')
  assert.match(text(render()), /first question/)
  window.api.send = async () => ({ ok: false, error: 'isolated send failure' })
  await nodes(render(), (node) => node.type === 'button' && node.props['aria-label'] === '发送')[0].props.onClick()
  event({ type: 'done', sessionId: 's1', seq: 10, text: 'STALE DONE' })
  event({ type: 'ui_projection', sessionId: 's1', seq: 10, turnRevision: 1, ui: stable })
  event({ type: 'ui_projection', sessionId: 's1', seq: 11, turnRevision: 2, ui: [] })
  assert.match(text(render()), /UNSENT-DRAFT/)
  assert.match(text(render()), /isolated send failure/)
  assert.equal(buttons(render(), '暂停任务').length, 0)
  const navigated = [{ ...msg('pi-nav', 'user', 'NAVIGATED-SNAPSHOT'), entryId: 'nav' }]
  window.api.navigateSessionTree = async () => ({ ok: true, snapshot: snapshot(navigated), navigation: { cancelled: false } })
  await component(render(), 'SessionNodeTree').props.onNavigate({ sessionId: 's1', entryId: 'nav', expectedLeafId: 'a1', summarize: false })
  event({ type: 'ui_projection', sessionId: 's1', seq: 12, turnRevision: 3, ui: stable })
  assert.match(text(render()), /NAVIGATED-SNAPSHOT/)
  assert.doesNotMatch(text(render()), /first answer/)
})

test('a new turn accepts only its own settled sequence and retains the next editor draft', async (t) => {
  const { render, event, flushAnimationFrames } = eventApp(t, { 7: 'new question' })
  await nodes(render(), (node) => node.type === 'button' && node.props['aria-label'] === '发送')[0].props.onClick()
  const stable = [{ ...msg('pi-new-u', 'user', 'new question'), entryId: 'new-u' }, { ...msg('pi-new-a', 'assistant', 'new answer'), entryId: 'new-a' }]
  event({ type: 'delta', sessionId: 's1', seq: 20, text: 'partial' })
  flushAnimationFrames()
  assert.equal(component(render(), 'StreamText').props.text, 'partial', 'the frame fixture must deliver streaming deltas rather than discard them')
  event({ type: 'done', sessionId: 's1', seq: 20, text: 'new answer' })
  nodes(render(), (node) => node.type === 'textarea')[0].props.onChange({ target: { value: 'NEXT-EDITOR-DRAFT' } })
  event({ type: 'ui_projection', sessionId: 's1', seq: 19, turnRevision: 1, ui: [] })
  event({ type: 'ui_projection', sessionId: 's1', seq: 21, turnRevision: 3, ui: [] })
  assert.match(text(render()), /new question/)
  event({ type: 'ui_projection', sessionId: 's1', seq: 20, turnRevision: 2, ui: stable })
  assert.equal(nodes(render(), (node) => node.props.id === 'msg-pi-new-a').length, 1)
  assert.equal(nodes(render(), (node) => node.type === 'textarea')[0].props.value, 'NEXT-EDITOR-DRAFT')
  event({ type: 'ui_projection', sessionId: 's1', seq: 20, turnRevision: 2, ui: [] })
  assert.equal(nodes(render(), (node) => node.props.id === 'msg-pi-new-a').length, 1)
})

for (const scenario of ['pause', 'cancel', 'external-aborted', 'provider-error']) {
  test(`host stop provenance ${scenario} survives done then SDK projection in the renderer`, async (t) => {
    const { uiFromTranscript } = await import('../src/shared/transcriptUi.ts')
    const { render, event } = eventApp(t, { 7: 'read fixture' })
    await nodes(render(), (node) => node.type === 'button' && node.props['aria-label'] === '发送')[0].props.onClick()
    const call = { type: 'toolCall', id: 'read-terminal', name: 'read_file', arguments: { path: 'fixture.txt' } }
    event({ type: 'tool_start', sessionId: 's1', seq: 1, id: call.id, name: call.name, args: call.arguments })
    event({ type: 'tool_end', sessionId: 's1', seq: 1, id: call.id, preview: 'READ_RECEIPT', isError: false })
    const userAborted = scenario === 'pause' || scenario === 'cancel'
    const error = userAborted ? undefined : 'Request was aborted'
    const status = scenario === 'cancel' ? 'cancelled' : error ? 'failed' : 'paused'
    event({ type: 'run', sessionId: 's1', seq: 1, run: { id: 'terminal-run', sessionId: 's1', status, steps: [] } })
    event({ type: 'done', sessionId: 's1', seq: 1, finishReason: userAborted ? 'abort' : 'error', error, text: 'PARTIAL_ANSWER' })
    assert.equal(nodes(render(), (node) => node.props.className === 'msg-error').length, error ? 1 : 0)
    const messages = [
      { role: 'user', entryId: 'terminal-user', content: 'read fixture' },
      { role: 'assistant', entryId: 'terminal-tool', content: [call], stopReason: 'toolUse' },
      { role: 'toolResult', toolCallId: call.id, content: 'READ_RECEIPT', isError: false },
      { role: 'assistant', entryId: 'terminal-answer', content: 'PARTIAL_ANSWER',
        stopReason: scenario === 'provider-error' ? 'error' : 'aborted', errorMessage: 'Request was aborted', userAborted }
    ]
    event({ type: 'ui_projection', sessionId: 's1', seq: 1, turnRevision: 1, ui: uiFromTranscript(messages) })
    const tree = render(), errors = nodes(tree, (node) => node.props.className === 'msg-error')
    assert.equal(errors.length, error ? 1 : 0, 'settled projection must agree with the host terminal cause')
    assert.equal(buttons(tree, '换模型 / 端点').length, error ? 1 : 0)
    if (error) {
      assert.match(text(errors[0]), /Request was aborted/, 'real error body must remain visible')
      assert.equal(buttons(errors[0], '重试').length, 1)
    }
    const answer = nodes(tree, (node) => node.props.id === 'msg-pi-terminal-answer')[0]
    assert.ok(answer, 'renderer must actually adopt the authoritative SDK projection')
    assert.equal(component(answer, 'StreamText').props.text, 'PARTIAL_ANSWER')
    const tool = component(tree, 'ToolList').props.tools[0]
    assert.equal(tool.status, 'done')
    assert.equal(tool.preview, 'READ_RECEIPT')
    assert.equal(messages.at(-1).errorMessage, 'Request was aborted')
  })
}

test('projection metadata belongs to stable entry and tool owners, never matching text or row position', async (t) => {
  const toolInRow = (tree, messageId) => {
    const rows = nodes(tree, (node) => node.props.id === `msg-${messageId}`)
    assert.equal(rows.length, 1, `projection must render the exact stable message owner ${messageId}`)
    const list = component(rows[0], 'ToolList')
    assert.ok(list, `the stable assistant row ${messageId} must expose its projected tools`)
    assert.equal(list.props.tools.length, 1)
    return list.props.tools[0]
  }
  const oldTool = { id: 'shared-call', sdkEntryId: 'a1', name: 'write_file', args: {}, status: 'done', undoed: true }
  const old = [{ ...msg('pi-u1', 'user', 'same question'), entryId: 'u1', images: [{ path: 'X:/old.png' }], request: { text: 'old request', images: ['X:/old.png'] } },
    { ...msg('pi-a1', 'assistant', 'same answer'), entryId: 'a1', tools: [oldTool] }]
  let forked
  const { render, event } = eventApp(t, { 3: old }, { forkSession: async ({ ui }) => { forked = ui; throw new Error('isolated fork boundary probe') } })
  const canonicalRequest = { text: 'canonical expanded question', images: ['X:/canonical.png'], context: '' }
  const canonical = [{ ...old[0], request: canonicalRequest, images: [] },
    { ...old[1], tools: [{ ...oldTool, undoed: undefined }] }]
  delete canonical[1].tools[0].undoed
  event({ type: 'ui_projection', sessionId: 's1', seq: 1, turnRevision: 1, ui: canonical })
  const markup = render()
  assert.equal(toolInRow(markup, 'pi-a1').undoed, true)
  await buttons(markup, '分支')[0].props.onClick()
  assert.deepEqual(forked[0].request, canonicalRequest)
  assert.deepEqual(forked[0].images, [{ path: 'X:/canonical.png' }])
  const foreign = [{ ...msg('pi-u2', 'user', 'same question'), entryId: 'u2' },
    { ...msg('pi-a2', 'assistant', 'same answer'), entryId: 'a2', tools: [{ ...oldTool, sdkEntryId: 'a2', undoed: undefined }] }]
  delete foreign[1].tools[0].undoed
  event({ type: 'ui_projection', sessionId: 's1', seq: 2, turnRevision: 2, ui: foreign })
  assert.equal(toolInRow(render(), 'pi-a2').undoed, undefined)
  await buttons(render(), '分支')[0].props.onClick()
  assert.equal(forked[0].images, undefined)
  assert.equal(forked[0].request, undefined)
  event({ type: 'ui_projection', sessionId: 's1', seq: 3, turnRevision: 3, ui: [foreign[0], { ...foreign[1], entryId: foreign[0].entryId }] })
  event({ type: 'ui_projection', sessionId: 's1', seq: 4, turnRevision: 4, ui: [foreign[0], { ...foreign[1], tools: [oldTool] }] })
  assert.equal(nodes(render(), (node) => node.props.id === 'msg-pi-a2').length, 1)
  assert.equal(toolInRow(render(), 'pi-a2').sdkEntryId, 'a2')
})

test('an explicitly invalidated stable request clears its stale replay metadata and attachment paths', async (t) => {
  const old = [{ ...msg('pi-u1', 'user', 'context edited question'), entryId: 'u1', request: { text: 'stale expanded question', images: ['X:/stale.png'] }, images: [{ path: 'X:/stale.png' }] },
    { ...msg('pi-a1', 'assistant', 'answer'), entryId: 'a1' }]
  const calls = []
  const { render, event } = eventApp(t, { 3: old }, { rewindToUsers: async () => ({ ok: true, snapshot: snapshot([]) }), send: async (...args) => { calls.push(args); return { ok: true } } })
  event({ type: 'ui_projection', sessionId: 's1', seq: 1, turnRevision: 1, ui: [{ ...old[0], request: undefined, images: undefined }, old[1]] })
  assert.equal(nodes(render(), (node) => node.props.className === 'msg-img').length, 0)
  buttons(render(), '重试')[0].props.onClick(); await tick()
  assert.deepEqual(calls, [['context edited question', [], { text: 'context edited question', images: [], context: undefined }]])
})

const sidebarRun = (extra = {}) => ({
  id: 'sidebar-run', sessionId: 's1', title: '侧栏状态回归', prompt: 'ISOLATED_SIDEBAR_TASK',
  status: 'paused', createdAt: 100, updatedAt: 200, eventCount: 2, stepSeq: 0, steps: [], ...extra
})

test('C15 App Sidebar adopts idle cancellation without an active assistant or another listTasks read', async (t) => {
  const paused = sidebarRun()
  const cancelled = { ...paused, status: 'cancelled', eventCount: 3, updatedAt: 300, endedAt: 300 }
  let reads = 0
  // No send/resume is invoked: App's activeRef remains null throughout this regression.
  const { render, event } = eventApp(t, {}, { listTasks: async () => { reads++; return [paused] } })
  await tick()
  assert.equal(component(render(), 'Sidebar').props.runs[0].status, 'paused')
  assert.equal(component(render(), 'SessionTree').props.busy, false)
  event({ type: 'run', sessionId: paused.sessionId, run: cancelled })
  let page = render()
  assert.equal(component(page, 'Sidebar').props.runs.find((run) => run.id === paused.id)?.status, 'cancelled',
    'an idle cancellation must replace the paused badge immediately, without a new assistant row')
  assert.deepEqual(component(page, 'Sidebar').props.runs, [cancelled])
  assert.equal(reads, 1, 'the event must update the already loaded list without an incidental refresh')
  buttons(page, '任务')[0].props.onClick()
  page = render()
  assert.deepEqual(component(page, 'TaskConsole').props.runs, [cancelled], 'both App task surfaces must receive the same cancellation')
})

test('C15 App Sidebar accepts a foreign-session run without changing current messages, approval or busy', async (t) => {
  const current = sidebarRun({ id: 'current-run', status: 'running' })
  const foreign = sidebarRun({ id: 'foreign-run', sessionId: 's2' })
  const cancelled = { ...foreign, status: 'cancelled', eventCount: 3, updatedAt: 300, endedAt: 300 }
  const request = { id: 'current-approval', sessionId: current.sessionId, taskRunId: current.id, name: 'write_file', args: { path: 'X:/isolated-fixture.txt' } }
  const { render, event, confirm } = eventApp(t, { 7: 'CURRENT_SESSION_QUESTION' }, { listTasks: async () => [current, foreign] })
  await tick()
  await nodes(render(), (node) => node.type === 'button' && node.props['aria-label'] === '发送')[0].props.onClick()
  render(); await tick()
  event({ type: 'run', sessionId: current.sessionId, run: current })
  confirm(request)
  const before = render()
  const messages = structuredClone(component(before, 'SessionNodeTree').props.revision)
  assert.equal(component(before, 'SessionTree').props.busy, true)
  assert.equal(component(before, 'ConfirmChangePreview')?.key, request.id)
  event({ type: 'run', sessionId: foreign.sessionId, run: cancelled })
  const page = render()
  assert.deepEqual(component(page, 'SessionNodeTree').props.revision, messages, 'a foreign terminal event must not replace the current message run')
  assert.equal(component(page, 'ConfirmChangePreview')?.key, request.id, 'a foreign run must not clear the current approval')
  assert.equal(component(page, 'SessionTree').props.activeId, current.sessionId)
  assert.equal(component(page, 'SessionTree').props.busy, true, 'a foreign cancellation must not release the current busy state')
  assert.equal(buttons(page, '暂停任务').length, 1)
  const runs = component(page, 'Sidebar').props.runs
  assert.equal(runs.find((run) => run.id === foreign.id)?.status, 'cancelled', 'the global Sidebar must still accept an update owned by another session')
  assert.deepEqual(runs.find((run) => run.id === current.id), current)
  assert.equal(runs.length, 2)
})

test('C15 App Sidebar rejects conflicting event, run and existing session identities', async (t) => {
  const current = sidebarRun({ id: 'owned-run', status: 'running' })
  const request = { id: 'owned-approval', sessionId: current.sessionId, taskRunId: current.id, name: 'write_file', args: {} }
  const { render, event, confirm } = eventApp(t, { 7: 'OWNED_SESSION_QUESTION' }, { listTasks: async () => [current] })
  await tick()
  await nodes(render(), (node) => node.type === 'button' && node.props['aria-label'] === '发送')[0].props.onClick()
  render(); await tick()
  event({ type: 'run', sessionId: current.sessionId, run: current })
  confirm(request)
  const messages = structuredClone(component(render(), 'SessionNodeTree').props.revision)
  const terminal = { ...current, status: 'cancelled', eventCount: 3, updatedAt: 300, endedAt: 300 }
  for (const [reason, invalid] of [
    ['current envelope with a foreign payload', { sessionId: 's1', run: { ...terminal, id: 'forged-run', sessionId: 's2' } }],
    ['foreign envelope with a current payload', { sessionId: 's2', run: terminal }],
    ['an existing run id reassigned to another session', { sessionId: 's2', run: { ...terminal, sessionId: 's2' } }]
  ]) {
    event({ type: 'run', ...invalid })
    const page = render()
    assert.deepEqual(component(page, 'Sidebar').props.runs, [current], `${reason} must not enter the global task list`)
    assert.deepEqual(component(page, 'SessionNodeTree').props.revision, messages, `${reason} must not alter current messages`)
    assert.equal(component(page, 'ConfirmChangePreview')?.key, request.id, `${reason} must not take approval ownership`)
    assert.equal(component(page, 'SessionTree').props.busy, true, `${reason} must not end the current run`)
  }
})

test('C15 App Sidebar keeps cancellation across older events and a pending listTasks snapshot', async (t) => {
  const paused = sidebarRun({ sessionId: 's2' })
  const cancelled = { ...paused, status: 'cancelled', eventCount: 4, updatedAt: 400, endedAt: 400 }
  const discovered = sidebarRun({ id: 'disk-only-run', sessionId: 's3', title: '磁盘读取新发现的任务' })
  let reads = 0, finishList
  const { render, event } = eventApp(t, { 7: 'KEEP_CURRENT_SESSION_RUNNING' }, {
    listTasks: () => {
      reads++
      if (reads === 1) return Promise.resolve([paused])
      return new Promise((resolve) => { finishList = resolve })
    }
  })
  t.after(() => finishList?.([paused, discovered]))
  await tick()
  assert.deepEqual(component(render(), 'Sidebar').props.runs, [paused])
  await nodes(render(), (node) => node.type === 'button' && node.props['aria-label'] === '发送')[0].props.onClick()
  render()
  assert.equal(reads, 2, 'the busy transition starts a list read before cancellation arrives')
  assert.equal(typeof finishList, 'function')
  event({ type: 'run', sessionId: paused.sessionId, run: cancelled })
  assert.deepEqual(component(render(), 'Sidebar').props.runs, [cancelled], 'the live cancellation must be visible while the disk read is pending')
  for (const [reason, stale] of [
    ['lower eventCount despite a later timestamp', { ...paused, eventCount: 3, updatedAt: 500 }],
    ['older updatedAt at the same eventCount', { ...paused, status: 'running', eventCount: 4, updatedAt: 399 }]
  ]) {
    event({ type: 'run', sessionId: paused.sessionId, run: stale })
    assert.deepEqual(component(render(), 'Sidebar').props.runs, [cancelled], `${reason} must not roll cancellation back`)
  }
  assert.equal(reads, 2, 'foreign run events must not invalidate the pending request by changing the current busy state')
  finishList([paused, discovered]); await tick()
  const page = render(), runs = component(page, 'Sidebar').props.runs
  assert.deepEqual(runs.find((run) => run.id === discovered.id), discovered, 'the old request must actually complete and contribute its unrelated task')
  assert.deepEqual(runs.find((run) => run.id === cancelled.id), cancelled, 'the older disk snapshot must merge without restoring the paused badge')
  assert.equal(runs.length, 2, 'merging disk and event snapshots must not duplicate a run')
  assert.equal(component(page, 'SessionTree').props.busy, true)
})

test('C15 App Sidebar accepts a newer paused-to-running resume for the same task', async (t) => {
  const paused = sidebarRun()
  const running = { ...paused, status: 'running', eventCount: 3, updatedAt: 300 }
  const { render, event } = eventApp(t, { 0: 'tasks' }, { listTasks: async () => [paused] })
  await tick()
  assert.deepEqual(component(render(), 'Sidebar').props.runs, [paused])
  event({ type: 'run', sessionId: running.sessionId, run: running })
  const page = render()
  assert.equal(component(page, 'Sidebar').props.runs.find((run) => run.id === paused.id)?.status, 'running',
    'paused is resumable: a newer running snapshot must not be rejected as a terminal-state regression')
  assert.deepEqual(component(page, 'Sidebar').props.runs, [running])
  assert.deepEqual(component(page, 'TaskConsole').props.runs, [running])
})
