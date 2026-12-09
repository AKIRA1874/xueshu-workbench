import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import { createHash } from 'node:crypto'
import fsSync from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { installFakeModel, seenText, until, FAKE_MODEL } from './helpers/fakeModel.mjs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-task-main-ipc-'))
process.env.XUESHU_DATA_ROOT = path.join(tmp, 'data')
process.env.XUESHU_DATA_DIR = path.join(tmp, 'data')
const fake = await installFakeModel()
const { DEFAULT_CONFIG, chatRef, llmFor } = await import('../src/main/config.ts')
const { createTaskResources } = await import('../src/main/taskResources.ts')
const { createPiTaskResourceLoader } = await import('../src/main/piTaskResources.ts')
const { createPiSessionStore } = await import('../src/main/piSessionStore.ts')
const { SessionLifecycle } = await import('../src/main/sessionLifecycle.ts')
const { createAcademicTaskTools } = await import('../src/main/academicTaskTools.ts')
const { createAcademicStateStore } = await import('../src/main/academicWorkflow.ts')
const { assertManagedWritable } = await import('../src/main/paths.ts')
const { withPresetMcpServers } = await import('../src/pi/mcpPresets.ts')
const { createMcpResourceTools } = await import('../src/pi/mcpResourceTools.ts')
const { ChatSession } = await import('../src/engine/session.ts')
const store = await import('../src/main/store.ts')
const tasks = await import('../src/main/taskRuns.ts')
const { uiConsistentWith, uiFromTranscript } = await import('../src/shared/transcriptUi.ts')
const source = await fs.readFile(new URL('../src/main/index.ts', import.meta.url), 'utf8')
const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true)
const names = ['registerIpc', 'activateSession', 'sessionOwner', 'persistActive', 'persistTranscript', 'writeActive', 'confirmTool', 'cancelConfirms',
  'buildSession', 'rebuildSession', 'ensureSession', 'taskResourcesFor', 'readProjectRules', 'insideRoot']
const rules = ast.statements.find((node) => ts.isVariableStatement(node) && node.declarationList.declarations.some((item) => item.name.getText(ast) === 'RULE_FILES'))
const code = ts.transpileModule([rules.getText(ast), ...ast.statements.filter((node) => ts.isFunctionDeclaration(node) && names.includes(node.name?.text)).map((node) => node.getText(ast))].join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
}).outputText
const plain = (value) => JSON.parse(JSON.stringify(value))
const nonSystem = (messages) => messages.filter((message) => message.role !== 'system')
const workspace = path.join(tmp, 'workspace')
await fs.mkdir(workspace)
const cfg = { ...DEFAULT_CONFIG, permission: 'full', workspace: { defaultRoot: workspace, roots: [workspace] }, runtime: { ...DEFAULT_CONFIG.runtime, telemetry: false, tokenBudget: 100000 } }
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
const answer = (text, timestamp) => ({ role: 'assistant', content: [{ type: 'text', text }], timestamp, api: FAKE_MODEL.api, provider: FAKE_MODEL.provider, model: FAKE_MODEL.id, usage: zero, stopReason: 'stop' })
const history = [
  { role: 'user', content: 'FIRST-QUESTION', timestamp: 1 }, answer('FIRST-ANSWER', 2),
  { role: 'user', content: 'SECOND-QUESTION', timestamp: 3 },
  { ...answer('', 4), content: [{ type: 'toolCall', id: 'second-tool', name: 'list_dir', arguments: { path: tmp } }] },
  { role: 'toolResult', toolCallId: 'second-tool', toolName: 'list_dir', content: [{ type: 'text', text: 'SECOND-TOOL-RESULT' }], timestamp: 5 },
  answer('SECOND-ANSWER', 6), { role: 'user', content: 'THIRD-QUESTION', timestamp: 7 }, answer('THIRD-ANSWER', 8)
]
const rows = ['FIRST', 'SECOND', 'THIRD'].flatMap((name, index) => [
  { id: `u${index + 1}`, role: 'user', content: `${name}-QUESTION`, tools: [] },
  { id: `a${index + 1}`, role: 'assistant', content: `${name}-ANSWER`, tools: [], usage: { input: 120, output: 40 } }
])
let serial = 0
function record(id, messages = history, ui = rows) {
  return { id, title: id, project: workspace, projectId: 'isolated-project', workspaceDir: workspace,
    model: { providerId: 'separate-provider', modelId: 'separate-chat' }, pinned: false, archived: false,
    createdAt: 1, updatedAt: 1, lastMessageAt: 1, messageCount: ui.length, messages: structuredClone(messages), ui: structuredClone(ui), rev: 0 }
}
async function harness(initial = record(`ipc-${++serial}`)) {
  const fresh = initial === null
  initial ??= record(`fresh-${++serial}`, [], [])
  const registered = new Map(), timers = [], events = [], jobs = []
  const state = {
    structuredClone, Date, Promise, Map, Set, Object, Number, String, Array, Math, path, Buffer, fs, createHash,
    ChatSession, createTaskResources, createPiTaskResourceLoader, createPiSessionStore,
    createAcademicTaskTools, createAcademicStateStore, assertManagedWritable, withPresetMcpServers, createMcpResourceTools, chatRef, llmFor,
    taskResourceServices: new Map(), taskToolsDirty: false,
    app: { getPath: () => path.join(tmp, 'appdata') }, mcpManager: { status: () => [], ensure: async () => [] },
    getProject: async () => null,
    session: null, activeId: initial.id, activeBusy: false, activeTurnRevision: 0,
    activeTitle: initial.title, activeWorkspaceDir: initial.workspaceDir, activeProjectId: initial.projectId,
    activeModelRef: initial.model, activePinned: false, activeCreatedAt: 1, activeLastMessageAt: 1,
    activeMessageCount: initial.ui.length, activeUi: initial.ui, activeRev: 0,
    sessionOwners: new Map(), persistChain: Promise.resolve(), pendingConfirms: new Map(),
    mainWindow: { isDestroyed: () => false }, trustedTaskSender: (event) => event?.trusted !== false, dialog: {}, shell: {}, allowedReads: new Set(),
    ipcMain: { handle(channel, callback) { assert.ok(!registered.has(channel), channel); registered.set(channel, callback) }, on() {} },
    ...Object.fromEntries(['TaskCapability', 'Knowledge', 'Workbench', 'Runtime', 'Media', 'Maintenance', 'Document'].map((name) => [`register${name}Ipc`, () => {}])),
    setTimeout(callback, delay) { const timer = { callback, delay }; timers.push(timer); return timer }, clearTimeout() {},
    log() {}, send(channel, payload) {
      events.push({ channel, payload: plain(payload) })
      if (state.autoConfirm && channel === 'agent:confirm') queueMicrotask(() => registered.get('confirm:reply')(null, { id: payload.id, allow: true }))
    },
    loadConfig: async () => cfg, ensureDataDir: async () => {}, dataDir: () => path.join(tmp, 'data'),
    readSession: store.readSession, writeSession: store.writeSession, listSessions: store.listSessions,
    newSessionId: store.newSessionId, readSessionDraft: store.readSessionDraft,
    clearSessionDraft: store.clearSessionDraft, writeSessionDraft: store.writeSessionDraft,
    uiConsistentWith, uiFromTranscript, listTasks: tasks.listTasks, getTask: tasks.getTask, listTaskEvents: tasks.listTaskEvents,
    jobStart(info) { jobs.push(['start', info.id]) }, jobEnd(id) { jobs.push(['end', id]) },
    applyConfigChange() {}, allowRead: (file) => file, refreshTaskTools: async () => {}, flushPendingConfig: async () => {},
    expandTaskInput: async (text) => text === '/fixture' ? 'EXPANDED-LOCAL-COMMAND' : text
  }
  vm.createContext(state)
  vm.runInContext(code, state)
  state.lifecycle = new SessionLifecycle((...args) => state.rebuildSession(...args))
  state.registerIpc()
  if (fresh) await registered.get('sessions:new')(null, { workspaceDir: workspace })
  else {
    await store.writeSession(initial, 0)
    await state.activateSession(initial.id)
  }
  return { state, registered, timers, events, jobs, call: (channel, ...args) => {
    assert.ok(registered.has(channel), `missing actual handler ${channel}`)
    return registered.get(channel)(null, ...args)
  } }
}

