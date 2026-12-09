import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import { installFakeModel, until } from './helpers/fakeModel.mjs'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-shutdown-drain-'))
process.env.XUESHU_DATA_ROOT = path.join(root, 'data')
process.env.XUESHU_DATA_DIR = process.env.XUESHU_DATA_ROOT
const fake = await installFakeModel()
const { drainBeforeQuit, ShutdownDrainError, ShutdownTimeoutError } = await import('../src/main/shutdown.ts')
const { SessionLifecycle } = await import('../src/main/sessionLifecycle.ts')
const { ChatSession } = await import('../src/engine/session.ts')
const { DEFAULT_CONFIG } = await import('../src/main/config.ts')
const { createPiSessionStore } = await import('../src/main/piSessionStore.ts')
const store = await import('../src/main/store.ts')
const mainSource = await fs.readFile(new URL('../src/main/index.ts', import.meta.url), 'utf8')
const mainAst = ts.createSourceFile('main/index.ts', mainSource, ts.ScriptTarget.Latest, true)
const mainFunctions = new Map(mainAst.statements.filter(ts.isFunctionDeclaration).map((node) => [node.name?.text, node]))
const hostCode = ts.transpileModule(['registerIpc', 'beforeQuit', 'sessionOwner', 'persistTranscript', 'writeActive']
  .map((name) => mainFunctions.get(name).getText(mainAst)).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
}).outputText
const sessions = new Set()
after(async () => {
  await Promise.all([...sessions].map((runtime) => runtime.dispose()))
  await fs.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 25 })
})
function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const tick = () => new Promise((resolve) => setImmediate(resolve))
const defaults = (overrides = {}) => ({ getRuntimes: () => [], getFinalizers: () => [],
  getPersistChain: () => settled, cancelConfirms() {}, disposeMcp() {}, timeoutMs: 2000, ...overrides })

// Stable identity is part of the persistence getter contract.
const settled = Promise.resolve()

test('shutdown drains switched-out A and idle B, late finalizers and replacement persistence chains before MCP', async () => {
  const events = [], runtimeGate = deferred(), finalizerGate = deferred()
  const runtimes = new Set(), finalizers = new Set()
  let persistChain = settled
  const a = { abort() { events.push('abort-A') }, async dispose() { events.push('dispose-A'); await runtimeGate.promise; events.push('disposed-A') } }
  const b = { abort() { events.push('abort-idle-B') }, async dispose() { events.push('disposed-idle-B') } }
  runtimes.add(a); runtimes.add(b)
  const finalizer = (async () => {
    await finalizerGate.promise
    events.push('late-finalizer-A')
    persistChain = persistChain.then(() => { events.push('persist-A') })
    const extra = Promise.resolve().then(() => {
      persistChain = persistChain.then(() => { events.push('persist-late-tail') })
    })
    finalizers.add(extra)
  })()
  finalizers.add(finalizer)
  let complete = false
  const draining = drainBeforeQuit(defaults({ getRuntimes: () => runtimes, getFinalizers: () => finalizers,
    getPersistChain: () => persistChain, cancelConfirms() { events.push('cancel-all-confirms') },
    async disposeMcp() {
      assert.ok(events.includes('persist-late-tail'))
      events.push('dispose-MCP')
      persistChain = persistChain.then(() => { events.push('persist-MCP-tail') })
    } })).then((result) => { complete = true; return result })
  await until(() => events.includes('disposed-idle-B'))
  assert.ok(events.indexOf('abort-idle-B') < events.indexOf('dispose-A'), 'every retained runtime is aborted before disposal waits')
  assert.equal(complete, false)
  runtimeGate.resolve()
  await until(() => events.includes('disposed-A'))
  assert.equal(complete, false, 'idle SDKs do not imply the outer A finalizer is complete')
  finalizerGate.resolve()
  const result = await draining
  assert.deepEqual(result, { runtimeCount: 2, finalizerCount: 2 })
  assert.equal(events.at(-1), 'persist-MCP-tail')
  assert.equal(events.filter((event) => event === 'cancel-all-confirms').length, 1)
})

