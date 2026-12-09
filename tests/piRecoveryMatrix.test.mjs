import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import { createHash } from 'node:crypto'
import { installFakeModel, until, FAKE_MODEL } from './helpers/fakeModel.mjs'

// Main AST assembly follows taskMainIpc; the actual handlers, SDK, TaskRun,
// revision CAS, approvals and ledger run against a new isolated data root.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-pi-recovery-matrix-'))
const data = path.join(root, 'data')
process.env.XUESHU_DATA_ROOT = data
process.env.XUESHU_DATA_DIR = data
const fake = await installFakeModel()
const config = await import('../src/main/config.ts')
const store = await import('../src/main/store.ts')
const tasks = await import('../src/main/taskRuns.ts')
const { TaskRunStore } = await import('../src/main/taskStore.ts')
const { ChatSession } = await import('../src/engine/session.ts')
const { SessionLifecycle } = await import('../src/main/sessionLifecycle.ts')
const { createTaskResources } = await import('../src/main/taskResources.ts')
const { createPiTaskResourceLoader } = await import('../src/main/piTaskResources.ts')
const { createPiSessionStore } = await import('../src/main/piSessionStore.ts')
const { createAcademicTaskTools } = await import('../src/main/academicTaskTools.ts')
const { createAcademicStateStore } = await import('../src/main/academicWorkflow.ts')
const { assertManagedWritable } = await import('../src/main/paths.ts')
const { withPresetMcpServers } = await import('../src/pi/mcpPresets.ts')
const { createMcpResourceTools } = await import('../src/pi/mcpResourceTools.ts')
const { uiConsistentWith, uiFromTranscript, textOfContent } = await import('../src/shared/transcriptUi.ts')
const { recoverPendingRequests } = await import('../src/pi/requestReceipts.ts')
const { app } = await import('electron')
const source = await fs.readFile(new URL('../src/main/index.ts', import.meta.url), 'utf8')
const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true)
const names = new Set(['registerIpc', 'activateSession', 'sessionOwner', 'persistActive', 'persistTranscript', 'writeActive', 'confirmTool', 'cancelConfirms',
  'buildSession', 'rebuildSession', 'ensureSession', 'taskResourcesFor', 'readProjectRules', 'insideRoot', 'refreshTaskTools', 'taskToolsChanged',
  'sessionConfig', 'applyConfigChange', 'flushPendingConfig'])
