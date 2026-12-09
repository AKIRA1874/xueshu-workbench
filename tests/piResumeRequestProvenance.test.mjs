import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import { installFakeModel, until } from './helpers/fakeModel.mjs'
import { Agent } from '@earendil-works/pi-agent-core'
import { SessionManager, createExtensionRuntime, createSyntheticSourceInfo } from '@earendil-works/pi-coding-agent'
import { createFauxCore, fauxAssistantMessage } from '@earendil-works/pi-ai'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-pi-request-provenance-'))
const workspace = path.join(root, 'workspace')
process.env.XUESHU_DATA_ROOT = path.join(root, 'data')
process.env.XUESHU_DATA_DIR = process.env.XUESHU_DATA_ROOT
await fs.mkdir(workspace, { recursive: true })
const fake = await installFakeModel()
const { createHighLevelSession } = await import('../src/pi/highLevelSession.ts')
const { ChatSession } = await import('../src/engine/session.ts')
const { DEFAULT_CONFIG } = await import('../src/main/config.ts')
const { createPiSessionStore } = await import('../src/main/piSessionStore.ts')
const { uiFromTranscript } = await import('../src/shared/transcriptUi.ts')
const sessions = []
const piStore = createPiSessionStore({ dataDir: process.env.XUESHU_DATA_ROOT })
const config = { ...DEFAULT_CONFIG, permission: 'full', workspace: { roots: [workspace], defaultRoot: workspace },
  runtime: { ...DEFAULT_CONFIG.runtime, telemetry: false, maxTurns: 30, tokenBudget: 1000000 } }