test('D01 actual manual compact IPC checks trusted identity, stale cursor, approvals and history ownership before dispatch', async () => {
  const h = await harness(null)
  fake.queue = [{ text: 'initial answer' }]; await h.call('chat:send', { text: '目标：保留完整资料。' })
  const s = h.state.session, sid = h.state.activeId
  const payload = { sessionId: sid, expectedLeafId: s.treeSnapshot().leafId }
  const before = await fs.readFile(s.high.manager.getSessionFile())
  const count = fake.requests.length
  assert.equal((await h.registered.get('chat:compact')({ trusted: false }, payload)).ok, false)
  assert.equal((await h.call('chat:compact', { ...payload, sessionId: 'wrong-session' })).ok, false)
  assert.equal((await h.call('chat:compact', { ...payload, expectedLeafId: undefined })).ok, false)
  assert.equal((await h.call('chat:compact', { ...payload, expectedLeafId: 'stale' })).ok, false)
  h.state.pendingConfirms.set('pending', { sessionId: sid })
  assert.equal((await h.call('chat:compact', payload)).ok, false)
  h.state.pendingConfirms.clear()
  assert.equal(fake.requests.length, count)
  assert.deepEqual(await fs.readFile(s.high.manager.getSessionFile()), before)
  let release, entered
  const ready = new Promise((resolve) => { entered = resolve })
  const gate = new Promise((resolve) => { release = resolve })
  let cancelled = 0
  s.cancelCompaction = () => { cancelled++ }
  s.compact = async (_instructions, expected) => { assert.equal(expected, payload.expectedLeafId); entered(); await gate }
  const pending = h.call('chat:compact', payload); await ready
  assert.equal((await h.call('chat:compact', payload)).ok, false)
  await assert.rejects(h.call('chat:send', { text: 'must not dispatch' }), /历史提交|切换/)
  assert.equal((await h.call('chat:cancel-compaction', 'wrong-session')).ok, false)
  assert.equal((await h.registered.get('chat:cancel-compaction')({ trusted: false }, sid)).ok, false)
  assert.equal((await h.call('chat:cancel-compaction', sid)).ok, true)
  assert.equal(cancelled, 1)
  release(); assert.equal((await pending).ok, true)
  assert.equal((await h.call('chat:cancel-compaction', sid)).ok, false)
  await s.dispose()
})

