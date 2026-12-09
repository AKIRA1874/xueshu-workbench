import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import ts from 'typescript'
import { installFakeModel, seenText, until, FAKE_MODEL } from './helpers/fakeModel.mjs'

// As in taskMainIpc/taskHostComposition, execute actual main declarations, not a
// second implementation of IPC or persistence. Do not bootstrap Electron main.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-A07-ipc-race-'))
const data = path.join(root, 'data')
process.env.XUESHU_DATA_ROOT = data
process.env.XUESHU_DATA_DIR = data
const fake = await installFakeModel()
const config = await import('../src/main/config.ts')
const store = await import('../src/main/store.ts')
const tasks = await import('../src/main/taskRuns.ts')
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
const { getProject } = await import('../src/main/projects.ts')
const { uiConsistentWith, uiFromTranscript } = await import('../src/shared/transcriptUi.ts')
const { app } = await import('electron')
after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
assert.equal(path.resolve(config.dataDir()), path.resolve(data))
for (const directory of [process.env.APPDATA, process.env.LOCALAPPDATA, app.getAppPath()]) {
  assert.ok(directory && path.relative(os.tmpdir(), directory).split(path.sep)[0] !== '..', 'only isolated host paths are allowed')
}

const source = await fs.readFile(new URL('../src/main/index.ts', import.meta.url), 'utf8')
const ast = ts.createSourceFile('main/index.ts', source, ts.ScriptTarget.Latest, true)
const declarations = new Map(ast.statements.filter(ts.isFunctionDeclaration).map((node) => [node.name?.text, node]))
const names = [
  'registerIpc', 'insideRoot', 'activateSession', 'ensureSession', 'buildSession', 'rebuildSession',
  'readProjectRules', 'taskResourcesFor', 'refreshTaskTools', 'taskToolsChanged', 'expandTaskInput',
  'sessionConfig', 'applyConfigChange', 'flushPendingConfig', 'confirmTool', 'cancelConfirms',
  'sessionOwner', 'persistActive', 'persistTranscript', 'writeActive'
]
for (const name of names) assert.ok(declarations.has(name), `actual main function ${name} must exist`)
const rules = ast.statements.find((node) => ts.isVariableStatement(node) &&
  node.declarationList.declarations.some((declaration) => declaration.name.getText(ast) === 'RULE_FILES'))
assert.ok(rules)
const activationSource = declarations.get('activateSession').getText(ast)
assert.match(activationSource, /Promise\.race\(\[session\.waitForIdle\(\), new Promise\(\(r\) => setTimeout\(r, 1500\)\)\]/)
const ACTIVATION_WAIT_MS = 1500
const code = ts.transpileModule([rules.getText(ast), ...names.map((name) => declarations.get(name).getText(ast))].join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
}).outputText
const plain = (value) => JSON.parse(JSON.stringify(value))
const nonSystem = (messages) => plain(messages.filter((message) => message.role !== 'system'))
const sessionFile = (id) => path.join(data, 'sessions', `${id}.json`)
const rawSession = (id) => fs.readFile(sessionFile(id), 'utf8')
const TOOL = 'a07_commit_gate'
function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}
async function bounded(promise, label, ms = 5000) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`A07 timed out: ${label}`)), ms)
    })])
  } finally { clearTimeout(timer) }
}
function record(name, workspace, model) {
  const messages = [{ role: 'user', content: `${name}_SEED`, timestamp: 1 }]
  return { id: name, title: `${name} title`, project: workspace, projectId: `${name}-project`, workspaceDir: workspace,
    model, pinned: name.endsWith('-B'), archived: false, createdAt: 1, updatedAt: 1, lastMessageAt: 1,
    messages, ui: [{ id: `${name}-user`, role: 'user', content: `${name}_SEED`, tools: [] }], messageCount: 1,
    runtimeState: { disabledTools: ['academic_save_document'] }, rev: 0 }
}