const declarations = ast.statements.filter((n) => ts.isFunctionDeclaration(n) && names.has(n.name?.text))
assert.equal(declarations.length, names.size, 'assemble every real main declaration required by the harness')
const rules = ast.statements.find((n) => ts.isVariableStatement(n) && n.declarationList.declarations.some((d) => d.name.getText(ast) === 'RULE_FILES'))
const code = ts.transpileModule([rules.getText(ast), ...declarations.map((n) => n.getText(ast))].join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
}).outputText
const pi = createPiSessionStore({ dataDir: data })
const plain = (value) => JSON.parse(JSON.stringify(value))
function assertStableProjection(ui, snapshot) {
  const expected = plain(uiFromTranscript(snapshot.uiMessages))
  assert.equal(ui.length, expected.length)
  assert.equal(new Set(ui.map((row) => row.id)).size, ui.length, 'stable SDK owners must be unique')
  expected.forEach((row, index) => {
    assert.equal(row.id, `pi-${encodeURIComponent(row.entryId)}`)
    assert.deepEqual(Object.fromEntries(Object.keys(row).map((key) => [key, ui[index][key]])), row)
  })
  assert.deepEqual(ui, plain(ui), 'persisted and reopened UI must have the same JSON shape')
}
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done }); return { promise, resolve } }
const rawHost = (id) => fs.readFile(path.join(data, 'sessions', `${id}.json`), 'utf8')
const ledger = async () => {
  try { return (await fs.readFile(path.join(data, 'pi', 'costs.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse) }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
}
const TOOL = 'matrix_commit_gate'
let serial = 0
const fixtures = new Set()
after(async () => {
  await Promise.all([...fixtures].map((h) => h.dispose()))
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

async function harness(t, { fresh = true, configure = true } = {}) {
  const workspace = path.join(root, `workspace-${++serial}`)
  await fs.mkdir(workspace)
  if (configure) {
    const cfg = { ...structuredClone(config.DEFAULT_CONFIG), permission: 'full',
      llm: { ...config.DEFAULT_CONFIG.llm, model: FAKE_MODEL.id, baseUrl: FAKE_MODEL.baseUrl, apiKey: 'isolated-only' },
      workspace: { defaultRoot: workspace, roots: [workspace] },
      runtime: { ...config.DEFAULT_CONFIG.runtime, telemetry: false, remoteMode: false, tokenBudget: 100000, maxTurns: 20,
        steeringMode: 'one-at-a-time', followUpMode: 'one-at-a-time' } }
    await config.saveConfig(cfg, config.DEFAULT_CONFIG)
  }
  const registered = new Map(), events = [], logs = [], writes = [], gates = new Map(), sessions = new Set(), timers = new Set(), pending = new Set(), flushes = []
  class TrackedSession extends ChatSession { constructor(...args) { super(...args); sessions.add(this) } }
  const state = {
    structuredClone, Promise, Map, Set, Object, Date, Number, String, Array, Math, Buffer, fs, path, createHash,
    ...config, ...store, ...tasks, ChatSession: TrackedSession, createTaskResources, createPiTaskResourceLoader, createPiSessionStore,
    createAcademicTaskTools, createAcademicStateStore, assertManagedWritable, withPresetMcpServers, createMcpResourceTools, uiConsistentWith, uiFromTranscript,
    app, getProject: async () => null, taskResourceServices: new Map(), taskToolsDirty: false,
    session: null, activeId: null, activeBusy: false, activeTurnRevision: 0, activeTitle: '', activeWorkspaceDir: '', activeProjectId: '',
    activeModelRef: null, activePinned: false, activeCreatedAt: 0, activeLastMessageAt: 0, activeMessageCount: 0, activeUi: [], activeRev: 0,
    sessionOwners: new Map(), persistChain: Promise.resolve(), pendingConfirms: new Map(), mainWindow: { isDestroyed: () => false },
    trustedTaskSender: () => true, dialog: {}, shell: {}, allowedReads: new Set(), allowRead: (file) => file,
    ...Object.fromEntries(['TaskCapability', 'Knowledge', 'Workbench', 'Runtime', 'Media', 'Maintenance', 'Document'].map((name) => [`register${name}Ipc`, () => {}])),
    ipcMain: { handle(channel, callback) { assert.ok(!registered.has(channel)); registered.set(channel, callback) }, on() {} },
    setTimeout(callback, delay) { const timer = setTimeout(() => { timers.delete(timer); callback() }, delay); timers.add(timer); return timer },
    clearTimeout(timer) { timers.delete(timer); clearTimeout(timer) },
    send(channel, payload) { events.push({ channel, payload: plain(payload) }) }, log: (line) => logs.push(line),
    jobStart() {}, jobEnd() {}, configurePricing() {}, applyProxy() {}, expandTaskInput: async (text) => text,
    writeSession: async (record, expected) => { const result = await store.writeSession(record, expected); writes.push({ id: record.id, expected, result }); return result },
    mcpManager: { status: () => [], ensure: async () => [{ name: TOOL, label: 'Isolated recovery gate', description: 'Controlled isolated commit', replay: 'never',
      parameters: { type: 'object', properties: { marker: { type: 'string' } }, required: ['marker'], additionalProperties: false },
      execute: async (_id, { marker }, signal) => {
        const gate = gates.get(marker)
        assert.ok(gate, `unexpected gate ${marker}`)
        gate.signal = signal; gate.entered.resolve()
        await gate.release.promise
        await fs.writeFile(gate.file, marker, { flag: 'wx' })
        return { content: [{ type: 'text', text: `${marker}_COMMITTED` }] }
      } }] }
  }
  vm.createContext(state); vm.runInContext(code, state)
  state.lifecycle = new SessionLifecycle((...args) => state.rebuildSession(...args))
  const flushConfig = state.flushPendingConfig
  state.flushPendingConfig = (...args) => { const work = flushConfig(...args); flushes.push(work); return work }
  state.registerIpc()
  const call = (channel, ...args) => {
    assert.ok(registered.has(channel), `missing actual handler ${channel}`)
    const result = registered.get(channel)(null, ...args)
    if (result?.then) { pending.add(result); void result.then(() => pending.delete(result), () => pending.delete(result)) }
    return result
  }
  let disposed = false
  const h = {
    state, events, logs, writes, gates, sessions, call, workspace,
    gate(marker) { const gate = { marker, file: path.join(workspace, `${marker}.txt`), entered: deferred(), release: deferred() }; gates.set(marker, gate); return gate },
    async flush() { await Promise.all([...sessions].map((s) => s.runPersistChain)); await state.persistChain; await Promise.allSettled(flushes); await state.persistChain },
    active: () => plain({ id: state.activeId, busy: state.activeBusy, rev: state.activeRev, ui: state.activeUi, model: state.activeModelRef }),
    async dispose() {
      if (disposed) return; disposed = true
      for (const gate of gates.values()) gate.release.resolve()
      state.cancelConfirms(undefined, 'test-cleanup')
      for (const session of sessions) session.abort()
      await Promise.allSettled([...pending]); await Promise.allSettled(flushes)
      await Promise.all([...sessions].map((s) => s.dispose().catch(() => {})))
      await state.persistChain
      for (const timer of timers) clearTimeout(timer)
      fixtures.delete(h)
    }
  }
  fixtures.add(h); t.after(() => h.dispose())
  if (fresh) await call('sessions:new', { workspaceDir: workspace })
  return h
}
async function approval(h, marker) {
  await until(() => h.events.some((e) => e.channel === 'agent:confirm' && e.payload.args.marker === marker), { label: `${marker} actual approval` })
  return h.events.find((e) => e.channel === 'agent:confirm' && e.payload.args.marker === marker).payload
}
async function settle(h) { await h.state.session.waitForIdle(); await h.flush() }
const resetModel = (steps = []) => { fake.requests = []; fake.responder = null; fake.queue = steps }

// Complements the existing A07 switch regression: use Pi A/B and associate the
// same approved tool with its TaskRun step, ledger receipt and canonical cursor.
test('M10 Pi actual approval→blocked A tool→B→late A binds TaskRun, SDK cursor, UI and owner revision', { timeout: 20000 }, async (t) => {
  const h = await harness(t)
  resetModel([{ text: 'M10_B_SEED' }])
  const b = h.state.activeId
  await h.call('chat:send', { text: 'M10_B_REQUEST' }); await settle(h)
  await h.call('sessions:new', { workspaceDir: h.workspace })
  const a = h.state.activeId, aSession = h.state.session, ga = h.gate('M10_A')
  fake.queue = [{ toolCalls: [{ id: 'M10-A-CALL', name: TOOL, args: { marker: ga.marker } }] }]
  const sendingA = h.call('chat:send', { text: ga.marker })
  const approveA = await approval(h, ga.marker)
  assert.equal(approveA.sessionId, a)
  const runA = aSession.currentRun.id
  await h.call('confirm:reply', { id: approveA.id, allow: true })
  await ga.entered.promise; await h.flush()
  const cursorA = await pi.readSnapshot(a)
  assert.ok(cursorA.entries.some((e) => JSON.stringify(e).includes('M10-A-CALL')))
  await h.call('sessions:activate', b)
  assert.equal(ga.signal.aborted, true)
  assert.equal(aSession.inspect().isStreaming, true)
  const gb = h.gate('M10_B')
  fake.queue = [{ toolCalls: [{ id: 'M10-B-CALL', name: TOOL, args: { marker: gb.marker } }] }]
  const sendingB = h.call('chat:send', { text: gb.marker })
  const approveB = await approval(h, gb.marker), runB = h.state.session.currentRun.id
  assert.equal(approveB.sessionId, b)
  assert.notEqual(runA, runB)
  const activeB = h.active(), bytesB = await rawHost(b), cursorB = await pi.readSnapshot(b), taskB = await tasks.getTask(runB)
  const eventStart = h.events.length
  ga.release.resolve(); assert.equal((await sendingA).ok, true); await h.flush()
  assert.deepEqual(h.active(), activeB)
  assert.equal(await rawHost(b), bytesB)
  assert.equal((await pi.readSnapshot(b)).leafId, cursorB.leafId)
  assert.equal((await pi.readSnapshot(b)).snapshot.fingerprint, cursorB.snapshot.fingerprint)
  assert.deepEqual(await tasks.getTask(runB), taskB)
  assert.equal(h.state.pendingConfirms.get(approveB.id).sessionId, b)
  const late = h.events.slice(eventStart).filter((e) => e.channel === 'agent:event')
  assert.ok(late.some((e) => e.payload.type === 'tool_end' && e.payload.id === 'M10-A-CALL'))
  assert.ok(late.some((e) => e.payload.type === 'done'))
  assert.ok(late.every((e) => e.payload.sessionId === a))
  assert.ok(late.filter((e) => e.payload.type === 'run').every((e) => e.payload.run.id === runA && e.payload.run.sessionId === a))
  const aDisk = await store.readSession(a), aSdk = await pi.readSnapshot(a), aTask = await tasks.getTask(runA)
  assertStableProjection(aDisk.ui, aSdk)
  assert.notEqual(aSdk.leafId, cursorA.leafId)
  assert.match(JSON.stringify(aSdk.messages), /M10_A_COMMITTED/)
  assert.doesNotMatch(JSON.stringify(aSdk.messages), /M10_B/)
  assert.match(JSON.stringify(aDisk.ui), /M10_A_COMMITTED/)
  assert.ok(aTask.steps.some((step) => step.toolCallId === 'M10-A-CALL' && step.tool === TOOL && step.status === 'done'))
  assert.equal(aTask.sessionId, a)
  assert.equal(h.state.sessionOwners.get(a).rev, aDisk.rev)
  const rows = (await ledger()).filter((r) => r.taskRunId === runA || r.taskRunId === runB)
  assert.ok(rows.some((r) => r.taskRunId === runA && r.sessionId === a && r.requestId))
  assert.ok(rows.some((r) => r.taskRunId === runB && r.sessionId === b && r.requestId))
  await h.call('confirm:reply', { id: approveB.id, allow: true }); await gb.entered.promise
  // Stopping B avoids an unnecessary second provider response in this isolated gate.
  await h.call('chat:abort'); gb.release.resolve(); await sendingB; await settle(h)
  for (const id of [a, b]) {
    const ownerWrites = h.writes.filter((w) => w.id === id)
    assert.ok(ownerWrites.every((w, i) => w.result.ok && w.result.rev === w.expected + 1 && (!i || w.expected === ownerWrites[i - 1].result.rev)))
    const sdkBefore = await pi.readSnapshot(id), requests = fake.requests.length
    await h.call('sessions:activate', id)
    assert.equal(h.state.activeRev, (await store.readSession(id)).rev)
    assert.deepEqual(plain(h.state.activeUi), (await store.readSession(id)).ui)
    assert.equal((await pi.readSnapshot(id)).leafId, sdkBefore.leafId)
    assert.equal(fake.requests.length, requests)
  }
})

test('M11 ledger committed but TaskRun terminal save lost: fresh main reopens paused with zero duplicate request or fee', async (t) => {
  const h = await harness(t), sid = h.state.activeId
  resetModel([{ text: 'M11_DURABLE_FINAL', usage: { input: 31, output: 7, cacheRead: 2, cacheWrite: 1 } }])
  const actualSave = TaskRunStore.prototype.save
  let dropped = 0
  const mocked = t.mock.method(TaskRunStore.prototype, 'save', async function (run) {
    if (run.sessionId === sid && run.status === 'done') { dropped++; throw new Error('M11 injected terminal snapshot crash') }
    return actualSave.call(this, run)
  })
  await h.call('chat:send', { text: 'M11_REQUEST' }); await settle(h)
  mocked.mock.restore()
  assert.ok(dropped > 0)
  const runId = h.state.session.currentRun.id
  assert.equal(h.state.session.currentRun.status, 'done')
  assert.equal((await tasks.getTask(runId)).status, 'running')
  const rowsBefore = (await ledger()).filter((r) => r.sessionId === sid)
  assert.equal(rowsBefore.length, 1)
  assert.equal(rowsBefore[0].taskRunId, runId)
  const receiptFile = path.join(data, 'pi', 'requests', `${rowsBefore[0].requestId}.json`)
  assert.equal(JSON.parse(await fs.readFile(receiptFile, 'utf8')).status, 'settled')
  const sdk = await pi.readSnapshot(sid)
  await h.dispose()
  await tasks.recoverInterruptedRuns()
  const reopened = await harness(t, { fresh: false, configure: false })
  const snapshot = await reopened.call('sessions:activate', sid)
  assert.equal(reopened.state.session.currentRun.id, runId)
  assert.equal(reopened.state.session.currentRun.status, 'paused')
  assert.equal(snapshot.resumeAvailable, true)
  assert.match(JSON.stringify(snapshot.ui), /M11_DURABLE_FINAL/)
  assert.equal((await pi.readSnapshot(sid)).leafId, sdk.leafId)
  assert.equal(fake.requests.length, 1)
  assert.deepEqual(await recoverPendingRequests({ root: data, sessionId: sid, taskRunId: runId }), [])
  await reopened.call('sessions:activate', sid)
  assert.deepEqual((await ledger()).filter((r) => r.sessionId === sid), rowsBefore)
  assert.equal(fake.requests.length, 1)
  assert.equal((await tasks.listTasks(sid)).length, 1)
})

test('M13 actual late draft completion and old terminal save cannot roll back reopened Pi history, UI or cursor', async (t) => {
  const h = await harness(t), sid = h.state.activeId
  resetModel([{ text: 'M13_FIRST_TERMINAL' }])
  await h.call('chat:send', { text: 'M13_FIRST_REQUEST' }); await settle(h)
  const staleTerminal = structuredClone(h.state.activeUi), draftEntered = deferred(), releaseDraft = deferred()
  const writeDraft = h.state.writeSessionDraft
  h.state.writeSessionDraft = async (...args) => { draftEntered.resolve(); await releaseDraft.promise; return writeDraft(...args) }
  const lateDraft = h.call('sessions:draft', { ui: staleTerminal })
  await draftEntered.promise
  fake.queue = [{ text: 'M13_NEW_TERMINAL' }]
  await h.call('chat:send', { text: 'M13_NEW_REQUEST' }); await settle(h)
  const current = await pi.readSnapshot(sid), requestCount = fake.requests.length
  releaseDraft.resolve(); await lateDraft
  await h.call('sessions:save', { ui: staleTerminal })
  const projection = await store.readSession(sid)
  assertStableProjection(projection.ui, current)
  assert.match(JSON.stringify(projection.ui), /M13_FIRST_TERMINAL[\s\S]*M13_NEW_TERMINAL/)
  assert.equal((await pi.readSnapshot(sid)).leafId, current.leafId)
  assert.equal((await pi.readSnapshot(sid)).snapshot.fingerprint, current.snapshot.fingerprint)
  await h.dispose()
  const reopened = await harness(t, { fresh: false, configure: false })
  const snapshot = await reopened.call('sessions:activate', sid)
  assert.match(JSON.stringify(snapshot.ui), /M13_FIRST_TERMINAL[\s\S]*M13_NEW_TERMINAL/)
  assert.equal(snapshot.draft, undefined, 'shorter stale draft is not offered over the final canonical projection')
  assert.deepEqual(plain(reopened.state.activeUi), projection.ui)
  assert.equal(reopened.state.activeRev, projection.rev)
  assert.equal((await pi.readSnapshot(sid)).leafId, current.leafId)
  assert.equal(fake.requests.length, requestCount)
})

test('M14 queue mode switch plus stop→fresh main restart consumes each queued identity once without replaying consumed duplicate', { timeout: 20000 }, async (t) => {
  const h = await harness(t), sid = h.state.activeId, gate = h.gate('M14_GATE')
  resetModel([{ toolCalls: [{ id: 'M14-CALL', name: TOOL, args: { marker: gate.marker } }] },
    { chunks: ['M14_PARTIAL', 'M14_REMAINDER'], delayMs: 500 }])
  const sending = h.call('chat:send', { text: 'M14_ROOT' })
  const approve = await approval(h, gate.marker)
  await h.call('confirm:reply', { id: approve.id, allow: true }); await gate.entered.promise
  await h.call('chat:steer', { text: 'M14_DUPLICATE' }); await h.call('chat:steer', { text: 'M14_DUPLICATE' })
  await h.call('chat:followUp', { text: 'M14_FOLLOW' })
  const queued = plain(await h.call('chat:queues'))
  assert.equal(queued.items.length, 3)
  await h.call('config:save', { runtime: { steeringMode: 'all', followUpMode: 'all' } })
  assert.ok(h.state.lifecycle.pendingConfig)
  gate.release.resolve()
  await until(() => fake.requests.length === 2, { label: 'first one-at-a-time steering instruction reaches provider' })
  const during = plain(await h.call('chat:queues'))
  assert.equal(during.items.filter((i) => i.status === 'consumed').length, 1)
  assert.equal(during.queued, 2)
  await h.call('chat:abort'); await sending
  await until(() => !h.state.lifecycle.pendingConfig, { label: 'stopped task adopts explicit all queue modes' })
  await settle(h)
  assert.equal(h.state.session.cfg.runtime.steeringMode, 'all')
  const stoppedQueue = plain(await h.call('chat:queues'))
  const runId = h.state.session.currentRun.id
  assert.equal(h.state.session.currentRun.status, 'paused')
  await h.dispose()
  const reopened = await harness(t, { fresh: false, configure: false })
  await reopened.call('sessions:activate', sid)
  assert.deepEqual(plain(await reopened.call('chat:queues')), stoppedQueue)
  assert.equal(reopened.state.session.cfg.runtime.steeringMode, 'all')
  assert.equal(reopened.state.session.currentRun.id, runId)
  const before = fake.requests.length
  fake.queue = [{ text: 'M14_RESUME' }, { text: 'M14_STEERRED' }, { text: 'M14_FOLLOWED' }, { text: 'M14_UNUSED' }]
  await reopened.call('chat:continue'); await settle(reopened)
  const finalQueue = plain(await reopened.call('chat:queues')), durable = await pi.readSnapshot(sid)
  assert.equal(finalQueue.queued, 0)
  assert.ok(finalQueue.items.every((i) => i.status === 'consumed'))
  for (const item of queued.items) {
    assert.equal(durable.messages.filter((m) => m.role === 'user' && m.queueId === item.id).length, 1, `queue identity ${item.id} consumed exactly once`)
  }
  assert.ok(fake.requests.length > before)
  const requests = fake.requests.length
  await reopened.call('sessions:activate', sid)
  assert.equal((await reopened.call('chat:queues')).queued, 0)
  assert.equal(fake.requests.length, requests)
})

test('B01/B03 actual chat send binds each SDK user request and image paths to stable UI across fresh-main recovery', async (t) => {
  const h = await harness(t), sid = h.state.activeId
  const imagePath = path.join(h.workspace, 'isolated-request.png')
  const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64')
  await fs.writeFile(imagePath, imageBytes)
  const imageText = 'B03 repeated user request'
  resetModel([{ text: 'B03_FIRST_RESPONSE' }, { text: 'B03_CONTEXT_RESPONSE' }, { text: 'B03_SECOND_RESPONSE' }])
  assert.equal((await h.call('chat:send', { text: imageText, images: [imagePath], request: { text: 'FORGED CLIENT TEXT', images: ['foreign-image.png'], context: '\\nforged context' } })).ok, true)
  await settle(h)
  const first = await pi.readSnapshot(sid)
  const firstUser = first.entries.find((entry) => entry.type === 'message' && entry.message.role === 'user')
  assert.ok(firstUser)
  const expectedImageRequest = { text: imageText, images: [imagePath] }
  assert.deepEqual(firstUser.message.request, expectedImageRequest, 'SDK binds main-reconstructed expanded text and images, not SDK-generated content hints')
  assert.equal(textOfContent(firstUser.message.content), imageText + '\n\n[Image omitted: could not be resized below the inline image size limit.]')
  assert.deepEqual(firstUser.message.request.images, [imagePath])
  const imageBlocks = firstUser.message.content.filter((block) => block.type === 'image')
  assert.ok(imageBlocks.length === 1 || textOfContent(firstUser.message.content).includes('[Image omitted:'), 'real SDK must retain image data or its explicit resize notice')
  const firstDisk = await store.readSession(sid), firstRow = firstDisk.ui.find((row) => row.entryId === firstUser.id)
  assert.deepEqual(firstRow.request, expectedImageRequest)
  assert.deepEqual(firstRow.images, [{ path: imagePath }])
  const published = h.events.filter((event) => event.channel === 'agent:event' && event.payload.type === 'ui_projection').at(-1)
  assert.ok(published, 'the actual production settled-turn UI projection must be published')
  assert.equal(published.payload.sessionId, sid)
  assert.deepEqual(published.payload.ui.find((row) => row.entryId === firstUser.id).request, expectedImageRequest)
  // A provisional row has no SDK identity and cannot claim this entry by equal text.
  await h.call('sessions:save', { ui: [{ id: 'renderer-provisional', role: 'user', content: imageText, tools: [], request: { text: 'CLIENT POISON', images: ['foreign-reference.png'] } }] })
  assert.deepEqual((await store.readSession(sid)).ui.find((row) => row.entryId === firstUser.id).request, expectedImageRequest)

  const context = '\\nB03 expanded fixture citation', contextText = `B03 context request${context}`
  assert.equal((await h.call('chat:send', { text: contextText, request: { text: contextText, images: [], context } })).ok, true)
  await settle(h)
  const noImageText = 'B03 repeated user request'
  assert.equal((await h.call('chat:send', { text: noImageText })).ok, true)
  await settle(h)
  const durable = await pi.readSnapshot(sid)
  const users = durable.entries.filter((entry) => entry.type === 'message' && entry.message.role === 'user')
  assert.equal(users.length, 3)
  assert.notEqual(users[0].id, users[1].id)
  assert.notEqual(users[1].id, users[2].id)
  assert.deepEqual(users[0].message.request, expectedImageRequest)
  assert.deepEqual(users[1].message.request, { text: contextText, images: [], context }, 'validated context is bound to the exact second SDK entry')
  assert.deepEqual(users[2].message.request, { text: noImageText, images: [] }, 'a later same-text turn cannot inherit earlier paths or context')
  const record = await store.readSession(sid)
  assertStableProjection(record.ui, durable)
  assert.deepEqual(record.ui.find((row) => row.entryId === users[0].id).images, [{ path: imagePath }])
  assert.deepEqual(record.ui.find((row) => row.entryId === users[1].id).request, { text: contextText, images: [], context })
  assert.deepEqual(record.ui.find((row) => row.entryId === users[2].id).images, [])
  assert.doesNotMatch(JSON.stringify(record.ui), /FORGED CLIENT TEXT|foreign-image|CLIENT POISON|foreign-reference|forged context/)
  const bytes = await fs.readFile(pi.paths(sid).sessionFile), requests = fake.requests.length
  await h.dispose()
  const reopened = await harness(t, { fresh: false, configure: false })
  const snapshot = await reopened.call('sessions:activate', sid)
  assert.deepEqual(plain(snapshot.ui), record.ui)
  assert.deepEqual(snapshot.ui.find((row) => row.entryId === users[0].id).request, expectedImageRequest)
  assert.deepEqual(snapshot.ui.find((row) => row.entryId === users[1].id).request, { text: contextText, images: [], context })
  assert.deepEqual(snapshot.ui.find((row) => row.entryId === users[2].id).request, { text: noImageText, images: [] })
  assert.deepEqual(await fs.readFile(pi.paths(sid).sessionFile), bytes, 'reopening does not rewrite the SDK transcript')
  assert.equal((await pi.readSnapshot(sid)).leafId, durable.leafId)
  assert.equal(fake.requests.length, requests, 'recovery must not replay either same-text request')
})
