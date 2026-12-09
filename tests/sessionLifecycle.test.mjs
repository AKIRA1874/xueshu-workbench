import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import { register } from './helpers/ts-loader.mjs'

const root = await mkdtemp(path.join(os.tmpdir(), 'heimao-session-lifecycle-'))
process.env.XUESHU_DATA_ROOT = path.join(root, 'data')
process.env.XUESHU_DATA_DIR = process.env.XUESHU_DATA_ROOT
process.env.APPDATA = path.join(root, 'appdata')
after(() => rm(root, { recursive: true, force: true }))
register()
const { SessionLifecycle } = await import('../src/main/sessionLifecycle.ts')
const { createMcpResourceTools } = await import('../src/pi/mcpResourceTools.ts')

const ref = (modelId) => ({ providerId: 'test', modelId })
function config(modelId = 'a', thinking = 'medium') {
  return {
    providers: [{ id: 'test', name: 'isolated', baseUrl: 'https://example.invalid', enabled: true,
      models: ['a', 'b', 'c'].map((id) => ({ id, kind: 'chat', enabled: true })) }],
    activeModel: ref(modelId), defaults: { chat: { ...ref(modelId), thinking } },
    runtime: { thinkingLevel: 'medium' }, workspace: { roots: [] },
    llm: { model: modelId }, permission: 'confirm', mcpServers: {}, ui: { theme: 'dark' }
  }
}
function fakeSession(messages = [{ role: 'user', content: 'original' }]) {
  return { messages, thinking: 'medium', carry: { disabledTools: ['write'] },
    setThinking(level) { this.thinking = level }, captureRuntimeState() { return this.carry } }
}
function gate() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

for (const entry of ['applyConfig', 'applyPending']) {
  for (const finishBeforeBuild of [false, true]) {
    test(`${entry}: a new turn ${finishBeforeBuild ? 'finishing' : 'starting'} during rebuild cannot lose history`, async () => {
      const prev = config(), next = config('b'), original = fakeSession()
      let busy = false, revision = 0
      const builds = [], wait = gate()
      const lifecycle = new SessionLifecycle(async (cfg, history, id, carry) => {
        builds.push({ cfg, history: [...history], id, carry })
        if (builds.length === 1) await wait.promise
        return fakeSession([...history])
      })
      const input = { prev, next, session: original, activeId: 'real-id', busy: () => busy, turnRevision: () => revision }
      if (entry === 'applyPending') {
        busy = true
        assert.equal((await lifecycle.applyConfig(input)).action, 'deferred')
        busy = false
      }
      const applying = entry === 'applyPending' ? lifecycle.applyPending(input) : lifecycle.applyConfig(input)
      busy = true
      revision++
      // Agent history can be replaced, not just appended in place.
      original.messages = [...original.messages, { role: 'assistant', content: 'new turn' }]
      original.carry = { disabledTools: ['write', 'execute'] }
      if (finishBeforeBuild) busy = false
      wait.resolve()
      const stale = await applying
      assert.equal(stale.action, 'deferred')
      assert.equal(stale.session, original)
      assert.equal(lifecycle.pendingConfig, next)
      if (busy) {
        assert.equal((await lifecycle.applyPending(input)).action, 'deferred')
        assert.equal(builds.length, 1)
      }
      busy = false
      const fresh = await lifecycle.applyPending(input)
      assert.equal(fresh.action, 'rebuild')
      assert.deepEqual(fresh.session.messages, original.messages)
      assert.equal(builds[1].id, 'real-id')
      assert.equal(builds[1].carry, original.carry)
      assert.equal(lifecycle.pendingConfig, null)
    })
  }
}

test('overlapping migrations retain the newest target and original baseline', async () => {
  const prev = config(), first = config('b'), latest = { ...first, ui: { theme: 'light' } }
  const original = fakeSession(), wait = gate(), builds = []
  const lifecycle = new SessionLifecycle(async (cfg, history, id) => {
    builds.push({ cfg, history, id })
    if (builds.length === 1) await wait.promise
    return { ...fakeSession(history), cfg }
  })
  await lifecycle.applyConfig({ prev, next: first, session: original, activeId: 'same', busy: true })
  const staleBuild = lifecycle.applyPending({ session: original, activeId: 'same', busy: false })
  const newest = await lifecycle.applyConfig({ prev: first, next: latest, session: original, activeId: 'same', busy: true })
  assert.equal(newest.action, 'deferred')
  wait.resolve()
  assert.equal((await staleBuild).session, original)
  assert.equal(lifecycle.pendingConfig, latest)
  const result = await lifecycle.applyPending({ session: original, activeId: 'same', busy: false })
  assert.equal(result.action, 'rebuild')
  assert.equal(result.session.cfg, latest)
})