test('shutdown discovers a runtime and finalizer registered while another runtime is disposing', async () => {
  const gate = deferred(), runtimes = new Set(), finalizers = new Set(), events = []
  let persistChain = settled
  runtimes.add({ abort() {}, async dispose() { await gate.promise } })
  const draining = drainBeforeQuit(defaults({ getRuntimes: () => runtimes, getFinalizers: () => finalizers,
    getPersistChain: () => persistChain, disposeMcp() { events.push('MCP') } }))
  runtimes.add({ abort() { events.push('late-abort') }, dispose() { events.push('late-dispose') } })
  finalizers.add(Promise.resolve().then(() => { persistChain = persistChain.then(() => { events.push('late-persist') }) }))
  gate.resolve()
  assert.deepEqual(await draining, { runtimeCount: 2, finalizerCount: 1 })
  assert.equal(events.at(-1), 'MCP')
  assert.ok(events.includes('late-dispose') && events.includes('late-persist'))
})

test('shutdown observes every failure, still drains independent resources, and rejects swallowed host persistence errors', async () => {
  const events = [], rejected = Promise.reject(new Error('host finalizer failed'))
  void rejected.catch(() => {})
  const persist = Promise.reject(new Error('persist failed'))
  void persist.catch(() => {})
  const runtime = { abort() { throw new Error('abort failed') }, dispose() { events.push('disposed'); throw new Error('dispose failed') } }
  const failure = await drainBeforeQuit(defaults({
    getRuntimes: () => [runtime],
    getFinalizers: () => [rejected], getPersistChain: () => persist,
    cancelConfirms() { throw new Error('confirmation close failed') },
    disposeMcp() { events.push('MCP'); throw new Error('MCP failed') },
    getFailures: () => [new Error('previously swallowed host write failed')],
  })).then(() => assert.fail('failed drain must never authorize quitting'), (error) => error)
  assert.ok(failure instanceof ShutdownDrainError)
  assert.equal(failure.code, 'SHUTDOWN_DRAIN_FAILED')
  assert.deepEqual(events, ['disposed', 'MCP'])
  const messages = failure.failures.map(({ error }) => error.message)
  for (const expected of ['abort failed', 'dispose failed', 'host finalizer failed', 'persist failed', 'confirmation close failed', 'MCP failed', 'previously swallowed host write failed']) assert.ok(messages.includes(expected), expected)
})

test('shutdown timeout is an explicit failure with pending stages and an observed late completion, never success', async () => {
  const gate = deferred(), events = []
  let persistChain = settled
  const finalizer = gate.promise.then(() => {
    persistChain = persistChain.then(() => { events.push('durable-late-write') })
  })
  const runtime = { abort() { events.push('abort') }, async dispose() { await gate.promise; events.push('disposed') } }
  const error = await drainBeforeQuit(defaults({ timeoutMs: 20, getRuntimes: () => [runtime],
    getFinalizers: () => [finalizer], getPersistChain: () => persistChain,
    disposeMcp() { events.push('MCP') } })).then(() => assert.fail('deadline cannot count as successful drain'), (failure) => failure)
  assert.ok(error instanceof ShutdownTimeoutError)
  assert.equal(error.code, 'SHUTDOWN_TIMEOUT')
  assert.ok(error.pending.some((stage) => stage.includes('会话')))
  assert.ok(error.pending.some((stage) => stage.includes('宿主收尾')))
  assert.ok(!events.includes('MCP'))
  gate.resolve()
  assert.deepEqual(await error.completion, { runtimeCount: 1, finalizerCount: 1 })
  assert.ok(events.indexOf('durable-late-write') < events.indexOf('MCP'))
  const count = events.length
  await tick()
  assert.equal(events.length, count, 'successful completion has no remaining late writes')
})