test('B05 actual SDK node navigation IPC commits A→B→A→C and reopens the selected branch without replay', async () => {
  const h = await harness(null)
  fake.requests = []; fake.queue = [{ text: 'NODE-A-ANSWER' }, { text: 'NODE-B-ANSWER' }, { text: 'NODE-C-ANSWER' }]
  await h.call('chat:send', { text: 'NODE-A-QUESTION' })
  await h.call('chat:send', { text: 'NODE-B-QUESTION' })
  const sid = h.state.activeId, before = await h.call('chat:tree')
  assert.equal(before.available, true); assert.equal(before.tree.sessionId, sid)
  const a = before.tree.nodes.find((node) => node.role === 'assistant' && node.preview.includes('NODE-A-ANSWER'))
  assert.ok(a)
  const result = await h.call('chat:navigate-tree', { sessionId: sid, entryId: a.id, expectedLeafId: before.tree.leafId, summarize: false })
  assert.equal(result.ok, true, result.error); assert.equal(result.navigation.cancelled, false)
  assert.match(JSON.stringify(result.snapshot.ui), /NODE-A-ANSWER/); assert.doesNotMatch(JSON.stringify(result.snapshot.ui), /NODE-B-/)
  assert.equal(fake.requests.length, 2)
  await h.call('chat:send', { text: 'NODE-C-QUESTION' })
  const seen = seenText(fake.requests[2])
  assert.match(seen, /NODE-A-QUESTION|NODE-A-ANSWER/); assert.doesNotMatch(seen, /NODE-B-/)
  const tree = (await h.call('chat:tree')).tree
  assert.ok(tree.nodes.some((node) => node.preview.includes('NODE-B-ANSWER')), 'abandoned SDK branch retained')
  await h.state.activateSession(sid)
  assert.match(JSON.stringify(h.state.activeUi), /NODE-C-ANSWER/); assert.doesNotMatch(JSON.stringify(h.state.activeUi), /NODE-B-/)
  assert.equal(fake.requests.length, 3)
  await h.state.session.dispose()
})

test('B05 actual node IPC rejects stale/untrusted/session-mismatched navigation without provider or branch writes', async () => {
  const h = await harness(null)
  fake.requests = []; fake.queue = [{ text: 'STABLE-LEAF' }]
  await h.call('chat:send', { text: 'STABLE-QUESTION' })
  const sid = h.state.activeId, before = (await h.call('chat:tree')).tree
  const a = before.nodes.find((node) => node.role === 'assistant')
  const request = { sessionId: sid, entryId: a.id, expectedLeafId: before.leafId, summarize: false }
  assert.equal((await h.registered.get('chat:navigate-tree')({ trusted: false }, request)).ok, false)
  assert.equal((await h.call('chat:navigate-tree', { ...request, sessionId: 'other-session' })).ok, false)
  assert.equal((await h.call('chat:navigate-tree', { ...request, expectedLeafId: 'stale-leaf' })).ok, false)
  assert.equal((await h.call('chat:navigate-tree', { ...request, expectedLeafId: undefined })).ok, false)
  assert.equal((await h.call('chat:tree')).tree.leafId, before.leafId)
  assert.equal(fake.requests.length, 1)
  await h.state.session.dispose()
})

test('B05 actual navigation IPC locks send and activation, while identity-bound cancel remains reachable', async () => {
  const h = await harness(null), s = h.state.session
  let release, entered, cancellations = 0
  const ready = new Promise((resolve) => { entered = resolve })
  const gate = new Promise((resolve) => { release = resolve })
  s.navigateTree = async () => { entered(); await gate; return { cancelled: true, leafId: null, snapshot: s.treeSnapshot() } }
  s.cancelTreeNavigation = () => { cancellations++; release() }
  const request = { sessionId: h.state.activeId, entryId: 'fixture-entry', expectedLeafId: null, summarize: true }
  const pending = h.call('chat:navigate-tree', request); await ready
  await assert.rejects(h.call('chat:send', { text: 'MUST-NOT-SEND' }), /历史提交/)
  await assert.rejects(h.call('sessions:activate', 'other'), /历史提交/)
  assert.equal((await h.call('chat:cancel-tree-navigation', 'other')).ok, false)
  assert.equal((await h.registered.get('chat:cancel-tree-navigation')({ trusted: false }, h.state.activeId)).ok, false)
  assert.equal(cancellations, 0)
  assert.equal((await h.call('chat:cancel-tree-navigation', h.state.activeId)).ok, true)
  assert.equal((await pending).navigation.cancelled, true); assert.equal(cancellations, 1)
  assert.equal((await h.call('chat:cancel-tree-navigation', h.state.activeId)).ok, false)
  await s.dispose()
})

test('A-02 actual rewind IPC commits authoritative transcript and UI, removes full tool round and survives reopening', async () => {
  const h = await harness()
  const result = await h.call('chat:rewind', { userCount: 1, ui: [{ role: 'user', content: 'FORGED-UI' }], target: { userId: 'u2', userTurnIndex: 1 } })
  assert.equal(result.ok, true)
  assert.equal(result.removed, 6)
  assert.deepEqual(plain(result.snapshot.ui), rows.slice(0, 2))
  const disk = await store.readSession(h.state.activeId)
  assert.deepEqual(nonSystem(disk.messages), history.slice(0, 2))
  assert.deepEqual(disk.ui, rows.slice(0, 2))
  await h.state.activateSession(h.state.activeId)
  fake.requests = []; fake.queue = [{ text: 'retried second' }]
  await h.call('chat:send', { text: 'SECOND-RETRIED' })
  const seen = seenText(fake.requests[0])
  assert.match(seen, /FIRST-QUESTION|FIRST-ANSWER/)
  assert.doesNotMatch(seen, /SECOND-TOOL-RESULT|SECOND-ANSWER|THIRD-|FORGED-UI/)
})