test('late rebuild cannot overwrite a newer completed migration', async () => {
  const original = fakeSession(), prev = config(), wait = gate()
  let count = 0
  const lifecycle = new SessionLifecycle(async (cfg, history) => {
    if (++count === 1) await wait.promise
    return { ...fakeSession(history), cfg }
  })
  const first = lifecycle.applyConfig({ prev, next: config('b'), session: original, activeId: 'same', busy: false })
  const latest = config('c')
  const last = await lifecycle.applyConfig({ prev: config('b'), next: latest, session: original, activeId: 'same', busy: false })
  assert.equal(last.session.cfg, latest)
  wait.resolve()
  assert.equal((await first).session, original)
  assert.equal(lifecycle.pendingConfig, null)
})

test('failed rebuild keeps pending configuration available for retry', async () => {
  const original = fakeSession(), prev = config(), next = config('b')
  let count = 0
  const lifecycle = new SessionLifecycle(async (_cfg, history) => {
    if (++count === 1) throw new Error('isolated rebuild failure')
    return fakeSession(history)
  })
  await lifecycle.applyConfig({ prev, next, session: original, activeId: 'retry', busy: true })
  await assert.rejects(lifecycle.applyPending({ session: original, activeId: 'retry' }), /isolated rebuild failure/)
  assert.equal(lifecycle.pendingConfig, next)
  assert.equal((await lifecycle.applyPending({ session: original, activeId: 'retry' })).action, 'rebuild')
})

test('pending configuration belongs to its session, not the next active task', async () => {
  const lifecycle = new SessionLifecycle(async () => assert.fail('must not rebuild the other task'))
  await lifecycle.applyConfig({ prev: config(), next: config('b'), session: fakeSession(), activeId: 'old', busy: true })
  const other = fakeSession()
  assert.deepEqual(await lifecycle.applyPending({ session: other, activeId: 'new' }), { action: 'none', session: other })
  assert.equal(lifecycle.pendingConfig, null)
})

test('hot thinking changes wait for commit and preserve pending configuration after rejection', async () => {
  const original = fakeSession(), prev = config(), next = config('a', 'high'), wait = gate()
  let completed = false, fail = true
  original.setThinking = async (level) => { await wait.promise; if (fail) throw new Error('thinking commit rejected'); original.thinking = level }
  const lifecycle = new SessionLifecycle(async () => assert.fail('thinking should not rebuild'))
  const applying = lifecycle.applyConfig({ prev, next, session: original, activeId: 'hot', busy: false })
    .finally(() => { completed = true })
  await Promise.resolve()
  assert.equal(completed, false)
  assert.equal(lifecycle.pendingConfig, next)
  wait.resolve()
  await assert.rejects(applying, /thinking commit rejected/)
  assert.equal(lifecycle.pendingConfig, next)
  assert.equal(original.thinking, 'medium')
  fail = false
  assert.equal((await lifecycle.applyPending({ session: original, activeId: 'hot' })).action, 'hot')
  assert.equal(original.thinking, 'high')
  assert.equal(lifecycle.pendingConfig, null)
})

test('C06 permission changes take effect before a busy rebuild and remain current across queued changes', async () => {
  const original = fakeSession(), permissions = []
  original.setPermission = (mode) => permissions.push(mode)
  const lifecycle = new SessionLifecycle(async () => assert.fail('busy session cannot rebuild'))
  const prev = config(), plan = { ...prev, permission: 'plan' }
  assert.equal((await lifecycle.applyConfig({ prev, next: plan, session: original, activeId: 'policy', busy: true })).action, 'deferred')
  assert.deepEqual(permissions, ['plan'], 'pending approvals must see plan immediately')
  const latest = { ...plan, permission: 'full' }
  await lifecycle.applyConfig({ prev: plan, next: latest, session: original, activeId: 'policy', busy: true })
  assert.deepEqual(permissions, ['plan', 'full'])
  await lifecycle.applyConfig({ prev: latest, next: prev, session: original, activeId: 'policy', busy: true })
  assert.deepEqual(permissions, ['plan', 'full', 'confirm'], 'reverting to the baseline also updates the live permission')
  assert.equal(lifecycle.pendingConfig, null)
})