const mainSource = await fs.readFile(new URL('../src/main/index.ts', import.meta.url), 'utf8')
const mainAst = ts.createSourceFile('main/index.ts', mainSource, ts.ScriptTarget.Latest, true)
function actualHandler(channel) {
  let target
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'handle'
      && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === channel) target = node
    ts.forEachChild(node, visit)
  }
  visit(mainAst)
  assert.ok(target, `actual ${channel} handler must exist`)
  return target.getText(mainAst)
}
function execute(source, state) {
  vm.createContext(state)
  vm.runInContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText,
    state, { filename: 'actual-main-request-provenance.js' })
  return state
}
const plain = (value) => JSON.parse(JSON.stringify(value))
async function harness(sid) {
  fake.requests = []; fake.queue = []; fake.responder = null
  const handle = await piStore.create(sid, workspace)
  let writer = Promise.resolve()
  const events = [], projections = [], approvals = [], registered = new Map()
  const state = { path, fs, Array, String, Buffer, activeBusy: false, historyMutation: false, activeTurnRevision: 0,
    activeId: sid, session: null, ensureSession: async () => state.session, expandTaskInput: async (text) => text,
    log() {}, jobStart() {}, jobEnd() {}, send: (channel, payload) => events.push({ channel, payload: plain(payload) }),
    persistTranscript: async (...args) => projections.push(args), runtimeIpc: { handle: (name, callback) => registered.set(name, callback) } }
  const session = new ChatSession(config, { onDelta() {}, onToolStart() {}, onToolEnd() {},
    onDone() { state.activeBusy = false }, onConfirm: async (info) => { approvals.push(info); return true } }, () => {}, [], [workspace], sid, [], '', '', {
      sessionManager: handle.manager,
      withWriter(operation) { const next = writer.then(() => handle.withWriter(operation)); writer = next.catch(() => {}); return next },
      flush: () => writer, close: () => handle.close(),
    })
  sessions.push(session)
  state.session = session
  await session.ready()
  session.high.settingsManager.applyOverrides({ compaction: { enabled: false }, retry: { enabled: false } })
  execute(actualHandler('chat:send'), state)
  return { session, handle, events, projections, approvals, state, send: (payload) => registered.get('chat:send')(null, payload) }
}
const userEntries = (manager) => manager.getEntries().filter((entry) => entry.type === 'message' && entry.message.role === 'user')
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
after(async () => {
  for (const session of sessions) await session.dispose()
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

test('actual chat:send persists trusted references by stable SDK entryId across identical text and reopen', async () => {
  const h = await harness('request-identical')
  const first = path.join(workspace, 'first.png'), second = path.join(workspace, 'second.png')
  const missing = path.join(workspace, 'missing.png'), secret = path.join(workspace, 'private.txt')
  await Promise.all([fs.writeFile(first, png), fs.writeFile(second, png), fs.writeFile(secret, 'PRIVATE_NOT_AN_IMAGE')])
  const text = 'same question\n\nREFERENCE CONTEXT'
  fake.queue = [{ text: 'first answer' }, { text: 'second answer' }]
  assert.equal((await h.send({ text, images: [first, missing, secret, null, 'data:image/png;base64,PRIVATE'],
    request: { text: 'FORGED_TEXT', images: ['FORGED_PATH'], context: 'FORGED_CONTEXT', token: 'PRIVATE_EXTRA' } })).ok, true)
  assert.equal((await h.send({ text, images: [second], request: { text, images: [second], context: '\n\nREFERENCE CONTEXT' } })).ok, true)
  const users = userEntries(h.handle.manager)
  assert.equal(users.length, 2)
  assert.notEqual(users[0].id, users[1].id)
  assert.deepEqual(users.map((entry) => plain(entry.message.request)), [
    { text, images: [first] }, { text, images: [second], context: '\n\nREFERENCE CONTEXT' },
  ])
  const rows = uiFromTranscript(h.session.uiMessages).filter((row) => row.role === 'user')
  assert.deepEqual(rows.map((row) => row.entryId), users.map((entry) => entry.id))
  assert.deepEqual(rows.map((row) => row.id), users.map((entry) => `pi-${encodeURIComponent(entry.id)}`))
  assert.deepEqual(rows.map((row) => row.request), users.map((entry) => entry.message.request))
  assert.deepEqual(rows.map((row) => row.images), [[{ path: first }], [{ path: second }]])
  assert.equal(h.projections.length, 2, 'actual main publishes only after prompt commits')
  const modelInput = JSON.stringify(fake.requests)
  for (const forbidden of [first.replaceAll('\\', '\\\\'), second.replaceAll('\\', '\\\\'),
    'FORGED_TEXT', 'FORGED_PATH', 'FORGED_CONTEXT', 'PRIVATE_NOT_AN_IMAGE', 'PRIVATE_EXTRA', '"request":']) {
    assert.equal(modelInput.includes(forbidden), false, `metadata is absent from model input: ${forbidden}`)
  }
  await h.session.dispose()
  const reopened = await piStore.open('request-identical')
  try {
    assert.deepEqual(userEntries(reopened.manager).map((entry) => ({ id: entry.id, request: entry.message.request })),
      users.map((entry) => ({ id: entry.id, request: entry.message.request })))
    const restored = uiFromTranscript((await piStore.readSnapshot('request-identical')).uiMessages).filter((row) => row.role === 'user')
    assert.deepEqual(restored, rows)
  } finally { await reopened.close() }
  console.log('IPC REOPEN PASS: same text, distinct stable entryIds, read paths only, replay request and image annotations retained')
})

test('actual chat:send constructs legacy requests, validates context, and never carries failed preparation to the next send', async () => {
  const h = await harness('request-validation')
  assert.equal((await h.send({ text: '   ' })).ok, false)
  assert.equal(userEntries(h.handle.manager).length, 0)
  h.state.expandTaskInput = async () => { throw new Error('injected expansion failure') }
  assert.equal((await h.send({ text: 'never entered SDK', request: { text: 'never entered SDK', images: [], context: '' } })).ok, false)
  assert.equal(userEntries(h.handle.manager).length, 0)
  h.state.expandTaskInput = async (text) => `EXPANDED:${text}`
  fake.queue = [{ text: 'legacy response' }, { text: 'invalid context response' }]
  assert.equal((await h.send({ text: 'legacy input' })).ok, true)
  assert.equal((await h.send({ text: 'same question', request: { text: 'same question', images: [], context: 'NOT_A_SUFFIX' } })).ok, true)
  assert.deepEqual(userEntries(h.handle.manager).map((entry) => plain(entry.message.request)), [
    { text: 'EXPANDED:legacy input', images: [] }, { text: 'EXPANDED:same question', images: [] },
  ])
})

test('queued identical text and continue never inherit the current request; provider error and cancellation retain only their actual entry', async () => {
  const h = await harness('request-boundaries')
  const text = 'duplicate text'
  fake.queue = [{ chunks: ['slow answer'], delayMs: 120 }, { text: 'queued answer' }]
  const pending = h.send({ text, request: { text, images: [], context: '' } })
  await until(() => fake.requests.length === 1)
  h.session.followUp(text)
  assert.equal((await pending).ok, true)
  let users = userEntries(h.handle.manager)
  assert.equal(users.length, 2)
  assert.deepEqual(users[0].message.request, { text, images: [], context: '' })
  assert.equal(users[1].message.request, undefined, 'queued object has its own identity despite identical text')
  fake.queue = [{ error: '401 unauthorized test error' }]
  assert.equal((await h.send({ text: 'error request' })).ok, true)
  users = userEntries(h.handle.manager)
  assert.deepEqual(users.at(-1).message.request, { text: 'error request', images: [] })
  fake.queue = [{ chunks: ['unreachable'], delayMs: 200 }]
  const before = fake.requests.length
  const cancelled = h.send({ text: 'cancel request', request: { text: 'cancel request', images: [], context: '' } })
  await until(() => fake.requests.length > before)
  h.session.abort()
  await cancelled
  const count = userEntries(h.handle.manager).length
  fake.queue = [{ text: 'continued safely' }]
  await h.session.continueRun()
  users = userEntries(h.handle.manager)
  assert.ok(users.length >= count)
  assert.deepEqual(users[count - 1].message.request, { text: 'cancel request', images: [], context: '' })
  assert.ok(users.slice(count).every((entry) => entry.message.request === undefined), 'continuation user is never tagged by the cancelled call')
  fake.queue = [{ text: 'next request answer' }]
  assert.equal((await h.send({ text: 'next clean request' })).ok, true)
  assert.deepEqual(userEntries(h.handle.manager).at(-1).message.request, { text: 'next clean request', images: [] })
  assert.ok(fake.requests.flatMap((request) => request.messages).every((message) => !Object.hasOwn(message, 'request')))
})

test('actual navigation cancellation latches across persistChain and rejects changed runtime owners without touching the leaf', async () => {
  for (const failure of ['cancel', 'owner']) {
    const registered = new Map()
    let release, navigations = 0, aborts = 0
    const wait = new Promise((resolve) => { release = resolve })
    const runtime = { backend: 'pi-session-manager', isDisposing: false, inspect: () => ({ isStreaming: false }),
      treeSnapshot: () => ({ leafId: 'unchanged-leaf' }), navigateTree: async () => { navigations++; throw new Error('must not navigate') },
      cancelTreeNavigation: () => { aborts++ } }
    const state = { session: runtime, activeId: 'tree-test', activeBusy: false, runtimeOperations: 0, historyMutation: false,
      treeNavigation: null, persistChain: wait, activeUi: [], sessionOwners: new Map([['tree-test', {}]]),
      trustedTaskSender: () => true, sessionSnapshot: () => ({ id: 'tree-test' }),
      ipcMain: { handle: (channel, callback) => registered.set(channel, callback) } }
    execute([actualHandler('chat:navigate-tree'), actualHandler('chat:cancel-tree-navigation')].join('\n'), state)
    const navigation = registered.get('chat:navigate-tree')(null, { sessionId: 'tree-test', entryId: 'destination', summarize: true, expectedLeafId: 'unchanged-leaf' })
    assert.equal(state.historyMutation, true)
    if (failure === 'cancel') assert.equal((await registered.get('chat:cancel-tree-navigation')(null, 'tree-test')).ok, true)
    else state.sessionOwners.set('tree-test', {})
    release()
    const result = await navigation
    assert.equal(result.ok, false)
    assert.match(result.error, failure === 'cancel' ? /取消/ : /所有权/)
    assert.equal(result.historyCommitted, false)
    assert.equal(navigations, 0, 'no SDK navigation or summary request may start after cancellation/owner change')
    assert.equal(aborts, failure === 'cancel' ? 1 : 0)
    assert.equal(state.historyMutation, false)
    assert.equal(state.treeNavigation, null)
  }
})

test('actual approval open/close events carry immutable session and producing run identity', async () => {
  const names = ['confirmTool', 'cancelConfirms']
  const functions = mainAst.statements.filter(ts.isFunctionDeclaration).filter((node) => names.includes(node.name?.text)).map((node) => node.getText(mainAst))
  const events = [], timers = []
  const state = { mainWindow: { isDestroyed: () => false }, pendingConfirms: new Map(), structuredClone,
    send: (channel, payload) => events.push({ channel, payload }), log() {},
    setTimeout(callback) { timers.push(callback); return timers.length }, clearTimeout() {} }
  execute(functions.join('\n'), state)
  for (const kind of ['cancel', 'timeout']) {
    const info = { name: 'write_file', args: { text: 'immutable' }, runId: `${kind}-original-run` }
    const confirmation = state.confirmTool(info, 'approval-session')
    const opened = events.at(-1)
    info.runId = 'unrelated-new-run'
    if (kind === 'cancel') state.cancelConfirms('approval-session')
    else timers.at(-1)()
    assert.equal(await confirmation, false)
    const closed = events.at(-1)
    assert.equal(opened.channel, 'agent:confirm')
    assert.equal(closed.channel, 'agent:confirm-close')
    assert.deepEqual(plain(closed.payload), { id: opened.payload.id, sessionId: 'approval-session', runId: `${kind}-original-run` })
    assert.equal(opened.payload.runId, `${kind}-original-run`)
  }
})

test('real engine approval callback names the producing task run', async () => {
  const h = await harness('request-approval-run')
  h.session.setPermission('confirm')
  const output = path.join(workspace, 'approval-output.txt')
  fake.queue = [{ toolCalls: [{ name: 'write_file', args: { path: output, content: 'approved only in temporary workspace' } }] }, { text: 'done' }]
  await h.send({ text: 'write isolated approval file' })
  assert.equal(h.approvals.length, 1)
  assert.equal(h.approvals[0].runId, h.session.currentRun.id)
  assert.equal(await fs.readFile(output, 'utf8'), 'approved only in temporary workspace')
})

test('preflight failure, handled input, compaction and overlapping prompts cannot claim stale request metadata', async () => {
  const faux = createFauxCore({ provider: 'request-provenance-preflight', api: 'request-provenance-preflight',
    models: [{ id: 'probe', contextWindow: 200000, maxTokens: 4096 }], tokensPerSecond: 1000000 })
  let action = 'handled', enter, release
  const entered = new Promise((resolve) => { enter = resolve })
  const held = new Promise((resolve) => { release = resolve })
  const extensionPath = '<request-provenance-input>'
  const extension = { path: extensionPath, resolvedPath: extensionPath,
    sourceInfo: createSyntheticSourceInfo(extensionPath, { source: 'test', scope: 'temporary' }),
    handlers: new Map([['input', [async () => {
      if (action === 'handled') return { action: 'handled' }
      if (action === 'hold') { enter(); await held }
      return { action: 'continue' }
    }]]]), tools: new Map(), commands: new Map(), flags: new Map(), shortcuts: new Map(), messageRenderers: new Map() }
  const resourceLoader = { getExtensions: () => ({ extensions: [extension], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }), getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }), getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => 'test', getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [], extendResources() {}, async reload() {} }
  const agent = new Agent({ initialState: { model: faux.getModel(), tools: [], systemPrompt: 'test' }, streamFn: faux.streamSimple })
  const high = await createHighLevelSession({ agent, cwd: workspace, resourceLoader,
    settings: { compaction: { enabled: false }, retry: { enabled: false } } })
  try {
    await assert.rejects(high.prompt('invalid queued reference', { streamingBehavior: 'followUp' },
      { text: 'invalid queued reference', images: ['never-claim.png'] }), /non-queued/)
    action = 'handled'
    await high.prompt('handled request', undefined, { text: 'handled request', images: ['never-claim.png'] })
    assert.equal(userEntries(high.manager).length, 0)
    action = 'hold'
    faux.setResponses([fauxAssistantMessage('first answer')])
    const first = high.prompt('current request', undefined, { text: 'current request', images: ['only-current.png'] })
    await entered
    await assert.rejects(high.prompt('overlap', undefined, { text: 'overlap', images: ['never-overlap.png'] }), /already pending/)
    release()
    await first
    assert.deepEqual(userEntries(high.manager).map((entry) => entry.message.request), [{ text: 'current request', images: ['only-current.png'] }])
    action = 'continue'
    faux.setResponses([fauxAssistantMessage('second answer')])
    await high.prompt('ordinary next prompt')
    assert.equal(userEntries(high.manager).at(-1).message.request, undefined)
    high.settingsManager.applyOverrides({ compaction: { enabled: false, reserveTokens: 4096, keepRecentTokens: 100 } })
    for (let index = 0; index < 2; index++) {
      faux.setResponses([fauxAssistantMessage(`historical answer ${'detail '.repeat(100)}`)])
      await high.prompt(`historical question ${index} ${'context '.repeat(100)}`)
    }
    faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage('A bounded summary of completed work and next steps.')))
    await high.compact()
    assert.ok(high.manager.getEntries().some((entry) => entry.type === 'compaction'))
    assert.equal(userEntries(high.manager).filter((entry) => entry.message.request).length, 1)
    high.dispose()
    await assert.rejects(high.prompt('disposed preflight', undefined, { text: 'disposed preflight', images: [] }), /disposed/)
    await assert.rejects(high.prompt('disposed retry', undefined, { text: 'disposed retry', images: [] }), /disposed/,
      'finally must clear the request reservation even when readiness fails')
  } finally { release(); high.dispose() }
})