test('shutdown late failure remains observable after timeout and MCP waits for blocked persistence', async () => {
  const gate = deferred(), events = []
  const chain = gate.promise.then(() => { throw new Error('late disk failure') })
  const error = await drainBeforeQuit(defaults({ timeoutMs: 20, getPersistChain: () => chain,
    disposeMcp() { events.push('MCP') } })).catch((failure) => failure)
  assert.ok(error instanceof ShutdownTimeoutError)
  assert.deepEqual(error.pending, ['持久化链'])
  assert.deepEqual(events, [])
  gate.resolve()
  await assert.rejects(error.completion, (failure) => failure instanceof ShutdownDrainError && failure.failures.some(({ error }) => error.message === 'late disk failure'))
  assert.deepEqual(events, ['MCP'])
})

let sequence = 0
async function realRuntime({ name, tools = [], onConfirm = async () => true } = {}) {
  const workspace = path.join(root, `${name}-${++sequence}`)
  await fs.mkdir(workspace)
  const store = createPiSessionStore({ dataDir: path.join(workspace, 'store') })
  const handle = await store.create(name, workspace)
  let writerChain = settled, persistChain = settled
  const projection = path.join(workspace, 'projection.json')
  const persist = (messages, stage) => {
    const saved = structuredClone(messages)
    const job = persistChain.then(() => fs.writeFile(projection, JSON.stringify({ stage, messages: saved })))
    persistChain = job
    return job
  }
  const callbacks = { onDelta() {}, onToolStart() {}, onToolEnd() {}, onDone() {}, onConfirm,
    onTranscript: (messages) => persist(messages, 'message-end') }
  const runtime = new ChatSession({ ...structuredClone(DEFAULT_CONFIG), permission: onConfirm === undefined ? 'full' : 'confirm',
    workspace: { roots: [workspace], defaultRoot: workspace },
    runtime: { ...DEFAULT_CONFIG.runtime, telemetry: false, maxTurns: 20, tokenBudget: 1_000_000 } },
    callbacks, () => {}, [], [workspace], name, tools, '', '', {
      sessionManager: handle.manager,
      withWriter(operation) {
        const job = writerChain.then(() => handle.withWriter(operation))
        writerChain = job.catch(() => {})
        return job
      }, flush: async () => { await writerChain }, close: () => handle.close(),
    })
  sessions.add(runtime)
  await runtime.ready()
  runtime.high.setAutoCompactionEnabled(false)
  runtime.high.setAutoRetryEnabled(false)
  return { runtime, handle, store, projection, persist, getPersistChain: () => persistChain }
}

test('shutdown real AgentSession drains A late tool/outer finalizer while active B is idle, then verifies disk reopen', async (t) => {
  const toolGate = deferred(), finalizerGate = deferred(), entered = deferred(), events = []
  t.after(() => { toolGate.resolve(); finalizerGate.resolve() })
  const tool = { name: 'shutdown_commit_gate', label: 'Controlled isolated write', description: 'Commit an isolated receipt',
    parameters: { type: 'object', properties: {}, additionalProperties: false }, replay: 'never',
    async execute(_id, _args, signal) {
      events.push('tool-entered'); entered.resolve()
      await toolGate.promise // An already committing WRITE deliberately ignores abort.
      assert.equal(signal.aborted, true)
      events.push('tool-committed')
      return { content: [{ type: 'text', text: 'A_LATE_COMMITTED' }], details: {} }
    } }
  const a = await realRuntime({ name: 'late-A', tools: [tool] })
  const b = await realRuntime({ name: 'idle-B' })
  const runtimes = new Set([a.runtime, b.runtime]), finalizers = new Set()
  let active = a.runtime, hostPersistChain = settled
  fake.requests = []; fake.responder = null
  fake.queue = [{ toolCalls: [{ name: tool.name, args: {} }] }]
  const prompt = a.runtime.prompt('Run the isolated commit once')
  const finalizer = prompt.then(async () => {
    await finalizerGate.promise
    events.push('outer-finalizer-A')
    hostPersistChain = hostPersistChain.then(() => a.persist(a.runtime.messages, 'outer-finalizer-A'))
    await hostPersistChain
  })
  finalizers.add(finalizer)
  await entered.promise
  active = b.runtime
  assert.equal(active.inspect().isStreaming, false)
  let completed = false
  const draining = drainBeforeQuit(defaults({ getRuntimes: () => runtimes, getFinalizers: () => finalizers,
    getPersistChain: () => hostPersistChain,
    cancelConfirms() { events.push('cancel-confirms') },
    async disposeMcp() {
      const saved = JSON.parse(await fs.readFile(a.projection, 'utf8'))
      assert.equal(saved.stage, 'outer-finalizer-A')
      assert.ok(saved.messages.some((message) => message.role === 'toolResult'))
      events.push('MCP-disposed')
    } })).then((result) => { completed = true; return result })
  await until(() => a.runtime.high.agent.signal?.aborted === true || events.includes('cancel-confirms'))
  assert.equal(completed, false)
  toolGate.resolve()
  await until(() => events.includes('tool-committed'))
  await a.runtime.dispose()
  assert.equal(completed, false, 'runtime.dispose finishing must still wait for the host finalizer')
  finalizerGate.resolve()
  assert.deepEqual(await draining, { runtimeCount: 2, finalizerCount: 1 })
  assert.ok(events.indexOf('outer-finalizer-A') < events.indexOf('MCP-disposed'))
  const reopened = await a.store.open('late-A')
  const messages = reopened.readActiveMessages()
  assert.ok(messages.some((message) => message.role === 'toolResult' && message.content.some((part) => part.text === 'A_LATE_COMMITTED')))
  assert.deepEqual(JSON.parse(await fs.readFile(a.projection, 'utf8')).messages, messages)
  reopened.close()
  assert.equal(fake.requests.length, 1, 'abort cannot start another provider request')
})