test('C06 a failing permission update cannot silently queue an unapplied policy', async () => {
  const original = fakeSession()
  original.setPermission = () => { throw new Error('policy update rejected') }
  const lifecycle = new SessionLifecycle(async () => assert.fail('failed policy cannot rebuild'))
  await assert.rejects(lifecycle.applyConfig({ prev: config(), next: { ...config(), permission: 'plan' },
    session: original, activeId: 'policy-fail', busy: true }), /policy update rejected/)
})

test('rebuild restores persisted settings unless the effective model or thinking selection changes', async () => {
  const calls = [], original = fakeSession(), prev = config()
  const lifecycle = new SessionLifecycle(async (...args) => { calls.push(args); return fakeSession(args[1]) })
  await lifecycle.applyConfig({ prev, next: { ...prev, permission: 'full' }, session: original, activeId: 'settings', busy: false })
  assert.equal(calls.at(-1)[4], true)
  await lifecycle.applyConfig({ prev, next: config('b'), session: original, activeId: 'settings', busy: false })
  assert.equal(calls.at(-1)[4], false)
  await lifecycle.applyConfig({ prev, next: { ...config('a', 'high'), permission: 'full' }, session: original, activeId: 'settings', busy: false })
  assert.equal(calls.at(-1)[4], false)
})

// Execute the real function/handler bodies without bootstrapping Electron or importing
// config.ts (which could inspect host paths). All IO, MCP and model calls are fakes.
const mainSource = await readFile(new URL('../src/main/index.ts', import.meta.url), 'utf8')
const configSource = await readFile(new URL('../src/main/config.ts', import.meta.url), 'utf8')
function functions(source, names) {
  const ast = ts.createSourceFile('isolated.ts', source, ts.ScriptTarget.Latest, true)
  return ast.statements.filter((node) => ts.isFunctionDeclaration(node) && names.includes(node.name?.text))
    .map((node) => node.getText(ast).replace(/^export\s+/, '')).join('\n')
}
function handlers(source, channels) {
  const ast = ts.createSourceFile('isolated.ts', source, ts.ScriptTarget.Latest, true)
  const found = []
  function visit(node) {
    if (ts.isCallExpression(node) && ['ipcMain.handle', 'runtimeIpc.handle'].includes(node.expression.getText(ast))
      && ts.isStringLiteral(node.arguments[0]) && channels.includes(node.arguments[0].text)) found.push(node.getText(ast))
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.equal(found.length, channels.length)
  return found.join('\n')
}
// Keep the real runtime-operation wrapper in this extracted harness as well;
// migration/activation locking is covered by piSessionMigrationIpc.test.mjs.
const mainAst = ts.createSourceFile('main.ts', mainSource, ts.ScriptTarget.Latest, true)
const registration = mainAst.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'registerIpc')
const runtimeRegistration = registration.body.statements.find((node) => ts.isVariableStatement(node) && node.declarationList.declarations.some((decl) => decl.name.getText(mainAst) === 'runtimeIpc'))
assert.ok(runtimeRegistration, 'actual runtime IPC guard must be present')
const harnessSource = 'let runtimeOperations = 0;\n' + runtimeRegistration.getText(mainAst) + '\n'
  + functions(configSource, ['resolveRef', 'isThinkingLevel', 'firstModelRef', 'chatRef', 'llmFor'])
  + '\n' + functions(mainSource, ['sessionConfig', 'buildSession', 'rebuildSession', 'applyConfigChange', 'flushPendingConfig', 'ensureSession', 'activateSession', 'patchOwnedSession'])
  + '\n' + handlers(mainSource, ['model:set', 'model:default', 'permission:set', 'chat:send', 'chat:continue'])