async function harness(t, name) {
  const workspaceA = path.join(root, name, 'workspace-A'), workspaceB = path.join(root, name, 'workspace-B')
  await Promise.all([workspaceA, workspaceB].map((dir) => fs.mkdir(dir, { recursive: true })))
  const modelA = { providerId: 'a07-fake', modelId: 'a07-model-A' }
  const modelB = { providerId: 'a07-fake', modelId: 'a07-model-B' }
  const cfg = { ...structuredClone(config.DEFAULT_CONFIG), permission: 'full', project: workspaceB,
    providers: [{ id: 'a07-fake', name: 'Isolated fake only', enabled: true, baseUrl: FAKE_MODEL.baseUrl,
      apiKey: 'isolated-fake-key', apiFormat: 'openai', models: [modelA, modelB].map(({ modelId }) => ({
        id: modelId, name: modelId, enabled: true, kind: 'chat', contextWindow: 32768, maxOutput: 4096
      })) }], activeModel: modelB, defaults: { ...structuredClone(config.DEFAULT_CONFIG.defaults), chat: modelB },
    workspace: { defaultRoot: workspaceB, roots: [workspaceA, workspaceB] },
    runtime: { ...config.DEFAULT_CONFIG.runtime, telemetry: false, tokenBudget: 100000, maxTurns: 20 } }
  await config.saveConfig(cfg, config.DEFAULT_CONFIG)
  const a = record(`${name}-A`, workspaceA, modelA), b = record(`${name}-B`, workspaceB, modelB)
  await store.writeSession(a, 0); await store.writeSession(b, 0)
  const registered = new Map(), events = [], logs = [], timers = [], writes = [], gates = new Map(), pending = []
  const builds = [], configFlushes = [], buildGates = [], sessions = new Set()
  let nextBuildGate = null
  const state = {
    path, fs, createHash, structuredClone, Promise, Map, Set, Object, Date, Number, String, Array, Math, Buffer,
    ChatSession, createTaskResources, createPiTaskResourceLoader, createPiSessionStore, createAcademicTaskTools, createAcademicStateStore,
    ...config, getProject, assertManagedWritable, withPresetMcpServers, createMcpResourceTools, uiConsistentWith, uiFromTranscript,
    ...store, ...tasks, app, mainWindow: { isDestroyed: () => false }, dialog: {}, shell: {}, allowedReads: new Set(),
    ipcMain: { handle(channel, callback) { assert.ok(!registered.has(channel), channel); registered.set(channel, callback) }, on() {} },
    ...Object.fromEntries(['TaskCapability', 'Knowledge', 'Workbench', 'Runtime', 'Media', 'Maintenance', 'Document']
      .map((domain) => [`register${domain}Ipc`, () => {}])),
    setTimeout(callback, delay) {
      const entry = { delay, armedAt: performance.now(), firedAt: null }
      entry.timer = setTimeout(() => { entry.firedAt = performance.now(); callback() }, delay)
      timers.push(entry)
      return entry.timer
    }, clearTimeout,
    send(channel, payload) {
      events.push({ channel, payload: plain(payload) })
      if (channel === 'agent:confirm') queueMicrotask(() => call('confirm:reply', { id: payload.id, allow: true }))
    },
    log: (message) => logs.push(message), allowRead: (file) => file,
    configurePricing() {}, applyProxy(url) { assert.equal(url, '', 'no real proxy configuration') },
    jobStart() {}, jobEnd() {},
    writeSession: async (record, expected) => {
      const result = await store.writeSession(record, expected)
      writes.push({ id: record.id, expected, result, record: structuredClone(record) })
      return result
    },
    taskResourceServices: new Map(), taskToolsDirty: false, pendingConfirms: new Map(),
    sessionOwners: new Map(), persistChain: Promise.resolve(), session: null, activeId: null,
    activeBusy: false, activeTurnRevision: 0, activeTitle: '', activeWorkspaceDir: '', activeProjectId: '',
    activeModelRef: null, activePinned: false, activeCreatedAt: 0, activeLastMessageAt: 0,
    activeMessageCount: 0, activeRev: 0, activeUi: [],
    mcpManager: { status: () => [], ensure: async () => {
      const building = { id: state.activeId, workspace: state.activeWorkspaceDir }
      builds.push(building)
      if (nextBuildGate) {
        const gate = nextBuildGate; nextBuildGate = null
        gate.entered.resolve(); await gate.release.promise
      }
      return [{ name: TOOL, label: 'A07 controlled commit', description: 'Isolated commit that must settle even after abort',
        replay: 'never', parameters: { type: 'object', properties: { marker: { type: 'string' } }, required: ['marker'], additionalProperties: false },
        execute: async (_id, { marker }, signal) => {
          const gate = gates.get(marker)
          assert.ok(gate, `unexpected real tool invocation ${marker}`)
          gate.signal = signal; gate.enteredAt = performance.now()
          gate.boundaryTimer = setTimeout(() => gate.boundary.resolve(), ACTIVATION_WAIT_MS + 1)
          gate.entered.resolve()
          // Unknown external write tools use the real non-racing WRITE contract.
          // Deliberately ignore abort here: an already executing commit must settle.
          await gate.release.promise
          await fs.writeFile(gate.artifact, marker, { flag: 'wx' })
          gate.finished = true
          gate.finishedAt = performance.now()
          return { content: [{ type: 'text', text: `${marker}_COMMITTED` }], details: {} }
        } }]
    } }
  }
  const call = (channel, ...args) => {
    assert.ok(registered.has(channel), `missing actual IPC ${channel}`)
    return registered.get(channel)(null, ...args)
  }
  vm.createContext(state); vm.runInContext(code, state, { filename: 'actual-main-A07-ipc-race.js' })
  state.lifecycle = new SessionLifecycle((...args) => state.rebuildSession(...args))
  const actualFlushPendingConfig = state.flushPendingConfig
  state.flushPendingConfig = (...args) => {
    const promise = actualFlushPendingConfig(...args)
    configFlushes.push(promise)
    return promise
  }
  state.registerIpc()
  const flush = async () => {
    if (state.session) sessions.add(state.session)
    await Promise.all([...sessions].map((session) => session.runPersistChain))
    await state.persistChain
    for (const write of writes) assert.equal(write.result.ok, true, `unexpected revision rejection for ${write.id} at ${write.expected}`)
    assert.ok(!logs.some((line) => /落盘失败|结算失败|刷新任务能力失败/.test(line)), logs.join('\n'))
  }
  const start = (slot, marker) => {
    assert.ok(slot === 'A' || slot === 'B')
    const gate = { entered: deferred(), release: deferred(), boundary: deferred(), finished: false,
      marker, sessionId: state.activeId, artifact: path.join(state.activeWorkspaceDir, `${marker}.txt`) }
    gates.set(marker, gate)
    let settled = false
    const sending = call('chat:send', { text: marker }).then((result) => { settled = true; return result })
    pending.push(sending)
    return Object.assign(gate, { sending, isSettled: () => settled })
  }
  fake.requests = []; fake.queue = []
  fake.responder = (prompt, context) => {
    const toolResult = context.messages.findLast((message) => message.role === 'toolResult' && message.toolName === TOOL)
    if (toolResult && JSON.stringify(toolResult).includes(`${prompt}_COMMITTED`)) return { text: `${prompt}_ANSWER` }
    return { toolCalls: [{ name: TOOL, args: { marker: prompt } }] }
  }
  t.after(async () => {
    for (const gate of buildGates) gate.release.resolve()
    for (const gate of gates.values()) { gate.release.resolve(); clearTimeout(gate.boundaryTimer) }
    try {
      await bounded(Promise.allSettled(pending), 'fixture cleanup')
      await bounded(Promise.allSettled(configFlushes), 'config cleanup')
      await Promise.all([...sessions].map((session) => session.runPersistChain))
    } finally {
      await state.persistChain
      for (const entry of timers) clearTimeout(entry.timer)
      fake.responder = null
    }
  })
  await call('sessions:activate', a.id)
  const inspectActive = () => plain({ id: state.activeId, title: state.activeTitle, workspace: state.activeWorkspaceDir,
    projectId: state.activeProjectId, model: state.activeModelRef, rev: state.activeRev, ui: state.activeUi,
    busy: state.activeBusy, pinned: state.activePinned })
  const buildGate = () => {
    const gate = { entered: deferred(), release: deferred() }
    nextBuildGate = gate
    buildGates.push(gate)
    return gate
  }
  return { a, b, call, state, events, logs, timers, writes, builds, configFlushes, start, flush, inspectActive, buildGate }
}