test('shutdown real session cancels all pending confirmations before SDK disposal and persists the aborted turn', async () => {
  const confirmation = deferred(), asked = deferred(), events = []
  const tool = { name: 'shutdown_confirm_write', label: 'Must not execute', description: 'Blocked isolated write', replay: 'never',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() { assert.fail('shutdown must deny the pending confirmation') } }
  const a = await realRuntime({ name: 'confirm-A', tools: [tool], onConfirm() { asked.resolve(); return confirmation.promise } })
  fake.requests = []; fake.responder = null
  fake.queue = [{ toolCalls: [{ name: tool.name, args: {} }] }]
  const prompt = a.runtime.prompt('Ask before this write')
  const finalizer = prompt.then(() => a.persist(a.runtime.messages, 'confirmed-abort-finalizer'))
  await asked.promise
  await drainBeforeQuit(defaults({ getRuntimes: () => [a.runtime], getFinalizers: () => [finalizer],
    getPersistChain: a.getPersistChain,
    cancelConfirms() { events.push('cancel-confirm'); confirmation.resolve(false) },
    disposeMcp() { events.push('dispose-MCP') } }))
  assert.deepEqual(events, ['cancel-confirm', 'dispose-MCP'])
  assert.equal(JSON.parse(await fs.readFile(a.projection, 'utf8')).stage, 'confirmed-abort-finalizer')
  assert.equal(fake.requests.length, 1)
})