test('SDK 1.7 public subscribe passes the identical current user object before durable append, retaining extra fields on reopen', async () => {
  const directory = path.join(root, 'sdk-probe')
  await fs.mkdir(directory)
  const manager = SessionManager.create(workspace, directory)
  const faux = createFauxCore({ provider: 'request-provenance-probe', api: 'request-provenance-probe',
    models: [{ id: 'probe', contextWindow: 200000, maxTokens: 4096 }], tokensPerSecond: 1000000 })
  const agent = new Agent({ initialState: { model: faux.getModel(), tools: [], systemPrompt: 'probe' }, streamFn: faux.streamSimple })
  const high = await createHighLevelSession({ agent, cwd: workspace, sessionManager: manager,
    settings: { compaction: { enabled: false }, retry: { enabled: false } } })
  const expected = { text: 'identical prompt', images: [path.join(workspace, 'probe.png')], context: '' }
  let current, appended = false, armed = false
  const append = manager.appendMessage.bind(manager)
  manager.appendMessage = (message) => {
    if (message.role === 'user') {
      assert.equal(message, current)
      assert.deepEqual(message.request, expected)
      appended = true
    }
    return append(message)
  }
  const unsubscribe = high.subscribe((event) => {
    if (!armed || event.message?.role !== 'user') return
    if (event.type === 'message_start') { current = event.message; armed = false }
  })
  const annotate = high.subscribe((event) => {
    if (event.type !== 'message_end' || event.message !== current) return
    assert.equal(appended, false, 'public message_end precedes appendMessage')
    event.message.request = structuredClone(expected)
  })
  try {
    faux.setResponses([fauxAssistantMessage('probe complete')])
    await high.prompt('identical prompt', { preflightResult: (result) => { if (result === 'started') armed = true } })
    assert.equal(appended, true)
    const entry = manager.getEntries().find((entry) => entry.type === 'message' && entry.message.role === 'user')
    const reopened = SessionManager.open(manager.getSessionFile()).getEntry(entry.id)
    assert.equal(reopened.id, entry.id)
    assert.deepEqual(reopened.message.request, expected)
    console.log('SDK PROBE PASS: preflight started -> exact message_start/message_end object -> appendMessage -> same entryId + request on JSONL reopen')
  } finally { unsubscribe(); annotate(); high.dispose() }
})