async function enter(h, gate) {
  await bounded(gate.entered.promise, 'tool entered actual execute')
  // Exercise the real UI-save IPC while this page is still active, just as the
  // renderer supplies its tool row. Late transcript writes must retain its owner.
  await h.call('sessions:save', { ui: uiFromTranscript(h.state.session.messages) })
  await h.flush()
  assert.equal(h.state.activeBusy, true)
  assert.equal(h.state.session.inspect().isStreaming, true)
  assert.equal(gate.isSettled(), false)
  assert.equal(gate.finished, false)
  assert.ok(h.events.some(({ channel, payload }) => channel === 'agent:confirm' && payload.name === TOOL), 'actual approval IPC must be crossed')
}
async function crossBoundary(gate) {
  await bounded(gate.boundary.promise, 'real 1500ms tool boundary')
  assert.ok(performance.now() - gate.enteredAt >= ACTIVATION_WAIT_MS, 'gate must outlast the real activation wait')
  assert.equal(gate.finished, false)
  assert.equal(gate.isSettled(), false)
}
async function finish(h, gate) {
  const eventStart = h.events.length
  gate.release.resolve()
  assert.equal((await bounded(gate.sending, 'chat IPC completion')).ok, true)
  await h.flush()
  assert.equal(await fs.readFile(gate.artifact, 'utf8'), gate.marker)
  const events = h.events.slice(eventStart).filter((event) => event.channel === 'agent:event')
  const toolEnd = events.find(({ payload }) => payload.type === 'tool_end' && payload.preview.includes(`${gate.marker}_COMMITTED`))
  assert.ok(toolEnd, 'real tool completion must be emitted to UI')
  assert.equal(toolEnd.payload.sessionId, gate.sessionId, 'tool UI event must retain its original owner')
  assert.ok(events.some(({ payload }) => payload.type === 'done' && payload.sessionId === gate.sessionId), 'done UI event must retain its original owner')
}
function assertRecord(h, disk, fixture, foreign) {
  assert.equal(disk.id, fixture.id)
  for (const key of ['title', 'projectId', 'workspaceDir', 'model', 'pinned', 'createdAt']) assert.deepEqual(disk[key], fixture[key], `${fixture.id}: ${key}`)
  assert.doesNotMatch(JSON.stringify(disk.messages), new RegExp(foreign))
  assert.doesNotMatch(JSON.stringify(disk.ui), new RegExp(foreign))
  assert.ok(disk.runtimeState.disabledTools.includes('academic_save_document'))
  assert.equal(disk.messageCount, disk.ui.length)
  assert.equal(h.state.sessionOwners.get(disk.id).rev, disk.rev)
}
function assertWriteRevisions(h, id, initialRev) {
  const writes = h.writes.filter((write) => write.id === id)
  assert.ok(writes.length > 0, `${id}: must exercise actual writes`)
  writes.forEach((write, index) => {
    assert.equal(write.expected, initialRev + index, `${id}: expected revision is owner-local`)
    assert.equal(write.result.rev, initialRev + index + 1)
  })
}
async function assertReopen(h, id) {
  const before = await rawSession(id), record = await store.readSession(id)
  assert.ok(record, 'reopening must resolve authoritative history, including Pi metadata-only side records')
  const snapshot = await h.call('sessions:activate', id)
  // Compare both projections using the same JSON representation; optional undefined
  // properties are omitted on disk, while SDK-derived in-memory rows retain them.
  assert.deepEqual(plain(snapshot.ui), plain(record.ui))
  if (record.backend === 'pi-session-manager') {
    assert.deepEqual(record.ui, plain(record.ui), 'Pi projection is JSON-normalized before reopening')
    const sdk = await createPiSessionStore({ dataDir: data }).readSnapshot(id)
    const expected = plain(uiFromTranscript(sdk.uiMessages))
    assert.deepEqual(record.ui.map(({ id, entryId, role, content }) => ({ id, entryId, role, content })),
      expected.map(({ id, entryId, role, content }) => ({ id, entryId, role, content })))
    assert.equal(new Set(record.ui.map((row) => row.entryId)).size, record.ui.length)
  }
  assert.deepEqual(nonSystem(h.state.session.messages), nonSystem(record.messages))
  assert.deepEqual(plain(snapshot.model), record.model)
  assert.equal(h.state.activeRev, record.rev)
  assert.equal(await rawSession(id), before, 'reopening must not rewrite authoritative history')
}
async function persistentFiles(directory = data, prefix = '') {
  const result = {}
  for (const entry of (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(directory, entry.name), key = prefix + entry.name
    if (entry.isDirectory()) Object.assign(result, await persistentFiles(file, key + '/'))
    else result[key] = (await fs.readFile(file)).toString('base64')
  }
  return result
}

test('A07 switch IPC crosses actual 1500ms wait with A commit blocked; late A cannot alter busy B model/UI/rev', { timeout: 15000 }, async (t) => {
  const h = await harness(t, 'switch')
  const aSession = h.state.session, aGate = h.start('A', 'switch-A_LATE')
  await enter(h, aGate)
  const beforeB = await rawSession(h.b.id), timerCount = h.timers.length
  const switching = h.call('sessions:activate', h.b.id)
  await until(() => h.timers.length > timerCount, { label: 'actual activation timer armed' })
  const timer = h.timers.slice(timerCount).find((entry) => entry.delay === ACTIVATION_WAIT_MS)
  assert.ok(timer)
  assert.equal(h.state.activeId, h.a.id)
  assert.equal(aGate.signal.aborted, true)
  assert.equal(await rawSession(h.b.id), beforeB)
  await bounded(switching, 'actual switch after timeout')
  assert.ok(timer.firedAt !== null && timer.firedAt - timer.armedAt >= ACTIVATION_WAIT_MS - 5)
  await crossBoundary(aGate)
  assert.equal(aSession.inspect().isStreaming, true, 'old real ChatSession must still be executing after the switch')
  assert.equal(h.state.activeId, h.b.id)
  assert.equal(h.state.session.cfg.llm.model, h.b.model.modelId)
  const bGate = h.start('B', 'switch-B_RUNNING')
  await enter(h, bGate)
  assert.match(seenText(fake.requests.at(-1)), /switch-B_SEED/)
  assert.doesNotMatch(seenText(fake.requests.at(-1)), /switch-A/)
  const bBytes = await rawSession(h.b.id), bActive = h.inspectActive(), bSession = h.state.session
  const eventStart = h.events.length
  await finish(h, aGate)
  assert.equal(h.state.session, bSession)
  assert.deepEqual(h.inspectActive(), bActive, 'late A must preserve B live model/UI/rev/busy')
  assert.equal(await rawSession(h.b.id), bBytes, 'late A must leave the entire B file byte-for-byte unchanged')
  const aDisk = await store.readSession(h.a.id)
  assertRecord(h, aDisk, h.a, 'switch-B')
  assert.match(JSON.stringify(aDisk.messages), /switch-A_LATE_COMMITTED/)
  assert.match(JSON.stringify(aDisk.ui), /switch-A_LATE/)
  assert.ok(aDisk.ui.some((row) => row.tools.some((tool) => tool.name === TOOL)))
  assert.ok(h.events.slice(eventStart).filter((event) => event.channel === 'agent:event').every((event) => event.payload.sessionId === h.a.id))
  const aBytes = await rawSession(h.a.id)
  await finish(h, bGate)
  assert.equal(await rawSession(h.a.id), aBytes)
  assertRecord(h, await store.readSession(h.b.id), h.b, 'switch-A')
  assertWriteRevisions(h, h.a.id, 1); assertWriteRevisions(h, h.b.id, 1)
  await assertReopen(h, h.a.id); await assertReopen(h, h.b.id)
  t.diagnostic(`sessions:activate: real timer fired; A gate held ${Math.round(aGate.finishedAt - aGate.enteredAt)}ms; A/B files, UI, model and sequential owner revisions verified`)
})

test('A07 new IPC initializes independent B revision/busy state while A commit remains gated beyond 1500ms', { timeout: 15000 }, async (t) => {
  const h = await harness(t, 'new')
  const aGate = h.start('A', 'new-A_LATE')
  await enter(h, aGate)
  const untouchedB = await rawSession(h.b.id), aRev = h.state.activeRev
  assert.ok(aRev > 0)
  const created = await h.call('sessions:new', { workspaceDir: h.b.workspaceDir })
  assert.notEqual(created.id, h.a.id)
  assert.equal((await h.call('sessions:active')).id, created.id)
  assert.equal(await store.readSession(created.id), null, 'empty B remains unpersisted')
  assert.equal(h.state.activeRev, 0, 'new owner must not inherit A revision')
  assert.equal(h.state.activeBusy, false, 'new owner must not inherit A running flag')
  assert.equal(h.state.activeModelRef, null)
  assert.equal(h.state.session.cfg.llm.model, h.b.model.modelId)
  const bGate = h.start('B', 'new-B_RUNNING')
  await enter(h, bGate)
  await crossBoundary(aGate)
  const bBytes = await rawSession(created.id), active = h.inspectActive()
  assert.doesNotMatch(bBytes, /new-A/)
  assert.match(seenText(fake.requests.at(-1)), /new-B_RUNNING/)
  assert.doesNotMatch(seenText(fake.requests.at(-1)), /new-A/)
  await finish(h, aGate)
  assert.deepEqual(h.inspectActive(), active)
  assert.equal(await rawSession(created.id), bBytes)
  assert.equal(await rawSession(h.b.id), untouchedB)
  const aDisk = await store.readSession(h.a.id)
  assertRecord(h, aDisk, h.a, 'new-B')
  assert.match(JSON.stringify(aDisk.messages), /new-A_LATE_COMMITTED/)
  assert.match(JSON.stringify(aDisk.ui), /new-A_LATE/)
  const aBytes = await rawSession(h.a.id)
  await finish(h, bGate)
  assert.equal(await rawSession(h.a.id), aBytes)
  const bDisk = await store.readSession(created.id)
  assert.doesNotMatch(JSON.stringify([bDisk.messages, bDisk.ui]), /new-A/)
  assert.match(JSON.stringify(bDisk.messages), /new-B_RUNNING_COMMITTED/)
  assert.equal(bDisk.model, null)
  assert.equal(bDisk.workspaceDir, h.b.workspaceDir)
  assertWriteRevisions(h, h.a.id, 1); assertWriteRevisions(h, created.id, 0)
  await assertReopen(h, h.a.id); await assertReopen(h, created.id)
  t.diagnostic('sessions:new: real IPC creates B while A is blocked; B starts at rev=0, accepts a turn, and remains unchanged by late A')
})

test('A07 fork IPC rejects running A after 1500ms; all session files and live model/UI/rev remain unchanged', { timeout: 15000 }, async (t) => {
  const h = await harness(t, 'fork')
  const aGate = h.start('A', 'fork-A_RUNNING')
  await enter(h, aGate); await crossBoundary(aGate)
  await h.flush()
  const files = await persistentFiles(), bBytes = await rawSession(h.b.id), active = h.inspectActive(), messages = nonSystem(h.state.session.messages)
  const session = h.state.session, owners = plain([...h.state.sessionOwners]), writes = h.writes.length, builds = h.builds.length
  await assert.rejects(h.call('sessions:fork', { sourceSessionId: h.a.id, userCount: 1, userTurnIndex: 0 }), /任务运行或历史提交中，不能分叉/)
  assert.deepEqual(await persistentFiles(), files, 'rejected IPC must not touch any persisted session/task/config/backup file')
  assert.deepEqual(h.inspectActive(), active)
  assert.deepEqual(nonSystem(h.state.session.messages), messages)
  assert.equal(h.state.session, session)
  assert.deepEqual(plain([...h.state.sessionOwners]), owners)
  assert.equal(h.writes.length, writes); assert.equal(h.builds.length, builds)
  assert.equal(aGate.isSettled(), false)
  await finish(h, aGate)
  assert.equal(await rawSession(h.b.id), bBytes)
  assertRecord(h, await store.readSession(h.a.id), h.a, 'fork-B')
  await assertReopen(h, h.a.id)
  t.diagnostic('sessions:fork: actual busy guard rejects; every data-root file including tasks/config/backups is byte-identical; no branch, write or build occurs')
})

test('A07 fork after real abort IPC crosses 1500ms with A commit blocked; branch B retains its own model/UI/rev', { timeout: 15000 }, async (t) => {
  const h = await harness(t, 'fork-stopped')
  const aSession = h.state.session, aGate = h.start('A', 'fork-stopped-A_LATE')
  await enter(h, aGate)
  assert.equal(await h.call('chat:abort'), true)
  assert.equal(h.state.activeBusy, false)
  assert.equal(aSession.inspect().isStreaming, true, 'stop IPC does not settle an in-flight commit')
  assert.equal(aGate.signal.aborted, true)
  const unchanged = await rawSession(h.b.id), timerCount = h.timers.length
  const node = h.state.activeUi.find((row) => row.role === 'user')
  const forked = await bounded(h.call('sessions:fork', { sourceSessionId: h.a.id, userCount: 1,
    userTurnIndex: 0, parentMessageId: node.id, title: 'Independent stopped branch' }), 'actual stopped fork activation')
  const timer = h.timers.slice(timerCount).find((entry) => entry.delay === ACTIVATION_WAIT_MS)
  assert.ok(timer?.firedAt !== null && timer?.firedAt !== undefined, 'fork must traverse the actual activation timeout')
  await crossBoundary(aGate)
  assert.equal(aSession.inspect().isStreaming, true)
  assert.equal(h.state.activeId, forked.id)
  assert.deepEqual(plain(forked.model), h.a.model)
  assert.equal(forked.workspaceDir, h.a.workspaceDir)
  assert.equal(forked.projectId, h.a.projectId)
  const branch = await store.readSession(forked.id)
  assert.equal(branch.parentId, h.a.id)
  assert.equal(branch.branchAt.parentMessageId, node.id)
  assert.equal(branch.rev, 1)
  assert.doesNotMatch(JSON.stringify([branch.messages, branch.ui]), /fork-stopped-A_LATE/)
  const bGate = h.start('B', 'fork-stopped-B_RUNNING')
  await enter(h, bGate)
  const request = seenText(fake.requests.at(-1))
  assert.match(request, /fork-stopped-A_SEED/)
  assert.match(request, /fork-stopped-B_RUNNING/)
  assert.doesNotMatch(request, /fork-stopped-A_LATE/)
  const bytes = await rawSession(forked.id), active = h.inspectActive(), session = h.state.session
  await finish(h, aGate)
  assert.equal(h.state.session, session)
  assert.deepEqual(h.inspectActive(), active)
  assert.equal(await rawSession(forked.id), bytes)
  assert.equal(await rawSession(h.b.id), unchanged)
  const aDisk = await store.readSession(h.a.id)
  assertRecord(h, aDisk, h.a, 'fork-stopped-B_RUNNING')
  assert.match(JSON.stringify(aDisk.messages), /fork-stopped-A_LATE_COMMITTED/)
  const aBytes = await rawSession(h.a.id)
  await finish(h, bGate)
  assert.equal(await rawSession(h.a.id), aBytes)
  const bDisk = await store.readSession(forked.id)
  assert.doesNotMatch(JSON.stringify([bDisk.messages, bDisk.ui]), /fork-stopped-A_LATE/)
  assert.match(JSON.stringify(bDisk.messages), /fork-stopped-B_RUNNING_COMMITTED/)
  assert.equal(bDisk.parentId, h.a.id)
  assert.deepEqual(bDisk.model, h.a.model)
  assertWriteRevisions(h, h.a.id, 1)
  assertWriteRevisions(h, forked.id, 0)
  await assertReopen(h, h.a.id); await assertReopen(h, forked.id)
  t.diagnostic('chat:abort -> sessions:fork -> actual activation timeout: reachable branch excludes pending A tool; late committed A cannot change busy branch B')
})

test('A07 config save IPC defers past 1500ms and actually rebuilds A with committed history/runtime; B file stays unchanged', { timeout: 15000 }, async (t) => {
  const h = await harness(t, 'config')
  const original = h.state.session, bBytes = await rawSession(h.b.id)
  const aGate = h.start('A', 'config-A_RUNNING')
  await enter(h, aGate)
  const before = await rawSession(h.a.id), builds = h.builds.length
  const saved = await h.call('config:save', { runtime: { maxTurns: 21 } })
  assert.equal(saved.runtime.maxTurns, 21)
  assert.equal(JSON.parse(await fs.readFile(config.configPath(), 'utf8')).runtime.maxTurns, 21)
  await crossBoundary(aGate)
  assert.equal(h.state.session, original)
  assert.equal(h.builds.length, builds)
  assert.ok(h.state.lifecycle.pendingConfig)
  assert.equal(await rawSession(h.a.id), before)
  assert.equal(await rawSession(h.b.id), bBytes)
  await finish(h, aGate)
  await until(() => h.state.session !== original && !h.state.lifecycle.pendingConfig, { label: 'actual deferred config rebuild adopted' })
  await h.flush()
  assert.equal(h.builds.length, builds + 1)
  assert.ok(h.state.session instanceof ChatSession)
  assert.equal(h.state.activeId, h.a.id)
  assert.equal(h.state.session.cfg.runtime.maxTurns, 21)
  assert.equal(h.state.session.cfg.llm.model, h.a.model.modelId)
  assert.ok(h.state.session.captureRuntimeState().disabledTools.includes('academic_save_document'))
  const disk = await store.readSession(h.a.id)
  assertRecord(h, disk, h.a, 'config-B')
  assert.match(JSON.stringify(disk.messages), /config-A_RUNNING_COMMITTED[\s\S]*config-A_RUNNING_ANSWER/)
  assert.deepEqual(nonSystem(h.state.session.messages), nonSystem(disk.messages))
  assert.deepEqual(plain(h.state.activeUi), disk.ui)
  assert.equal(h.state.activeRev, disk.rev)
  assert.equal(await rawSession(h.b.id), bBytes)
  assertWriteRevisions(h, h.a.id, 1)
  await assertReopen(h, h.b.id); await assertReopen(h, h.a.id)
  t.diagnostic('config:save: persisted patch is deferred with zero builds while gate is held; exactly one real rebuild adopts complete A history and runtime after release')
})

test('A07 config rebuild finishing after switch IPC cannot replace busy B or advance its UI/revision', { timeout: 15000 }, async (t) => {
  const h = await harness(t, 'rebuild-switch')
  const aGate = h.start('A', 'rebuild-switch-A_RUNNING')
  await enter(h, aGate)
  await h.call('config:save', { runtime: { maxTurns: 22 } })
  await crossBoundary(aGate)
  const rebuilding = h.buildGate()
  await finish(h, aGate)
  await bounded(rebuilding.entered.promise, 'actual pending A rebuild entered MCP composition')
  assert.ok(h.state.lifecycle.pendingConfig)
  await h.call('sessions:activate', h.b.id)
  const bSession = h.state.session, bGate = h.start('B', 'rebuild-switch-B_RUNNING')
  await enter(h, bGate)
  const active = h.inspectActive(), bBytes = await rawSession(h.b.id)
  rebuilding.release.resolve()
  await bounded(Promise.all(h.configFlushes), 'actual stale A flush returns while B is busy')
  assert.ok(h.state.lifecycle.pendingConfig, 'busy B leaves the old request deferred until its next actual flush')
  await h.flush()
  assert.equal(h.state.session, bSession)
  assert.deepEqual(h.inspectActive(), active)
  assert.equal(await rawSession(h.b.id), bBytes)
  assert.equal(h.state.session.cfg.llm.model, h.b.model.modelId)
  assert.match(seenText(fake.requests.at(-1)), /rebuild-switch-B_SEED/)
  assert.doesNotMatch(seenText(fake.requests.at(-1)), /rebuild-switch-A/)
  assertRecord(h, await store.readSession(h.a.id), h.a, 'rebuild-switch-B')
  const aBytes = await rawSession(h.a.id)
  const bBuilds = h.builds.filter((build) => build.id === h.b.id).length
  await finish(h, bGate)
  await bounded(Promise.all(h.configFlushes), 'B completion clears old A pending request')
  assert.equal(h.state.lifecycle.pendingConfig, null)
  assert.equal(h.builds.filter((build) => build.id === h.b.id).length, bBuilds, 'old A request cannot trigger an extra B rebuild')
  assert.equal(await rawSession(h.a.id), aBytes)
  assertRecord(h, await store.readSession(h.b.id), h.b, 'rebuild-switch-A')
  assertWriteRevisions(h, h.a.id, 1); assertWriteRevisions(h, h.b.id, 1)
  await assertReopen(h, h.a.id); await assertReopen(h, h.b.id)
  t.diagnostic('config:save + sessions:activate: real A rebuild is gated in composition, B starts through IPC, then late A build is discarded with B file/state byte-identical')
})