function actualHost({ runtime = null, timeoutMs = 2000, overrides = {}, domains = {} } = {}) {
  const registered = new Map(), events = [], errors = [], logs = [], jobs = new Map()
  const state = {
    Promise, Map, Set, Object, Array, String, Number, Date, Math, Reflect, Symbol, structuredClone,
    setTimeout, clearTimeout, ChatSession, ShutdownTimeoutError,
    drainBeforeQuit: (options) => drainBeforeQuit({ ...options, timeoutMs }),
    console: { error: (...args) => errors.push(args) },
    ipcMain: { handle(channel, handler) { assert.ok(!registered.has(channel), channel); registered.set(channel, handler) }, on() {} },
    ...Object.fromEntries(['TaskCapability', 'Knowledge', 'Workbench', 'Runtime', 'Media', 'Maintenance']
      .map((name) => [`register${name}Ipc`, domains[name] ?? (() => {})])),
    registerDocumentIpc(deps) { domains.Document?.(deps); return { async flush() { events.push('document-flush') } } },
    dialog: { showErrorBox: (title, message) => errors.push({ title, message }) }, shell: {}, mainWindow: null,
    send: (channel, payload) => events.push({ channel, payload }), log: (line) => logs.push(line),
    allowRead: (file) => file, allowedReads: new Set(), dataDir: () => process.env.XUESHU_DATA_ROOT,
    applyConfigChange() {}, quitApproved: false, shutdownAttempt: null, ipcShutdown: undefined,
    lifecycle: new SessionLifecycle(async () => assert.fail('shutdown fixture must not rebuild a runtime')),
    taskToolsDirty: false, refreshTaskTools: async () => {},
    flushPendingConfig: async () => {},
    session: runtime, activeId: runtime?.sessionId ?? 'actual-shutdown', activeBusy: false, activeTurnRevision: 0,
    activeTitle: 'shutdown isolated task', activeWorkspaceDir: root, activeProjectId: '', activeModelRef: null,
    activePinned: false, activeCreatedAt: 1, activeLastMessageAt: 1, activeMessageCount: 0,
    activeRev: 0, activeUi: [], sessionOwners: new Map(), persistChain: settled,
    uiConsistentWith: (_ui, messages) => structuredClone(messages), writeSession: store.writeSession,
    ensureSession: async () => state.session, expandTaskInput: async (text) => text,
    cancelConfirms: () => events.push('cancel-confirms'),
    listActiveJobs: () => [...jobs].map(([id]) => ({ id })),
    abortActiveJob(id) { events.push(`abort-job:${id}`); jobs.get(id)?.(); return true },
    jobStart(info, abort) { jobs.set(info.id, abort) }, jobEnd(id) { jobs.delete(id) },
    mcpManager: { async ensure(entries) { assert.deepEqual(Object.keys(entries), []); events.push('MCP-close'); return [] } },
    ...overrides
  }
  const quit = () => {
    const event = { prevented: false, preventDefault() { this.prevented = true } }
    state.beforeQuit(event)
    return event
  }
  state.app = { quits: 0, quit() { this.quits++; events.push('app-quit'); assert.equal(quit().prevented, false) } }
  vm.createContext(state); vm.runInContext(hostCode, state)
  state.ipcShutdown = state.registerIpc()
  return { state, quit, events, errors, logs, jobs, registered,
    call: (channel, ...args) => registered.get(channel)(null, ...args) }
}

test('C05/H04 actual beforeQuit drains switched-out real A, idle B, IPC projection and disk readback before MCP/document flush', async (t) => {
  const gate = deferred(), entered = deferred(), finalWrite = deferred(), writeEntered = deferred()
  t.after(() => { gate.resolve(); finalWrite.resolve() })
  const tool = { name: 'actual_shutdown_commit', label: 'isolated commit', description: 'isolated controlled commit', replay: 'never',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() { entered.resolve(); await gate.promise; return { content: [{ type: 'text', text: 'ACTUAL_QUIT_COMMITTED' }] } } }
  const a = await realRuntime({ name: 'actual-A', tools: [tool] }), b = await realRuntime({ name: 'actual-idle-B' })
  const h = actualHost({ runtime: a.runtime, overrides: {
    writeSession: async (...args) => { writeEntered.resolve(); await finalWrite.promise; return store.writeSession(...args) }
  } })
  fake.requests = []; fake.responder = null; fake.queue = [{ toolCalls: [{ name: tool.name, args: {} }] }]
  const sending = h.call('chat:send', { text: 'Commit once in isolated storage' })
  assert.equal(await Promise.race([entered.promise, sending]), undefined, 'send must reach the controlled tool before settling')
  assert.equal(h.state.lifecycle.isAdmitted(a.runtime.sessionId), true, 'the in-flight turn keeps its original session admission')
  h.state.session = b.runtime; h.state.activeId = b.runtime.sessionId; h.state.activeBusy = false
  assert.ok(ChatSession.getLiveInstances().includes(a.runtime))
  assert.ok(ChatSession.getLiveInstances().includes(b.runtime))
  assert.equal(h.quit().prevented, true)
  assert.equal(h.quit().prevented, true, 'second quit cannot bypass a pending drain')
  await assert.rejects(h.call('chat:send', { text: 'must never run' }), /停止接收新请求/)
  gate.resolve(); await writeEntered.promise
  assert.equal(h.state.app.quits, 0)
  assert.ok(!h.events.includes('MCP-close'), 'SDK settlement still leaves the IPC final projection pending')
  finalWrite.resolve()
  assert.equal((await sending).ok, true)
  assert.equal(h.state.lifecycle.isAdmitted(a.runtime.sessionId), false, 'shutdown observes the released turn admission')
  await until(() => h.state.app.quits === 1)
  assert.deepEqual(h.events.filter((event) => typeof event === 'string').slice(-3), ['MCP-close', 'document-flush', 'app-quit'])
  const saved = await store.readSession(a.runtime.sessionId)
  assert.deepEqual(saved.messages, JSON.parse(JSON.stringify(a.runtime.messages)))
  assert.ok(saved.messages.some((message) => message.role === 'toolResult'))
  assert.ok(!ChatSession.getLiveInstances().includes(a.runtime) && !ChatSession.getLiveInstances().includes(b.runtime))
  assert.equal(fake.requests.length, 1)
  assert.deepEqual(h.errors, [])
})