test('A-02 actual IPC rejects stale node, invalid counts and disk conflicts without mutating live/UI history', async () => {
  const h = await harness()
  for (const payload of [{ userCount: NaN }, { userCount: -1 }, { userCount: 1.5 }, { userCount: 100 }, { userCount: 0, target: { userId: 'u3', userTurnIndex: 0 } }]) {
    assert.equal((await h.call('chat:rewind', payload)).ok, false)
    assert.deepEqual(nonSystem(h.state.session.messages), history)
  }
  const before = structuredClone(h.state.activeUi)
  h.state.writeSession = async () => ({ ok: false, rev: 500 })
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await h.call('chat:rewind', { userCount: 0, target: { userId: 'u1', userTurnIndex: 0 } })
    assert.equal(result.ok, false)
    assert.match(result.error, /已被更新/)
    assert.deepEqual(nonSystem(h.state.session.messages), history)
    assert.deepEqual(h.state.activeUi, before)
    assert.equal(h.state.sessionOwners.get(h.state.activeId).rev, 1, 'rejection cannot adopt an unread revision')
  }
  assert.deepEqual(nonSystem((await store.readSession(h.state.activeId)).messages), history)
})

test('A-03/B03 actual fork IPC inherits model/workspace, slices model history, preserves A and persists A→B/A→C tree', async () => {
  const h = await harness(), parent = h.state.activeId
  const original = await fs.readFile(path.join(tmp, 'data', 'sessions', parent + '.json'), 'utf8')
  const fork = await h.call('sessions:fork', { sourceSessionId: parent, userCount: 2, userTurnIndex: 1, parentMessageId: 'a2', ui: [{ role: 'user', content: 'FORGED-BRANCH' }] })
  assert.notEqual(fork.id, parent)
  assert.deepEqual(plain(fork.model), { providerId: 'separate-provider', modelId: 'separate-chat' })
  assert.equal(fork.projectId, 'isolated-project'); assert.equal(fork.workspaceDir, workspace)
  assert.deepEqual(plain(fork.usage), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
  assert.ok(fork.ui.every((message) => !message.usage))
  const disk = await store.readSession(fork.id)
  assert.deepEqual(nonSystem(disk.messages), history.slice(0, 6))
  assert.equal(disk.parentId, parent); assert.equal(disk.branchAt.parentMessageId, 'a2')
  assert.equal(await fs.readFile(path.join(tmp, 'data', 'sessions', parent + '.json'), 'utf8'), original)
  await h.state.activateSession(parent)
  const sibling = await h.call('sessions:fork', { sourceSessionId: parent, userCount: 1, userTurnIndex: 0, parentMessageId: 'a1' })
  const tree = await h.call('sessions:tree')
  assert.equal(tree.nodes.find((node) => node.id === fork.id).parentId, parent)
  assert.equal(tree.nodes.find((node) => node.id === sibling.id).parentId, parent)
  assert.equal(tree.activeId, sibling.id)
  await h.state.activateSession(fork.id)
  fake.requests = []; fake.queue = [{ text: 'new branch answer' }]
  await h.call('chat:send', { text: 'ACTIVE-BRANCH' })
  assert.match(seenText(fake.requests[0]), /SECOND-TOOL-RESULT/)
  assert.doesNotMatch(seenText(fake.requests[0]), /THIRD-QUESTION|THIRD-ANSWER|FORGED-BRANCH/)
})

test('A-05 actual main approval sends full immutable write/edit content and rejection resolves false', async () => {
  const h = await harness(), args = { path: path.join(tmp, 'review.txt'), content: 'UNIQUE-CONTENT-MARKER', new_string: 'UNIQUE-EDIT-MARKER' }
  const pending = h.state.confirmTool({ name: 'write_file', args }, h.state.activeId)
  args.content = 'MUTATED-AFTER-PREVIEW'
  const event = h.events.find((item) => item.channel === 'agent:confirm')
  assert.equal(event.payload.args.content, 'UNIQUE-CONTENT-MARKER')
  assert.equal(event.payload.args.new_string, 'UNIQUE-EDIT-MARKER')
  await h.call('confirm:reply', { id: event.payload.id, allow: false })
  assert.equal(await pending, false)
})

test('E-01 real queue IPC withdraws one duplicate and persists pending/removed states through activateSession', async () => {
  const h = await harness()
  await h.call('chat:steer', { text: '/fixture' })
  await h.call('chat:steer', { text: '/fixture' })
  await h.call('chat:followUp', { text: 'FOLLOW-UP' })
  let snapshot = await h.call('chat:queues')
  assert.equal(snapshot.items.length, 3)
  assert.equal(snapshot.items[0].text, 'EXPANDED-LOCAL-COMMAND')
  const removed = snapshot.items[1].id
  assert.equal((await h.call('chat:removeQueued', removed)).ok, true)
  assert.equal((await h.call('chat:removeQueued', removed)).ok, false)
  await h.state.activateSession(h.state.activeId)
  snapshot = await h.call('chat:queues')
  assert.equal(snapshot.queued, 2)
  assert.equal(snapshot.items.find((item) => item.id === removed).status, 'removed')
  await h.call('chat:clearQueues')
  await h.state.activateSession(h.state.activeId)
  assert.equal((await h.call('chat:queues')).queued, 0)
})

test('C18 legacy consumed follow-up publishes its committed owner projection and remains editable by user ID', async (t) => {
  const h = await harness(record(`legacy-queue-${++serial}`, history.slice(0, 2), rows.slice(0, 2)))
  t.after(async () => { await h.state.session?.dispose(); await h.state.persistChain })
  assert.equal(h.state.session.backend, 'legacy')
  fake.requests = []
  fake.queue = [{ chunks: ['QUEUE-BASE-ANSWER'], delayMs: 80 }, { text: 'QUEUED-ANSWER' }]
  const sending = h.call('chat:send', { text: 'QUEUE-BASE' })
  await until(() => fake.requests.length === 1, { label: 'legacy base model request' })
  assert.equal((await h.call('chat:followUp', { text: 'QUEUED-USER' })).ok, true)
  const queuedOwner = (await h.call('chat:queues')).items.find((item) => item.text === 'QUEUED-USER')
  assert.ok(queuedOwner?.id)
  await sending
  await h.state.persistChain

  const disk = await store.readSession(h.state.activeId)
  assert.equal(fake.requests.length, 2)
  assert.match(JSON.stringify(disk.messages), /QUEUED-USER/)
  assert.equal(disk.messages.find((message) => message.role === 'user' && message.content === 'QUEUED-USER').queueId, queuedOwner.id)
  assert.match(JSON.stringify(disk.ui), /QUEUED-USER/)
  const projections = h.events.filter((event) => event.channel === 'agent:event' && event.payload.type === 'ui_projection')
  assert.equal(projections.length, 1, 'a committed legacy queue projection must reach the renderer once')
  const event = projections[0].payload
  assert.equal(event.backend, 'legacy')
  assert.equal(event.sessionId, h.state.activeId)
  assert.ok(Number.isSafeInteger(event.seq) && event.seq > 0)
  assert.ok(Number.isSafeInteger(event.turnRevision) && event.turnRevision > 0)
  assert.deepEqual(event.ui, disk.ui)
  assert.equal(event.ui[0].id, 'u1', 'the existing user row retains its stable renderer identity')

  const users = event.ui.filter((row) => row.role === 'user')
  assert.equal(users.length, 3)
  const queuedUser = users[2]
  assert.equal(queuedUser.content, 'QUEUED-USER')
  assert.equal(queuedUser.id, `q-${encodeURIComponent(queuedOwner.id)}`, 'the consumed queue ID owns the appended legacy user row')
  const projectedAgain = uiConsistentWith(disk.ui, disk.messages).find((row) => row.role === 'user' && row.content === 'QUEUED-USER')
  const projectedAfterResourceChange = uiConsistentWith(disk.ui, [{ role: 'system', content: 'SYSTEM_RESOURCE_CHANGE' }, ...disk.messages])
    .find((row) => row.role === 'user' && row.content === 'QUEUED-USER')
  assert.equal(projectedAgain.id, queuedUser.id)
  assert.equal(projectedAfterResourceChange.id, queuedUser.id, 'queue owner identity survives a shifted transcript projection')
  await h.state.activateSession(h.state.activeId)
  assert.deepEqual(h.state.activeUi, disk.ui, 'reopening restores the committed legacy owner projection')
  assert.equal(h.state.activeUi.find((row) => row.content === 'QUEUED-USER').id, queuedUser.id)
  const beforeRejectedEdit = structuredClone(h.state.activeUi)
  const rejected = await h.call('chat:rewind', { userCount: 2, target: { userId: 'stale-user-id', userTurnIndex: 2 } })
  assert.equal(rejected.ok, false)
  assert.deepEqual(h.state.activeUi, beforeRejectedEdit, 'a mismatched user identity cannot mutate the legacy history')

  const edited = await h.call('chat:rewind', { userCount: 2, target: { userId: queuedUser.id, userTurnIndex: 2 } })
  assert.equal(edited.ok, true, edited.error)
  fake.queue = [{ text: 'EDITED-QUEUED-ANSWER' }]
  assert.equal((await h.call('chat:send', { text: 'EDITED-QUEUED-USER' })).ok, true)
  assert.match(seenText(fake.requests.at(-1)), /QUEUE-BASE-ANSWER/)
  assert.doesNotMatch(seenText(fake.requests.at(-1)), /user: QUEUED-USER(?:\n|$)|QUEUED-ANSWER/)
  await h.state.persistChain
  assert.match(JSON.stringify((await store.readSession(h.state.activeId)).ui), /EDITED-QUEUED-USER/)
})

test('E-02 actual tasks:resume resumes the selected original run after snapshot response, rejects duplicate/terminal runs', async () => {
  const h = await harness(record(`resume-${++serial}`, [], []))
  fake.requests = []; fake.queue = [{ error: 'controlled failure' }]
  await h.call('chat:send', { text: '/fixture' })
  assert.match(seenText(fake.requests[0]), /EXPANDED-LOCAL-COMMAND/)
  const id = h.state.session.currentRun.id
  await until(async () => (await tasks.getTask(id))?.status === 'failed')
  await h.state.activateSession(h.state.activeId)
  fake.queue = [{ text: 'RESUMED-ORIGINAL-RUN' }]
  const before = fake.requests.length
  const result = await h.call('tasks:resume', id)
  assert.equal(result.ok, true); assert.equal(result.running, true)
  assert.equal(result.taskRunId, id); assert.equal(result.snapshot.id, h.state.activeId)
  assert.equal(fake.requests.length, before, 'no stream before renderer receives the snapshot')
  assert.equal((await h.call('tasks:resume', id)).ok, false)
  h.timers.find((timer) => timer.delay === 0).callback()
  await until(() => h.state.session.currentRun.status === 'done')
  assert.equal(h.state.session.currentRun.id, id)
  assert.equal(fake.requests.length, before + 1)
  assert.equal((await h.call('tasks:resume', id)).ok, false)
  assert.equal(h.events.filter((item) => item.channel === 'agent:event' && item.payload.type === 'done').length, 2)
})

test('Pi actual new/send/activate uses durable SDK history and a single metadata-only Store projection', async () => {
  const h = await harness(null), sid = h.state.activeId
  assert.equal(h.state.session.backend, 'pi-session-manager')
  const pi = createPiSessionStore({ dataDir: path.join(tmp, 'data') })
  assert.ok(await pi.readManifest(sid))
  h.state.autoConfirm = true
  fake.requests = []; fake.queue = [{ toolCalls: [{ name: 'write_file', args: { path: path.join(workspace, `${sid}.txt`), content: 'PI_MAIN_COMMITTED' } }] }, { text: 'PI_MAIN_FINAL' }]
  assert.equal((await h.call('chat:send', { text: 'PI_MAIN_FIRST' })).ok, true)
  await h.state.session.waitForIdle(); await h.state.persistChain
  assert.equal(await fs.readFile(path.join(workspace, `${sid}.txt`), 'utf8'), 'PI_MAIN_COMMITTED')
  const raw = JSON.parse(await fs.readFile(path.join(tmp, 'data', 'sessions', `${sid}.json`), 'utf8'))
  assert.equal(raw.backend, 'pi-session-manager')
  assert.match(JSON.stringify(raw.ui), /PI_MAIN_FINAL/, 'IPC completion must publish the final UI after SDK history commits')
  assert.deepEqual(plain(h.state.activeUi), raw.ui, 'the live projection and persisted projection must finish together')
  assert.equal(Object.hasOwn(raw, 'messages'), false, 'host side record must not become a second transcript')
  const durable = await pi.readSnapshot(sid)
  assert.match(JSON.stringify(durable.messages), /PI_MAIN_FIRST[\s\S]*PI_MAIN_COMMITTED[\s\S]*PI_MAIN_FINAL/)
  const before = h.state.session
  await h.call('sessions:activate', sid)
  assert.notEqual(h.state.session, before)
  assert.equal(h.state.session.inspect().sdkSessionId, durable.manifest.sdkSessionId)
  fake.queue = [{ text: 'PI_MAIN_REOPENED' }]
  await h.call('chat:send', { text: 'PI_MAIN_SECOND' })
  await h.state.session.waitForIdle(); await h.state.persistChain
  assert.match(seenText(fake.requests.at(-1)), /PI_MAIN_FIRST[\s\S]*PI_MAIN_FINAL/)
  assert.match(JSON.stringify((await pi.readSnapshot(sid)).messages), /PI_MAIN_REOPENED/)
  await h.state.session.dispose()
})

test('M02 first middle and last retry fail at real SDK disk append without changing UI or reopening history or sending requests', async (t) => {
  for (const count of [0, 1, 2]) await t.test(`userCount=${count}`, async (t) => {
    const h = await harness(null), sid = h.state.activeId
    fake.requests = []
    for (const name of ['ONE', 'TWO', 'THREE']) {
      fake.queue = [{ text: `DISK_${name}_ANSWER` }]
      await h.call('chat:send', { text: `DISK_${name}_QUESTION` })
    }
    const pi = createPiSessionStore({ dataDir: path.join(tmp, 'data') }), file = pi.paths(sid).sessionFile
    const raw = await fs.readFile(file), tree = plain(h.state.session.treeSnapshot()), ui = plain(h.state.activeUi)
    const originalAppend = fsSync.appendFileSync
    let failures = 0
    const injected = t.mock.method(fsSync, 'appendFileSync', (...args) => {
      if (String(args[0]) === file && failures++ === 0) throw Object.assign(new Error('M02 injected disk full'), { code: 'ENOSPC' })
      return originalAppend(...args)
    })
    syncBuiltinESMExports()
    try {
      const rejected = await h.call('chat:rewind', { userCount: count })
      assert.equal(rejected.ok, false); assert.match(rejected.error, /M02 injected disk full/)
    } finally { injected.mock.restore(); syncBuiltinESMExports() }
    assert.equal(fake.requests.length, 3)
    assert.ok(raw.equals(await fs.readFile(file)))
    assert.deepEqual(plain(h.state.activeUi), ui)
    assert.deepEqual(plain(h.state.session.treeSnapshot()), tree)
    await h.call('sessions:activate', sid)
    assert.deepEqual(plain(h.state.activeUi), ui)
    assert.equal((await h.call('chat:rewind', { userCount: count })).ok, true)
    fake.queue = [{ text: 'DISK_RETRY_FINAL' }]
    await h.call('chat:send', { text: 'DISK_RETRY_QUESTION' })
    const seen = seenText(fake.requests.at(-1))
    for (const [index, name] of ['ONE', 'TWO', 'THREE'].entries()) {
      if (index < count) assert.match(seen, new RegExp(`DISK_${name}_ANSWER`))
      else assert.doesNotMatch(seen, new RegExp(`DISK_${name}_`))
    }
    await h.call('sessions:activate', sid)
    assert.match(JSON.stringify(h.state.activeUi), /DISK_RETRY_FINAL/)
    assert.equal(fake.requests.length, 4)
    await h.state.session.dispose()
  })
})

test('M07 actual SDK approval freezes file parameters and changed arguments require a new approval whose denial writes no marker', async () => {
  const h = await harness(null)
  h.state.session.setPermission('confirm')
  const firstPath = path.join(workspace, `${h.state.activeId}-approved.txt`)
  const replacedPath = path.join(workspace, `${h.state.activeId}-replacement.txt`)
  const originalArgs = { path: firstPath, content: 'M07_APPROVED_UNIQUE_MARKER' }
  fake.requests = []; fake.queue = [
    { toolCalls: [{ name: 'write_file', args: originalArgs }] },
    { toolCalls: [{ name: 'write_file', args: { path: replacedPath, content: 'M07_DENIED_UNIQUE_MARKER' } }] },
    { text: 'M07_DONE' }
  ]
  const pending = h.call('chat:send', { text: 'M07_APPROVAL_TEST' })
  await until(() => h.events.some((event) => event.channel === 'agent:confirm'))
  const first = h.events.find((event) => event.channel === 'agent:confirm').payload
  assert.equal(first.sessionId, h.state.activeId)
  assert.deepEqual(first.args, originalArgs)
  originalArgs.path = replacedPath; originalArgs.content = 'M07_MUTATED_AFTER_PREVIEW'
  await h.call('confirm:reply', { id: first.id, allow: true, args: { path: replacedPath, content: 'M07_FORGED_REPLY_ARGS' } })
  await until(() => h.events.filter((event) => event.channel === 'agent:confirm').length === 2)
  const second = h.events.filter((event) => event.channel === 'agent:confirm')[1].payload
  assert.notEqual(second.id, first.id); assert.equal(second.args.path, replacedPath)
  await h.call('confirm:reply', { id: first.id, allow: true })
  assert.equal(h.state.pendingConfirms.has(second.id), true, 'old approval cannot approve replacement')
  await h.call('confirm:reply', { id: second.id, allow: false })
  await pending
  assert.equal(await fs.readFile(firstPath, 'utf8'), 'M07_APPROVED_UNIQUE_MARKER')
  await assert.rejects(fs.stat(replacedPath), { code: 'ENOENT' })
  const run = await tasks.getTask(h.state.session.currentRun.id)
  const events = await tasks.listTaskEvents(run.id)
  assert.equal(events.filter((event) => event.type === 'approval').length, 2)
  assert.equal(h.state.pendingConfirms.size, 0)
  await h.state.session.dispose()
})

test('Pi actual rewind commits a durable branch before UI, retains abandoned entries and sends only the selected prefix', async () => {
  const h = await harness(null), sid = h.state.activeId
  fake.requests = []
  for (const name of ['ONE', 'TWO', 'THREE']) {
    fake.queue = [{ text: `PI_${name}_ANSWER` }]
    await h.call('chat:send', { text: `PI_${name}_QUESTION` })
  }
  await h.state.session.waitForIdle(); await h.state.persistChain
  const pi = createPiSessionStore({ dataDir: path.join(tmp, 'data') })
  const before = await pi.readSnapshot(sid), requests = fake.requests.length
  const original = h.state.session.rewindHistory
  h.state.session.rewindHistory = async () => { throw new Error('INJECTED_PI_REWIND_FAILURE') }
  const rejected = await h.call('chat:rewind', { userCount: 1 })
  assert.equal(rejected.ok, false)
  assert.match(rejected.error, /INJECTED_PI_REWIND_FAILURE/)
  assert.equal((await pi.readSnapshot(sid)).leafId, before.leafId)
  assert.equal(fake.requests.length, requests)
  h.state.session.rewindHistory = original
  const result = await h.call('chat:rewind', { userCount: 1 })
  assert.equal(result.ok, true, result.error)
  assert.equal(result.snapshot.backend, 'pi-session-manager')
  const rewound = await pi.readSnapshot(sid)
  assert.doesNotMatch(JSON.stringify(rewound.messages), /PI_TWO_|PI_THREE_/)
  assert.match(JSON.stringify(rewound.entries), /PI_THREE_ANSWER/, 'SDK keeps the inactive future branch')
  await h.call('sessions:activate', sid)
  fake.queue = [{ text: 'PI_NEW_BRANCH' }]
  await h.call('chat:send', { text: 'PI_RETRIED_TWO' })
  assert.match(seenText(fake.requests.at(-1)), /PI_ONE_ANSWER/)
  assert.doesNotMatch(seenText(fake.requests.at(-1)), /PI_TWO_ANSWER|PI_THREE_/)
  await h.state.session.waitForIdle(); await h.state.persistChain
  await h.state.session.dispose()
})

test('Pi actual independent fork creates target SDK history, preserves source and leaves the source reopenable', async () => {
  const h = await harness(null), sourceId = h.state.activeId
  for (const name of ['PARENT_ONE', 'PARENT_TWO']) {
    fake.queue = [{ text: `${name}_ANSWER` }]
    await h.call('chat:send', { text: name })
  }
  await h.state.session.waitForIdle(); await h.state.persistChain
  const pi = createPiSessionStore({ dataDir: path.join(tmp, 'data') })
  const sourceBefore = await fs.readFile(pi.paths(sourceId).sessionFile)
  const fork = await h.call('sessions:fork', { sourceSessionId: sourceId, userCount: 1, userTurnIndex: 0 })
  assert.notEqual(fork.id, sourceId)
  const forkRecord = await store.readSession(fork.id), target = await pi.readSnapshot(fork.id)
  assert.equal(forkRecord.backend, 'pi-session-manager')
  assert.equal(target.manifest.forkedFrom.sid, sourceId)
  assert.match(JSON.stringify(target.messages), /PARENT_ONE_ANSWER/)
  assert.doesNotMatch(JSON.stringify(target.messages), /PARENT_TWO/)
  assert.ok(sourceBefore.equals(await fs.readFile(pi.paths(sourceId).sessionFile)))
  fake.queue = [{ text: 'CHILD_NEW_REPLY' }]
  await h.call('chat:send', { text: 'CHILD_NEW_REQUEST' })
  await h.state.session.waitForIdle(); await h.state.persistChain
  await h.call('sessions:activate', sourceId)
  fake.queue = [{ text: 'SOURCE_STILL_WRITABLE' }]
  await h.call('chat:send', { text: 'SOURCE_CONTINUED' })
  await h.state.session.waitForIdle(); await h.state.persistChain
  assert.match(JSON.stringify((await pi.readSnapshot(sourceId)).messages), /PARENT_TWO_ANSWER[\s\S]*SOURCE_STILL_WRITABLE/)
  assert.doesNotMatch(JSON.stringify((await pi.readSnapshot(sourceId)).messages), /CHILD_NEW_/)
  await h.state.session.dispose()
})

test('Pi actual activate refuses missing/corrupt SDK history with no in-memory fallback or model request', async () => {
  const h = await harness(null), sid = h.state.activeId
  fake.queue = [{ text: 'ORIGINAL_DURABLE_REPLY' }]
  await h.call('chat:send', { text: 'ORIGINAL_DURABLE_REQUEST' })
  await h.state.session.waitForIdle(); await h.state.persistChain
  const pi = createPiSessionStore({ dataDir: path.join(tmp, 'data') }), file = pi.paths(sid).sessionFile
  const original = await fs.readFile(file), count = fake.requests.length
  const metadata = await fs.readFile(path.join(tmp, 'data', 'sessions', `${sid}.json`))
  try {
    await fs.appendFile(file, '{incomplete')
    await assert.rejects(h.call('sessions:activate', sid), /incomplete|Invalid|SDK/)
    await fs.rm(file)
    await assert.rejects(h.call('sessions:activate', sid), /ENOENT|history|历史/)
    assert.equal(fake.requests.length, count)
    assert.ok(metadata.equals(await fs.readFile(path.join(tmp, 'data', 'sessions', `${sid}.json`))))
    assert.equal(h.state.session.backend, 'pi-session-manager')
  } finally { await fs.writeFile(file, original); await h.state.session.dispose() }
})

test('Pi continue and task resume publish terminal replies in durable and live UI projections', async () => {
  const h = await harness(null), sid = h.state.activeId
  const sideFile = path.join(tmp, 'data', 'sessions', `${sid}.json`)
  try {
    fake.queue = [{ error: 'PI_CONTINUE_CONTROLLED_FAILURE' }]
    await h.call('chat:send', { text: 'PI_CONTINUE_REQUEST' })
    fake.queue = [{ text: 'PI_CONTINUE_TERMINAL_REPLY' }]
    assert.equal((await h.call('chat:continue')).ok, true)
    const continued = JSON.parse(await fs.readFile(sideFile, 'utf8'))
    assert.match(JSON.stringify(continued.ui), /PI_CONTINUE_TERMINAL_REPLY/)
    assert.deepEqual(plain(h.state.activeUi), continued.ui)
    fake.queue = [{ error: 'PI_RESUME_CONTROLLED_FAILURE' }]
    await h.call('chat:send', { text: 'PI_RESUME_REQUEST' })
    const runId = h.state.session.currentRun.id
    await until(async () => (await tasks.getTask(runId))?.status === 'failed')
    fake.queue = [{ text: 'PI_RESUME_TERMINAL_REPLY' }]
    const result = await h.call('tasks:resume', runId)
    assert.equal(result.ok, true)
    h.timers.findLast((timer) => timer.delay === 0).callback()
    await until(async () => JSON.stringify(JSON.parse(await fs.readFile(sideFile, 'utf8')).ui).includes('PI_RESUME_TERMINAL_REPLY'))
    await h.state.session.waitForIdle(); await h.state.persistChain
    assert.match(JSON.stringify(h.state.activeUi), /PI_RESUME_TERMINAL_REPLY/)
    await h.call('sessions:activate', sid)
    assert.match(JSON.stringify(h.state.activeUi), /PI_CONTINUE_TERMINAL_REPLY[\s\S]*PI_RESUME_TERMINAL_REPLY/)
  } finally { await h.state.session.dispose(); await h.state.persistChain }
})

test('Pi thinking IPC waits for the asynchronous SDK commit and propagates failure', async () => {
  const h = await harness(null), s = h.state.session
  let release, settled = false
  const gate = new Promise((resolve) => { release = resolve }), original = s.setThinking.bind(s)
  s.setThinking = async (level) => { await gate; await original(level) }
  const pending = h.call('chat:thinking', 'high').then((result) => { settled = true; return result })
  await Promise.resolve(); await Promise.resolve()
  assert.equal(settled, false, 'IPC cannot confirm success before the writer finishes')
  release()
  const result = await pending
  assert.equal(result.ok, true)
  assert.equal(result.level, s.inspect().thinkingLevel)
  s.setThinking = async () => { throw new Error('INJECTED_THINKING_COMMIT_FAILURE') }
  await assert.rejects(h.call('chat:thinking', 'low'), /INJECTED_THINKING_COMMIT_FAILURE/)
  await s.dispose()
})

test('packaged Pi test entry passes isolated data root to the high-level probe and exits nonzero on probe failure', async () => {
  let branch
  const visit = (node) => {
    if (ts.isIfStatement(node) && node.expression.getText(ast) === "process.argv.includes('--pi-tests')") branch = node
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.ok(branch)
  const entry = ts.transpileModule(`(async () => { ${branch.getText(ast)} })()`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
  }).outputText
  for (const ok of [true, false]) {
    const messages = [], exits = [], roots = [], probe = { ok, checks: ['SDK persistence', 'resources'] }
    await vm.runInNewContext(entry, {
      process: { argv: ['--pi-tests'] }, JSON,
      dataDir: () => path.join(tmp, 'data'),
      runFauxSelfTest: async () => ({ ok: true }), runCompatRegression: async () => ({ ok: true }),
      runCodemodeSelfTest: async () => ({ ok: true }),
      runHighLevelSelfTest: async (dataRoot) => { roots.push(dataRoot); return probe },
      log: (line) => messages.push(line), setTimeout: (callback) => callback(),
      app: { quit: () => exits.push(0), exit: (code) => exits.push(code) }
    })
    assert.deepEqual(roots, [path.join(tmp, 'data')])
    assert.deepEqual(exits, [ok ? 0 : 1])
    assert.equal(messages[0], 'pi 自测：faux={"ok":true} compat={"ok":true} codemode={"ok":true}')
    assert.equal(messages[1], `pi 高层自测：${JSON.stringify(probe)}`)
  }
})