const compiled = ts.transpileModule(harnessSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
function harness(initial = config()) {
  const registered = new Map(), builds = [], patches = []
  const state = {
    cfg: initial, session: null, activeId: 'real-main-id', activeModelRef: null, activeBusy: false, taskToolsDirty: false,
    activeTurnRevision: 0, activeWorkspaceDir: '', activeRev: 0, activeTitle: '', activeProjectId: '', activePinned: false,
    historyMutation: null, persistChain: Promise.resolve(), EMPTY_REF: { providerId: '', modelId: '' },
    SessionLifecycle, createMcpResourceTools, log() {}, send() {}, withPresetMcpServers: () => [],
    path, structuredClone, sessionOwners: new Map(), dataDir: () => path.join(root, 'data'),
    taskResourcesFor: async () => ({ createAgentTools: async () => [] }),
    createPiTaskResourceLoader: async () => ({ getSkillAdvertisement: () => '' }),
    sessionOwner(id) {
      if (!state.sessionOwners.has(id)) state.sessionOwners.set(id, { id })
      return state.sessionOwners.get(id)
    },
    createAcademicStateStore: () => ({}), createAcademicTaskTools: () => [],
    refreshTaskTools: async () => {}, expandTaskInput: async (text) => text,
    mcpManager: { status: () => [], ensure: async () => [] }, readProjectRules: async () => '',
    loadConfig: async () => state.cfg, ensureDataDir: async () => {}, newSessionId: () => 'ensured-real-id',
    saveConfig: async (patch) => (state.cfg = { ...state.cfg, ...patch, defaults: { ...state.cfg.defaults, ...patch.defaults } }),
    resolveRef: undefined, modelForLlm: () => ({}), runtimeFor: () => ({}),
    patchSession: async (id, patch) => patches.push({ id, patch }),
    writeSession: async (record, expectedRev) => {
      patches.push({ id: record.id, patch: record, expectedRev })
      return { ok: true, rev: Number(expectedRev ?? 0) + 1 }
    },
    // These unit cases isolate legacy configuration lifecycle. Disk Pi assembly is covered by taskHostComposition.
    readSession: async (id) => state.record ?? { id, backend: 'legacy' }, readSessionDraft: async () => null,
    persistTranscript() {}, confirmTool() {}, jobStart() {}, jobEnd() {},
    ipcMain: { handle: (channel, handler) => registered.set(channel, handler) },
    ChatSession: class {
      constructor(cfg, callbacks, _log, history, _roots, id) {
        this.cfg = cfg; this.callbacks = callbacks; this.messages = history ?? []; this.id = id
        this.carry = { disabledTools: ['write'] }; builds.push(this)
      }
      async ready() {}
      inspect() { return { backend: 'legacy', thinkingLevel: this.thinking ?? 'medium' } }
      get backend() { return 'legacy' }
      async dispose() { this.disposed = true }
      async waitForIdle() {}
      async restoreTaskRun() {}
      adoptRuntimeState(carry) { this.carry = carry }
      captureRuntimeState() { return this.carry }
      setThinking(level) { this.thinking = level }
      setPermission(mode) { this.permission = mode }
      async prompt(text) { this.messages = [...this.messages, { role: 'user', content: text }] }
      async continueRun() {}
    }
  }
  vm.createContext(state)
  vm.runInContext(compiled, state)
  vm.runInContext('lifecycle = new SessionLifecycle(rebuildSession)', state)
  return { state, builds, patches, call: (channel, payload) => registered.get(channel)(null, payload) }
}

test('building and saving a default-following session keeps its selection null and actual id', async () => {
  const { state, call } = harness()
  state.session = await state.ensureSession()
  assert.equal(state.activeModelRef, null)
  assert.equal(state.session.id, 'ensured-real-id')
  await call('chat:send', { text: 'next' })
  assert.equal(state.activeTurnRevision, 1)
  const history = state.session.messages, carry = state.session.carry
  await call('model:default', { slot: 'chat', ref: ref('b') })
  assert.ok(state.lifecycle.pendingConfig)
  state.session.callbacks.onDone({ usage: { input: 0, output: 0 } })
  await state.flushPendingConfig()
  assert.equal(state.activeModelRef, null)
  assert.equal(state.session.cfg.llm.model, 'b')
  assert.equal(state.session.id, 'ensured-real-id')
  assert.equal(state.session.messages, history)
  assert.equal(state.session.carry, carry)
  assert.equal(state.activeBusy, false)
})

for (const busy of [false, true]) {
  test(`model setter ${busy ? 'deferred' : 'immediate'} retains id/history and persists only explicit model`, async () => {
    const { state, call, patches } = harness()
    state.session = await state.buildSession(state.cfg, [{ role: 'user', content: 'keep' }], state.activeId)
    const history = state.session.messages, carry = state.session.carry
    state.activeBusy = busy
    await call('model:set', ref('b'))
    assert.deepEqual(JSON.parse(JSON.stringify(state.activeModelRef)), ref('b'))
    assert.equal(Object.hasOwn(patches[0].patch.model, 'thinking'), false)
    assert.equal(patches[0].id, 'real-main-id')
    state.activeBusy = false
    await state.flushPendingConfig()
    assert.equal(state.session.id, 'real-main-id')
    assert.equal(state.session.messages, history)
    assert.equal(state.session.carry, carry)
    assert.equal(state.session.cfg.llm.model, 'b')
    await call('model:default', { slot: 'chat', ref: ref('c') })
    assert.equal(state.activeModelRef.modelId, 'b')
    assert.equal(state.session.cfg.llm.model, 'b')
    const prev = state.cfg
    state.cfg = { ...prev, defaults: { chat: { ...ref('c'), thinking: 'high' } } }
    await state.applyConfigChange(prev, state.cfg)
    assert.equal(state.session.thinking, 'high')
    assert.equal(Object.hasOwn(state.activeModelRef, 'thinking'), false)
  })
}

test('explicitly selecting the current default stays explicit after a default change', async () => {
  const { state, call } = harness()
  state.session = await state.buildSession(state.cfg)
  await call('model:set', ref('a'))
  await call('model:default', { slot: 'chat', ref: ref('c') })
  assert.equal(state.activeModelRef.modelId, 'a')
  assert.equal(state.session.cfg.llm.model, 'a')
})

test('activating legacy records drops inherited thinking while preserving explicit model/id/history', async () => {
  const { state } = harness(config('c', 'high'))
  const history = [{ role: 'user', content: 'restored' }]
  state.record = { id: 'restored-id', title: 'restored', createdAt: 1, messages: history,
    model: { ...ref('b'), thinking: 'low' } }
  const restored = await state.activateSession('restored-id')
  assert.equal(restored.model.modelId, 'b')
  assert.equal(Object.hasOwn(restored.model, 'thinking'), false)
  assert.equal(state.session.id, 'restored-id')
  assert.equal(state.session.messages, history)
  assert.equal(state.session.cfg.llm.model, 'b')
  assert.equal(state.session.cfg.llm.thinking, 'high')
})

test('inherited runtime thinking follows changes without persisting a fixed level', async () => {
  const cfg = config()
  delete cfg.defaults.chat.thinking
  const { state, call } = harness(cfg)
  state.session = await state.buildSession(cfg)
  await call('model:set', ref('b'))
  const prev = state.cfg
  state.cfg = { ...prev, runtime: { thinkingLevel: 'high' } }
  await state.applyConfigChange(prev, state.cfg)
  assert.equal(state.session.cfg.llm.model, 'b')
  assert.equal(state.session.cfg.llm.thinking, 'high')
  assert.equal(Object.hasOwn(state.activeModelRef, 'thinking'), false)
})

test('main deferred migration observes a new round and retries with its latest history', async () => {
  const { state, call } = harness()
  state.session = await state.buildSession(state.cfg, [{ role: 'user', content: 'before' }])
  state.activeBusy = true
  await call('permission:set', 'plan')
  state.activeBusy = false
  const wait = gate(), before = state.session
  state.loadConfig = () => wait.promise
  // Admission belongs to this turn before ensureSession's first asynchronous read.
  const continuing = call('chat:continue')
  assert.equal(state.lifecycle.isAdmitted(state.activeId), true)
  await state.flushPendingConfig()
  assert.equal(state.session, before)
  assert.ok(state.lifecycle.pendingConfig)
  wait.resolve(state.cfg)
  await continuing
  assert.equal(state.activeTurnRevision, 1)
  state.session.messages = [...state.session.messages, { role: 'assistant', content: 'continued' }]
  state.activeBusy = false
  await state.flushPendingConfig()
  assert.notEqual(state.session, before)
  assert.equal(state.session.id, 'real-main-id')
  assert.equal(state.session.messages, before.messages)
  assert.equal(state.session.cfg.permission, 'plan')
})

test('C05 pending configuration handoff holds continue admission until replacement publication', async () => {
  const { state, call } = harness(), resumed = []
  state.ChatSession.prototype.continueRun = async function () { resumed.push(this) }
  state.session = await state.buildSession(state.cfg, [{ role: 'user', content: 'before' }])
  state.activeBusy = true
  await call('permission:set', 'plan')
  state.activeBusy = false
  const wait = gate(), entered = gate(), before = state.session
  state.mcpManager.ensure = () => { entered.resolve(); return wait.promise }
  const applying = state.flushPendingConfig()
  await entered.promise
  const continuing = call('chat:continue')
  assert.equal(state.lifecycle.isAdmitted(state.activeId), false)
  assert.equal(state.activeTurnRevision, 0)
  assert.equal(resumed.length, 0)
  wait.resolve([])
  await Promise.all([applying, continuing])
  assert.notEqual(state.session, before)
  assert.equal(before.disposed, true)
  assert.equal(state.lifecycle.pendingConfig, null)
  assert.equal(state.activeTurnRevision, 1)
  assert.deepEqual(resumed, [state.session])
  assert.equal(state.session.cfg.permission, 'plan')
})