test('C05 actual IPC wrapper retains domain Promise and synchronous first-await exclusion, and freezes all admissions', async () => {
  const gate = deferred(), entered = [], h = actualHost({ domains: {
    Knowledge: ({ ipc }) => ipc.handle('domain:pending', async () => { entered.push('entered-synchronously'); await gate.promise; entered.push('finished') })
  } })
  const pending = h.call('domain:pending')
  assert.deepEqual(entered, ['entered-synchronously'])
  assert.equal(h.state.ipcShutdown.getFinalizers().length, 1)
  assert.equal(h.quit().prevented, true)
  await assert.rejects(h.call('domain:pending'), /停止接收新请求/)
  assert.equal(h.state.app.quits, 0)
  gate.resolve(); await pending
  await until(() => h.state.app.quits === 1)
  assert.deepEqual(entered, ['entered-synchronously', 'finished'])
})

test('C05 actual beforeQuit timeout keeps second quit blocked, observes completion, and permits only an explicit successful retry', async () => {
  const gate = deferred(), h = actualHost({ timeoutMs: 20, domains: {
    Media: ({ ipc }) => ipc.handle('domain:deadline', () => gate.promise)
  } })
  const pending = h.call('domain:deadline')
  h.quit()
  await until(() => h.errors.some((entry) => entry.title === '退出收尾未完成'))
  assert.equal(h.quit().prevented, true)
  assert.equal(h.state.app.quits, 0)
  assert.ok(h.state.shutdownAttempt)
  gate.resolve(); await pending
  await until(() => h.state.shutdownAttempt === null)
  assert.equal(h.state.app.quits, 0, 'late completion of a timed out attempt cannot authorize automatic exit')
  assert.equal(h.quit().prevented, true)
  await until(() => h.state.app.quits === 1)
})

test('C05 actual persistence tail failure is visible despite a fulfilled queue tail; a successful replacement write enables retry', async () => {
  const h = actualHost({ overrides: { writeSession: async () => { throw new Error('injected disk unavailable') } } })
  await assert.rejects(h.state.persistTranscript([{ role: 'user', content: 'durable' }], 'failure-owner'), /disk unavailable/)
  await h.state.persistChain
  h.quit()
  await until(() => h.state.shutdownAttempt === null)
  assert.equal(h.state.app.quits, 0)
  assert.ok(h.errors.some((entry) => entry.title === '退出收尾未完成'))
  h.state.writeSession = store.writeSession
  await h.state.persistTranscript([{ role: 'user', content: 'recovered durable' }], 'failure-owner')
  h.quit()
  await until(() => h.state.app.quits === 1)
  assert.equal((await store.readSession('failure-owner')).messages[0].content, 'recovered durable')
})

test('C05 real runtime stays registered after failed disposal, retries the barrier, and rejects post-disposal turns without requests', async () => {
  const a = await realRuntime({ name: 'dispose-retry' })
  const flush = a.runtime.integration.flush
  let failures = 1
  a.runtime.integration.flush = async () => { if (failures--) throw new Error('transient flush failure'); await flush() }
  const h = actualHost({ runtime: a.runtime })
  h.quit()
  await until(() => h.state.shutdownAttempt === null)
  assert.equal(h.state.app.quits, 0)
  assert.ok(ChatSession.getLiveInstances().includes(a.runtime))
  h.quit()
  await until(() => h.state.app.quits === 1)
  assert.ok(!ChatSession.getLiveInstances().includes(a.runtime))
  const requests = fake.requests.length
  await assert.rejects(a.runtime.prompt('must not start'), /正在关闭/)
  await assert.rejects(a.runtime.continueRun(), /正在关闭/)
  assert.equal(fake.requests.length, requests)
})

test('C05 actual deferred task resume is registered before its timer and shutdown cancels admission without a provider request', async () => {
  const gate = deferred(), timers = []
  let continued = 0
  const runtime = { currentRun: { id: 'resume-run', status: 'paused' }, inspect: () => ({}), continueRun: async () => { continued++; await gate.promise } }
  const h = actualHost({ runtime, overrides: {
    activeId: 'resume-owner', getTask: async () => ({ id: 'resume-run', sessionId: 'resume-owner', status: 'paused', title: 'resume' }),
    sessionSnapshot: () => ({}), setTimeout: (callback) => { timers.push(callback) }
  } })
  assert.equal((await h.call('tasks:resume', 'resume-run')).ok, true)
  assert.equal(h.state.ipcShutdown.getFinalizers().length, 1)
  h.quit()
  assert.equal(h.state.app.quits, 0)
  timers.shift()()
  await until(() => h.state.app.quits === 1)
  assert.equal(continued, 0)
})

test('C05 actual beforeQuit waits host finalizers even after their real runtime has already disposed', async () => {
  const a = await realRuntime({ name: 'disposed-outer-finalizer' }), gate = deferred()
  const h = actualHost()
  const outer = a.runtime.trackShutdownFinalizer(gate.promise.then(() => {
    h.state.persistChain = h.state.persistChain.then(() => fs.writeFile(path.join(root, 'late-host-receipt'), 'durable'))
  }))
  await a.runtime.dispose()
  assert.ok(!ChatSession.getLiveInstances().includes(a.runtime))
  h.quit()
  assert.equal(h.state.app.quits, 0)
  assert.ok(!h.events.includes('MCP-close'))
  gate.resolve(); await outer
  await until(() => h.state.app.quits === 1)
  assert.equal(await fs.readFile(path.join(root, 'late-host-receipt'), 'utf8'), 'durable')
})

test('C05 actual MCP failure still flushes documents, blocks quit, and permits a successful retry', async () => {
  let fail = true
  const h = actualHost({ overrides: {
    mcpManager: { async ensure() { if (fail) throw new Error('injected MCP close failure'); return [] } }
  } })
  h.quit()
  await until(() => h.state.shutdownAttempt === null)
  assert.equal(h.state.app.quits, 0)
  assert.ok(h.events.includes('document-flush'))
  assert.ok(h.errors.some((entry) => entry.title === '退出收尾未完成'))
  fail = false
  h.quit()
  await until(() => h.state.app.quits === 1)
})

test('C05 actual IPC finalizer rejection during drain prevents quitting and remains visible', async () => {
  const gate = deferred(), h = actualHost({ domains: { Media: ({ ipc }) => ipc.handle('domain:failure', () => gate.promise) } })
  const pending = h.call('domain:failure')
  const caught = pending.catch((error) => error)
  h.quit(); gate.reject(new Error('late IPC commit failure'))
  assert.match((await caught).message, /late IPC commit failure/)
  await until(() => h.state.shutdownAttempt === null)
  assert.equal(h.state.app.quits, 0)
  assert.ok(h.errors.some((entry) => entry.title === '退出收尾未完成'))
})
