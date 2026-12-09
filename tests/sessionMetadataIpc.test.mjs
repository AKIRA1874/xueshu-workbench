import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { createHash } from 'node:crypto'
import ts from 'typescript'
import { installFakeModel, seenText, FAKE_MODEL } from './helpers/fakeModel.mjs'

// Execute the actual main IPC/factory declarations with real isolated stores and
// SDK sessions. Only Electron's host and provider responses are substitutes.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-session-metadata-ipc-'))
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
const { runtimeFor, modelForLlm } = await import('../src/pi/runtime.ts')
const { uiConsistentWith, uiFromTranscript } = await import('../src/shared/transcriptUi.ts')
const { drainBeforeQuit } = await import('../src/main/shutdown.ts')
const { app } = await import('electron')
after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
assert.equal(path.resolve(config.dataDir()), path.resolve(data))
const source = await fs.readFile(new URL('../src/main/index.ts', import.meta.url), 'utf8')
const ast = ts.createSourceFile('main/index.ts', source, ts.ScriptTarget.Latest, true)
const names = new Set(['registerIpc', 'insideRoot', 'activateSession', 'ensureSession', 'buildSession', 'rebuildSession',
  'readProjectRules', 'taskResourcesFor', 'refreshTaskTools', 'taskToolsChanged', 'expandTaskInput',
  'sessionConfig', 'applyConfigChange', 'flushPendingConfig', 'confirmTool', 'cancelConfirms',
  'sessionOwner', 'persistActive', 'persistTranscript', 'writeActive', 'patchOwnedSession'])
const rules = ast.statements.find((node) => ts.isVariableStatement(node) &&
  node.declarationList.declarations.some((item) => item.name.getText(ast) === 'RULE_FILES'))
const code = ts.transpileModule([rules.getText(ast), ...ast.statements
  .filter((node) => ts.isFunctionDeclaration(node) && names.has(node.name?.text)).map((node) => node.getText(ast))].join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
}).outputText
const plain = (value) => JSON.parse(JSON.stringify(value))
function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}
async function harness(t) {
  const workspace = await fs.mkdtemp(path.join(root, 'workspace-'))
  const modelA = { providerId: 'metadata-fixture', modelId: 'bridge-a' }
  const modelB = { providerId: 'metadata-fixture', modelId: 'bridge-b' }
  const cfg = { ...structuredClone(config.DEFAULT_CONFIG), permission: 'full',
    providers: [{ id: modelA.providerId, name: 'Isolated substitute', enabled: true, baseUrl: FAKE_MODEL.baseUrl,
      apiKey: 'isolated-fake-key', apiFormat: 'openai', models: ['bridge-a', 'bridge-b'].map((id) => ({
        id, name: id, enabled: true, kind: 'chat', contextWindow: 32768, maxOutput: 4096 })) }],
    activeModel: modelA, defaults: { ...structuredClone(config.DEFAULT_CONFIG.defaults), chat: modelA },
    workspace: { defaultRoot: workspace, roots: [workspace] },
    runtime: { ...config.DEFAULT_CONFIG.runtime, telemetry: false, tokenBudget: 100000, maxTurns: 20 } }
  const registered = new Map(), events = [], logs = [], writes = [], sessions = new Set()
  const state = {
    path, fs, createHash, structuredClone, setTimeout, clearTimeout, Promise, Map, Set, Object, Date, Number, String, Array, Math, Buffer,
    ChatSession, createTaskResources, createPiTaskResourceLoader, createPiSessionStore, createAcademicTaskTools, createAcademicStateStore,
    ...config, ...store, ...tasks, runtimeFor, modelForLlm, assertManagedWritable, withPresetMcpServers, createMcpResourceTools,
    loadConfig: async () => cfg, getProject: async () => null, uiConsistentWith, uiFromTranscript,
    app, mainWindow: { isDestroyed: () => false }, trustedTaskSender: () => true, dialog: {}, shell: {}, allowedReads: new Set(),
    ipcMain: { handle(channel, callback) { assert.ok(!registered.has(channel), channel); registered.set(channel, callback) }, on() {} },
    ...Object.fromEntries(['TaskCapability', 'Knowledge', 'Workbench', 'Runtime', 'Media', 'Maintenance', 'Document']
      .map((domain) => [`register${domain}Ipc`, () => {}])),
    log: (line) => logs.push(line), send: (channel, payload) => events.push({ channel, payload: plain(payload) }),
    allowRead: (file) => file, jobStart() {}, jobEnd() {},
    writeSession: async (record, expected) => {
      const result = await store.writeSession(record, expected)
      writes.push({ record: structuredClone(record), expected, result })
      return result
    },
    taskResourceServices: new Map(), taskToolsDirty: false, pendingConfirms: new Map(),
    sessionOwners: new Map(), persistChain: Promise.resolve(), session: null, activeId: null,
    activeBusy: false, activeTurnRevision: 0, activeTitle: '', activeWorkspaceDir: '', activeProjectId: '',
    activeModelRef: null, activePinned: false, activeCreatedAt: 0, activeLastMessageAt: 0,
    activeMessageCount: 0, activeRev: 0, activeUi: [],
    mcpManager: { status: () => [], ensure: async () => [] }
  }
  const call = (channel, ...args) => {
    if (state.session) sessions.add(state.session)
    assert.ok(registered.has(channel), channel)
    return registered.get(channel)(null, ...args)
  }
  vm.createContext(state); vm.runInContext(code, state, { filename: 'actual-main-metadata-ipc.js' })
  state.lifecycle = new SessionLifecycle((...args) => state.rebuildSession(...args))
  const shutdown = state.registerIpc()
  fake.requests = []; fake.queue = []; fake.responder = null
  fake.model = { ...FAKE_MODEL, provider: 'app:metadata-fixture', id: 'bridge-a' }
  fake.models = [{ ...fake.model, id: 'bridge-b' }]
  t.after(async () => {
    if (state.session) sessions.add(state.session)
    await Promise.all([...sessions].map((session) => session.dispose()))
    await state.persistChain
  })
  await call('sessions:new', { workspaceDir: workspace })
  assert.ok(state.session instanceof ChatSession)
  assert.equal(state.session.backend, 'pi-session-manager')
  const flush = async (healthy = true) => {
    await state.session.waitForIdle(); await state.session.runPersistChain; await state.persistChain
    if (healthy) {
      assert.ok(!logs.some((line) => /落盘失败/.test(line)), logs.join('\n'))
      assert.ok(writes.every((write) => write.result.ok), JSON.stringify(writes.map(({ expected, result }) => ({ expected, result }))))
      const disk = await store.readSession(state.activeId)
      assert.equal(state.sessionOwners.get(state.activeId).rev, disk.rev)
      assert.equal(state.activeRev, disk.rev)
    }
  }
  const send = async (question, answer, usage) => {
    fake.queue = [{ text: answer, ...(usage ? { usage } : {}) }]
    const result = await call('chat:send', { text: question })
    assert.equal(result.ok, true, JSON.stringify({ result, logs }))
    await flush()
  }
  const drain = () => {
    shutdown.stop()
    return drainBeforeQuit({ getRuntimes: () => sessions, getFinalizers: shutdown.getFinalizers,
      getPersistChain: () => state.persistChain, getFailures: () => [...shutdown.getFailures(),
        ...[...state.sessionOwners.values()].flatMap((owner) => {
          const error = Reflect.get(owner, Symbol.for('heimao.shutdown.persistenceFailure'))
          return error ? [error] : []
        })], cancelConfirms() {}, disposeMcp() {}, timeoutMs: 2000 })
  }
  return { state, call, flush, send, drain, logs, events, writes, modelA, modelB, cfg }
}

const tokenCounts = (usage) => usage && Object.fromEntries(['input', 'output', 'cacheRead', 'cacheWrite'].map((key) => [key, usage[key] ?? 0]))
const reportedUsage = (input, output, cacheRead, cacheWrite) => ({ input, output, cacheRead, cacheWrite,
  totalTokens: input + output + cacheRead + cacheWrite,
  cost: { input: 0.011, output: 0.007, cacheRead: 0.003, cacheWrite: 0.005, total: 0.026 } })
const firstUsage = reportedUsage(113, 29, 17, 7)
const secondUsage = reportedUsage(227, 41, 31, 11)
const twoTurnTokens = { input: 340, output: 70, cacheRead: 48, cacheWrite: 18 }
const zeroTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
const sumTokens = (...usages) => Object.fromEntries(Object.keys(zeroTokens).map((key) => [key, usages.reduce((total, usage) => total + (usage?.[key] ?? 0), 0)]))
const ledgerFile = path.join(data, 'pi', 'costs.jsonl')
const ledgerRows = async (sid) => (await fs.readFile(ledgerFile, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.sessionId === sid)
async function accountingBytes() {
  const receipts = path.join(data, 'pi', 'requests')
  const names = (await fs.readdir(receipts)).sort()
  return { ledger: await fs.readFile(ledgerFile), receipts: await Promise.all(names.map(async (name) => [name, await fs.readFile(path.join(receipts, name))])) }
}
async function assertUsageReadOnly(h, expected) {
  await h.flush()
  const session = h.state.session, file = session.high.manager.getSessionFile()
  const history = await fs.readFile(file), accounting = await accountingBytes(), runtime = plain(session.captureRuntimeState())
  const writes = h.writes.length, requests = fake.requests.length
  for (let read = 0; read < 3; read++) {
    assert.deepEqual(tokenCounts(session.sessionUsage), expected, 'read-only getter retains the independently expected lifetime total')
    const projection = uiFromTranscript(session.uiMessages)
    uiConsistentWith(projection, session.uiMessages)
    await h.call('chat:tree')
  }
  assert.deepEqual(await fs.readFile(file), history, 'usage/tree/UI reads never append or rewrite authoritative SDK history')
  assert.deepEqual(await accountingBytes(), accounting, 'usage reads never append charges or rewrite settled request receipts')
  assert.deepEqual(plain(session.captureRuntimeState()), runtime, 'usage projection never replenishes or spends the request budget')
  assert.equal(h.writes.length, writes, 'read projection never commits the host side record')
  assert.equal(fake.requests.length, requests, 'read projection never invokes the provider')
}

test('C15 usage actual IPC keeps all-session tokens after navigation, legacy detour and repeated reopen', { timeout: 15000 }, async (t) => {
  const h = await harness(t), sid = h.state.activeId
  await h.send('USAGE-FIRST-QUESTION', 'USAGE-FIRST-ANSWER', firstUsage)
  await h.send('USAGE-SECOND-QUESTION', 'USAGE-SECOND-ANSWER', secondUsage)
  assert.deepEqual(tokenCounts(h.state.session.high.getStats().tokens), twoTurnTokens, 'real SDK confirms both paid requests before navigation')
  const accounting = await accountingBytes(), originalEntries = structuredClone(h.state.session.high.manager.getEntries())
  assert.deepEqual((await ledgerRows(sid)).map(tokenCounts), [tokenCounts(firstUsage), tokenCounts(secondUsage)], 'two actual responses settle exactly two ledger rows')
  const tree = (await h.call('chat:tree')).tree
  const first = tree.nodes.find((node) => node.role === 'assistant' && node.preview.includes('USAGE-FIRST-ANSWER'))
  assert.ok(first)
  const result = await h.call('chat:navigate-tree', { sessionId: sid, entryId: first.id, expectedLeafId: tree.leafId, summarize: false })
  assert.equal(result.ok, true, result.error)
  assert.match(JSON.stringify(result.snapshot.ui), /USAGE-FIRST-ANSWER/)
  assert.doesNotMatch(JSON.stringify(result.snapshot.ui), /USAGE-SECOND-/)
  assert.deepEqual(tokenCounts(h.state.session.high.getStats().tokens), twoTurnTokens, 'inactive branch requests still belong to SDK session statistics')
  assert.deepEqual(tokenCounts(result.snapshot.usage), twoTurnTokens, 'navigation snapshot must restore all-session tokens, including the inactive second turn')
  assert.deepEqual(tokenCounts(h.state.session.sessionUsage), twoTurnTokens)
  for (const entry of originalEntries) assert.deepEqual(h.state.session.high.manager.getEntry(entry.id), entry, 'navigation retains every original active and inactive entry')
  await assertUsageReadOnly(h, twoTurnTokens)
  const sdkFile = h.state.session.high.manager.getSessionFile(), sdkBytes = await fs.readFile(sdkFile)
  const assertLegacyPreserved = await reopenThroughLegacy(h)
  for (let reopen = 0; reopen < 2; reopen++) {
    const activated = await h.call('sessions:activate', sid)
    assert.deepEqual(tokenCounts(activated.usage), twoTurnTokens, `reopen ${reopen + 1} restores all-session tokens`)
    assert.doesNotMatch(JSON.stringify(activated.ui), /USAGE-SECOND-/)
    await assertUsageReadOnly(h, twoTurnTokens)
  }
  await assertLegacyPreserved()
  assert.deepEqual(await fs.readFile(sdkFile), sdkBytes, 'legacy detour and repeated reopen preserve original SDK bytes')
  assert.deepEqual(await accountingBytes(), accounting, 'navigation and reopen never append fees or update settled receipts')
  assert.equal(fake.requests.length, 2, 'read, navigation and reopen never dispatch a provider request')
  t.diagnostic('Two substitute responses; actual SDK all-history totals 340/70/48/18 survive inactive-branch navigation and legacy/reopen; SDK bytes and accounting receipts are stable')
})

test('C15 usage actual independent fork excludes all inherited turns and keeps only new spend across navigation and reopen', { timeout: 15000 }, async (t) => {
  const h = await harness(t), parentId = h.state.activeId
  await h.send('FORK-USAGE-FIRST', 'FORK-USAGE-FIRST-ANSWER', firstUsage)
  await h.send('FORK-USAGE-SECOND', 'FORK-USAGE-SECOND-ANSWER', secondUsage)
  const parentFile = h.state.session.high.manager.getSessionFile(), parentBytes = await fs.readFile(parentFile)
  const parentRows = await ledgerRows(parentId), beforeFork = await accountingBytes()
  const sourceLeaf = h.state.session.high.manager.getLeafId()
  const fork = await h.call('sessions:fork', { sourceSessionId: parentId, userCount: 2, userTurnIndex: 1, title: 'Independent usage boundary' })
  const sid = fork.id, manifest = JSON.parse(await fs.readFile(path.join(data, 'pi-sessions', sid, 'manifest.json'), 'utf8'))
  assert.notEqual(sid, parentId)
  assert.equal(manifest.forkedFrom.sid, parentId)
  assert.equal(manifest.forkedFrom.entryId, sourceLeaf)
  assert.equal(h.state.session.high.manager.getBranch(manifest.forkedFrom.entryId).filter((entry) => entry.type === 'message' && entry.message.role === 'assistant').length, 2,
    'fork boundary covers both inherited paid assistants, not just its last message')
  assert.deepEqual(tokenCounts(h.state.session.high.getStats().tokens), twoTurnTokens, 'SDK fork retains original per-message usage')
  assert.deepEqual(tokenCounts(fork.usage), zeroTokens, 'independent fork starts at zero new spend')
  assert.deepEqual(tokenCounts((await h.call('sessions:activate', sid)).usage), zeroTokens, 'initial reopen must not charge inherited history')
  await assertUsageReadOnly(h, zeroTokens)
  assert.deepEqual(await accountingBytes(), beforeFork, 'fork initialization and reopen do not re-settle inherited requests')
  const newUsage = reportedUsage(53, 19, 23, 5), expected = tokenCounts(newUsage)
  await h.send('FORK-NEW-QUESTION', 'FORK-NEW-ANSWER', newUsage)
  assert.deepEqual(tokenCounts(h.state.session.high.getStats().tokens), sumTokens(firstUsage, secondUsage, newUsage))
  assert.deepEqual((await ledgerRows(sid)).map(tokenCounts), [expected], 'only the new request is charged to the independent fork')
  const tree = (await h.call('chat:tree')).tree
  const inheritedFirst = tree.nodes.find((node) => node.role === 'assistant' && node.preview.includes('FORK-USAGE-FIRST-ANSWER'))
  assert.ok(inheritedFirst)
  const navigation = await h.call('chat:navigate-tree', { sessionId: sid, entryId: inheritedFirst.id, expectedLeafId: tree.leafId, summarize: false })
  assert.equal(navigation.ok, true, navigation.error)
  assert.deepEqual(tokenCounts(navigation.snapshot.usage), expected, 'fork keeps its own inactive new spend even when active path ends before inheritance boundary')
  assert.doesNotMatch(JSON.stringify(navigation.snapshot.ui), /FORK-NEW-/)
  const accounting = await accountingBytes(), forkFile = h.state.session.high.manager.getSessionFile(), forkBytes = await fs.readFile(forkFile)
  const assertLegacyPreserved = await reopenThroughLegacy(h)
  for (let reopen = 0; reopen < 2; reopen++) {
    const activated = await h.call('sessions:activate', sid)
    assert.deepEqual(tokenCounts(activated.usage), expected, `fork reopen ${reopen + 1} never restores inherited spend`)
    assert.ok(h.state.session.high.manager.getEntry(manifest.forkedFrom.entryId), 'inheritance anchor remains in all-history storage after navigation')
    await assertUsageReadOnly(h, expected)
  }
  await assertLegacyPreserved()
  assert.deepEqual(await fs.readFile(forkFile), forkBytes)
  assert.deepEqual(await fs.readFile(parentFile), parentBytes, 'fork and reads never modify parent SDK history')
  assert.deepEqual(await ledgerRows(parentId), parentRows)
  assert.deepEqual(await accountingBytes(), accounting)
  assert.deepEqual(tokenCounts((await h.call('sessions:activate', parentId)).usage), twoTurnTokens, 'parent retains its own full lifetime total')
  await h.call('sessions:activate', sid)
  const nested = await h.call('sessions:fork', { sourceSessionId: sid, userCount: 1, userTurnIndex: 0, title: 'Nested independent usage boundary' })
  assert.deepEqual(tokenCounts(nested.usage), zeroTokens)
  assert.deepEqual(tokenCounts((await h.call('sessions:activate', nested.id)).usage), zeroTokens, 'a fork of a fork excludes only its own inherited path and never subtracts the old fork anchor')
  await assertUsageReadOnly(h, zeroTokens)
  assert.deepEqual(await fs.readFile(forkFile), forkBytes, 'nested fork never edits its immediate source')
  assert.deepEqual(await fs.readFile(parentFile), parentBytes)
  assert.deepEqual(await accountingBytes(), accounting)
  assert.equal(fake.requests.length, 3)
  t.diagnostic('Real independent SDK fork keeps both inherited usage records; manifest anchor excludes 340/70/48/18, new 53/19/23/5 survives ancestor navigation and repeated reopen; parent history and charges unchanged')
})

function academicSummaryReply(context) {
  const marker = 'HOST_ACADEMIC_SUMMARY_CONTRACT_V1\n', text = context.messages.at(-1).content
  assert.equal(typeof text, 'string')
  assert.ok(text.startsWith(marker), 'actual SDK summary must pass through the production academic contract')
  return JSON.stringify({ contract: JSON.parse(text.slice(marker.length).split('\nEND_HOST_ACADEMIC_SUMMARY_CONTRACT')[0]), narrative: [] })
}

test('C15 usage actual SDK compaction and branch-summary add new fork spend once after inherited ancestors leave active context', { timeout: 20000 }, async (t) => {
  const h = await harness(t), parentId = h.state.activeId
  await h.send(`COMPACT-INHERITED-FIRST ${'old question '.repeat(80)}`, `COMPACT-INHERITED-FIRST-ANSWER ${'old detail '.repeat(80)}`, firstUsage)
  await h.send(`COMPACT-INHERITED-SECOND ${'old question '.repeat(80)}`, `COMPACT-INHERITED-SECOND-ANSWER ${'old detail '.repeat(80)}`, secondUsage)
  const parentFile = h.state.session.high.manager.getSessionFile(), parentBytes = await fs.readFile(parentFile)
  const parentRows = await ledgerRows(parentId)
  const fork = await h.call('sessions:fork', { sourceSessionId: parentId, userCount: 2, userTurnIndex: 1, title: 'Summaries after inherited history' })
  const sid = fork.id, manifest = JSON.parse(await fs.readFile(path.join(data, 'pi-sessions', sid, 'manifest.json'), 'utf8'))
  assert.deepEqual(tokenCounts(fork.usage), zeroTokens)
  const newUsages = [reportedUsage(53, 19, 23, 5), reportedUsage(71, 31, 11, 3), reportedUsage(89, 37, 13, 2)]
  h.state.session.high.settingsManager.applyOverrides({ compaction: { enabled: false, reserveTokens: 4096, keepRecentTokens: 100 }, retry: { enabled: false } })
  for (let turn = 0; turn < newUsages.length; turn++) {
    await h.send(`COMPACT-NEW-${turn} ${'new question '.repeat(80)}`, `COMPACT-NEW-${turn}-ANSWER ${'new detail '.repeat(80)}`, newUsages[turn])
  }
  const compactUsages = [], branchUsages = [], entriesBefore = structuredClone(h.state.session.high.manager.getEntries())
  fake.responder = (_prompt, context) => {
    const usage = reportedUsage(19, 13, 7, 5)
    compactUsages.push(usage)
    return { text: academicSummaryReply(context), usage }
  }
  const tree = (await h.call('chat:tree')).tree
  const compacted = await h.call('chat:compact', { sessionId: sid, expectedLeafId: tree.leafId })
  fake.responder = null
  assert.equal(compacted.ok, true, compacted.error)
  await h.flush()
  assert.ok(compactUsages.length >= 1 && compactUsages.length <= 2, 'real SDK summarizes history and optionally a split prefix with bounded requests')
  const compaction = h.state.session.high.manager.getEntries().findLast((entry) => entry.type === 'compaction')
  assert.ok(compaction, 'real SDK persists a canonical compaction entry')
  assert.deepEqual(tokenCounts(compaction.usage), sumTokens(...compactUsages))
  assert.ok(h.state.session.high.manager.getEntry(manifest.forkedFrom.entryId), 'inheritance anchor remains in authoritative all-history storage')
  assert.doesNotMatch(JSON.stringify(h.state.session.messages), /COMPACT-INHERITED-FIRST-ANSWER/, 'compaction genuinely excludes inherited assistant messages from model context')
  assert.equal(h.state.session.high.manager.buildContextEntries().some((entry) => entry.id === manifest.forkedFrom.entryId), false,
    'inheritance anchor has been trimmed from active context, so active-branch sums cannot implement the boundary')
  let expected = sumTokens(...newUsages, ...compactUsages)
  assert.deepEqual(tokenCounts(compacted.snapshot.usage), expected, 'compaction counts new summary spend and still excludes every inherited request')
  assert.deepEqual(tokenCounts(h.state.session.high.getStats().tokens), sumTokens(firstUsage, secondUsage, ...newUsages, ...compactUsages))
  const compactRows = await ledgerRows(sid)
  assert.equal(compactRows.length, newUsages.length + compactUsages.length)
  assert.deepEqual(compactRows.filter((row) => row.purpose === 'compaction').map(tokenCounts), compactUsages.map(tokenCounts))
  await assertUsageReadOnly(h, expected)
  const afterCompact = (await h.call('chat:tree')).tree
  const first = afterCompact.nodes.find((node) => node.role === 'assistant' && node.preview.includes('COMPACT-INHERITED-FIRST-ANSWER'))
  assert.ok(first)
  fake.responder = (_prompt, context) => {
    const usage = reportedUsage(23, 11, 5, 3)
    branchUsages.push(usage)
    return { text: academicSummaryReply(context), usage }
  }
  const navigation = await h.call('chat:navigate-tree', { sessionId: sid, entryId: first.id, expectedLeafId: afterCompact.leafId, summarize: true })
  fake.responder = null
  assert.equal(navigation.ok, true, navigation.error)
  await h.flush()
  assert.ok(branchUsages.length >= 1 && branchUsages.length <= 2, 'actual branch summary dispatches a bounded provider request')
  const summary = h.state.session.high.manager.getEntry(navigation.navigation.summaryEntryId)
  assert.equal(summary?.type, 'branch_summary')
  assert.deepEqual(tokenCounts(summary.usage), sumTokens(...branchUsages))
  expected = sumTokens(...newUsages, ...compactUsages, ...branchUsages)
  assert.deepEqual(tokenCounts(navigation.snapshot.usage), expected, 'all-session total includes inactive requests, compaction and new branch summary exactly once')
  assert.deepEqual(tokenCounts(h.state.session.high.getStats().tokens), sumTokens(firstUsage, secondUsage, ...newUsages, ...compactUsages, ...branchUsages))
  const afterSummaryUsage = reportedUsage(37, 17, 3, 2)
  await h.send('AFTER-IDLE-SUMMARY', 'AFTER-IDLE-SUMMARY-ANSWER', afterSummaryUsage)
  expected = sumTokens(expected, afterSummaryUsage)
  const done = h.events.filter((event) => event.payload.type === 'done').at(-1).payload
  const projection = h.events.filter((event) => event.payload.type === 'ui_projection').at(-1).payload
  assert.deepEqual(tokenCounts(done.usage), tokenCounts(afterSummaryUsage), 'next turn delta excludes already completed idle summaries')
  assert.deepEqual(tokenCounts(done.sessionUsage), expected, 'completion carries canonical lifetime totals independently of turn deltas')
  assert.deepEqual(tokenCounts(projection.usage), expected, 'committed UI projection carries the same lifetime totals')
  const rows = await ledgerRows(sid)
  assert.equal(rows.length, newUsages.length + compactUsages.length + branchUsages.length + 1)
  assert.equal(new Set(rows.map((row) => row.requestId)).size, rows.length)
  assert.deepEqual(rows.filter((row) => row.purpose === 'branch-summary').map(tokenCounts), branchUsages.map(tokenCounts))
  for (const entry of entriesBefore) assert.deepEqual(h.state.session.high.manager.getEntry(entry.id), entry, 'summaries never rewrite inherited or newly paid original entries')
  const accounting = await accountingBytes(), sdkFile = h.state.session.high.manager.getSessionFile(), sdkBytes = await fs.readFile(sdkFile)
  const assertLegacyPreserved = await reopenThroughLegacy(h)
  for (let reopen = 0; reopen < 2; reopen++) {
    const activated = await h.call('sessions:activate', sid)
    assert.deepEqual(tokenCounts(activated.usage), expected)
    await assertUsageReadOnly(h, expected)
  }
  await assertLegacyPreserved()
  assert.deepEqual(await fs.readFile(sdkFile), sdkBytes)
  assert.deepEqual(await fs.readFile(parentFile), parentBytes)
  assert.deepEqual(await ledgerRows(parentId), parentRows)
  assert.deepEqual(await accountingBytes(), accounting, 'summary usage projection and repeated reopen never settle a second fee')
  assert.equal(fake.requests.length, 3 + newUsages.length + compactUsages.length + branchUsages.length)
  t.diagnostic(JSON.stringify({ provider: 'substitute only', storage: 'real isolated SDK/host files', compactionRequests: compactUsages.length,
    branchSummaryRequests: branchUsages.length, forkUsage: expected, inheritedAnchorOutsideActiveContext: true, originalEntries: 'unchanged', duplicateCharges: 0 }))
})

async function reopenThroughLegacy(h) {
  const parent = h.state.activeId, id = `legacy-${parent}`, messages = [{ role: 'user', content: 'LEGACY-ONLY-SEED', timestamp: 1 }]
  await store.writeSession({ id, title: 'Legacy handoff detour', project: '', projectId: '', workspaceDir: '', pinned: false, archived: false,
    createdAt: 1, updatedAt: 1, lastMessageAt: 1, messageCount: 1, messages, ui: uiFromTranscript(messages), rev: 0 }, 0)
  await h.call('sessions:activate', id)
  assert.equal(h.state.session.backend, 'legacy')
  const file = path.join(data, 'sessions', `${id}.json`), bytes = await fs.readFile(file)
  await h.call('sessions:activate', parent)
  assert.equal(h.state.session.backend, 'pi-session-manager')
  assert.doesNotMatch(JSON.stringify(h.state.session.messages), /LEGACY-ONLY-SEED/)
  return async () => assert.deepEqual(await fs.readFile(file), bytes, 'SDK handoff preserves the legacy detour byte for byte')
}

async function holdRebuildWriter(h, { fail = false } = {}) {
  const entered = deferred(), release = deferred(), sid = h.state.activeId
  let held = false
  const realFactory = h.state.createPiSessionStore
  h.state.createPiSessionStore = (...args) => {
    const pi = realFactory(...args), open = pi.open.bind(pi)
    pi.open = async (id) => {
      const handle = await open(id)
      if (id === sid && !held) {
        held = true
        const withWriter = handle.withWriter.bind(handle)
        handle.withWriter = (operation, expected) => withWriter(async (manager) => {
          entered.resolve()
          await release.promise
          if (fail) throw new Error('injected candidate initialization failure')
          return operation(manager)
        }, expected)
      }
      return handle
    }
    return pi
  }
  h.state.loadConfig = async () => structuredClone(h.cfg)
  h.state.saveConfig = async (patch) => structuredClone(Object.assign(h.cfg, patch))
  return { entered, release, sid }
}

for (const fail of [false, true]) test(fail
  ? 'C05 failed Pi ownership handoff rejects the waiting first send without fallback or provider dispatch'
  : 'C05 actual Pi permission rebuild holds writer ownership until first-send admission adopts the replacement', { timeout: 10000 }, async (t) => {
  const h = await harness(t)
  await h.send('seed before handoff', 'retained seed')
  const assertLegacyPreserved = await reopenThroughLegacy(h)
  const original = h.state.session, gate = await holdRebuildWriter(h, { fail })
  let oldPrompts = 0
  const prompt = original.prompt.bind(original)
  original.prompt = (...args) => { oldPrompts++; return prompt(...args) }
  const configChange = h.call('permission:set', 'confirm')
  const changed = configChange.then((value) => ({ value }), (error) => ({ error }))
  await gate.entered.promise
  const before = fake.requests.length
  fake.queue = [{ text: 'first send after ownership handoff' }]
  const sending = h.call('chat:send', { text: 'PI_UI_SLOW first after permission' })
    .then((value) => ({ value }), (error) => ({ error }))
  // Hold the actual SDK writer, rather than delaying a mock response or removing a lock.
  // The bound is only a scheduling observation; release is controlled by this test.
  await Promise.race([sending, new Promise((resolve) => setTimeout(resolve, 100))])
  const whileHeld = { oldPrompts, requests: fake.requests.length }
  gate.release.resolve()
  const [configResult, sendResult] = await Promise.all([changed, sending])
  assert.equal(whileHeld.oldPrompts, 0, 'old runtime must never enter prompt during candidate ownership')
  assert.equal(whileHeld.requests, before)
  if (fail) {
    assert.match(String(configResult.error), /injected candidate initialization failure/)
    assert.match(String(sendResult.error ?? sendResult.value?.error), /injected candidate initialization failure/)
    assert.equal(fake.requests.length, before)
    assert.equal(h.state.session, original, 'failed initialization never creates a legacy fallback or replays the prompt')
  } else {
    assert.equal(configResult.error, undefined)
    assert.equal(sendResult.value?.ok, true, JSON.stringify(sendResult))
    assert.notEqual(h.state.session, original)
    assert.equal(h.state.session.cfg.permission, 'confirm')
    assert.equal(fake.requests.length, before + 1)
    await h.flush()
    assert.equal(h.state.session.currentRun.status, 'done')
    const disk = await store.readSession(gate.sid)
    assert.match(JSON.stringify(disk.messages), /retained seed.*first send after ownership handoff/)
    assert.ok(!h.logs.some((line) => /writer lock|STALE_SNAPSHOT|初始化失败/.test(line)), h.logs.join('\n'))
  }
  await assertLegacyPreserved()
})

test('C05 actual model handoff after legacy return admits first send only on the replacement SDK writer', { timeout: 10000 }, async (t) => {
  const h = await harness(t)
  await h.send('seed before model handoff', 'retained model seed')
  const assertLegacyPreserved = await reopenThroughLegacy(h)
  const original = h.state.session, gate = await holdRebuildWriter(h)
  let oldPrompts = 0
  const prompt = original.prompt.bind(original)
  original.prompt = (...args) => { oldPrompts++; return prompt(...args) }
  // The shared provider substitute resolves its selected model from fake.model.
  fake.models = [fake.model]
  fake.model = { ...fake.model, id: 'bridge-b' }
  const changing = h.call('model:set', h.modelB).then((value) => ({ value }), (error) => ({ error }))
  await gate.entered.promise
  const before = fake.requests.length
  fake.queue = [{ text: 'first response after model handoff' }]
  const sending = h.call('chat:send', { text: 'first after model handoff' })
    .then((value) => ({ value }), (error) => ({ error }))
  await Promise.race([sending, new Promise((resolve) => setTimeout(resolve, 100))])
  const whileHeld = { oldPrompts, requests: fake.requests.length }
  gate.release.resolve()
  const [changeResult, sendResult] = await Promise.all([changing, sending])
  assert.equal(whileHeld.oldPrompts, 0, 'model handoff must not admit a prompt on the old SDK snapshot')
  assert.equal(whileHeld.requests, before)
  assert.equal(changeResult.error, undefined)
  assert.equal(sendResult.value?.ok, true, JSON.stringify(sendResult))
  assert.notEqual(h.state.session, original)
  assert.equal(h.state.session.cfg.llm.model, 'bridge-b')
  assert.equal(fake.requests.length, before + 1)
  assert.equal(fake.requests.at(-1).model.id, 'bridge-b')
  await h.flush()
  assert.equal(h.state.session.currentRun.status, 'done')
  await h.call('sessions:activate', gate.sid)
  assert.equal(h.state.session.cfg.llm.model, 'bridge-b')
  assert.match(JSON.stringify(h.state.session.messages), /retained model seed.*first response after model handoff/)
  assert.ok(!h.logs.some((line) => /writer lock|STALE_SNAPSHOT|初始化失败/.test(line)), h.logs.join('\n'))
  await assertLegacyPreserved()
})

async function checkRefreshHandoff(t, trigger) {
  const h = await harness(t)
  await h.send('seed before refresh handoff', 'retained refresh seed')
  const original = h.state.session, gate = await holdRebuildWriter(h)
  let oldPrompts = 0
  const prompt = original.prompt.bind(original)
  original.prompt = (...args) => { oldPrompts++; return prompt(...args) }
  const changing = trigger(h).then((value) => ({ value }), (error) => ({ error }))
  await gate.entered.promise
  const before = fake.requests.length
  fake.queue = [{ text: 'first response after refresh handoff' }]
  const sending = h.call('chat:send', { text: 'first after refresh handoff' })
    .then((value) => ({ value }), (error) => ({ error }))
  await Promise.race([sending, new Promise((resolve) => setTimeout(resolve, 100))])
  const whileHeld = { oldPrompts, requests: fake.requests.length }
  gate.release.resolve()
  const [changeResult, sendResult] = await Promise.all([changing, sending])
  assert.equal(whileHeld.oldPrompts, 0, 'refresh must not admit a prompt on the old SDK snapshot')
  assert.equal(whileHeld.requests, before)
  assert.equal(changeResult.error, undefined)
  assert.equal(sendResult.value?.ok, true, JSON.stringify(sendResult))
  assert.notEqual(h.state.session, original)
  assert.equal(fake.requests.length, before + 1)
  await h.flush()
  assert.equal(h.state.session.currentRun.status, 'done')
  assert.equal(h.state.taskToolsDirty, false)
  assert.match(JSON.stringify((await store.readSession(gate.sid)).messages), /retained refresh seed.*first response after refresh handoff/)
  assert.ok(!h.logs.some((line) => /writer lock|STALE_SNAPSHOT|初始化失败/.test(line)), h.logs.join('\n'))
  return h
}

test('C05 actual resource refresh hands SDK ownership to the waiting first send', { timeout: 10000 }, async (t) => {
  await checkRefreshHandoff(t, (h) => h.state.taskToolsChanged())
})

test('C05 actual workspace patch hands SDK ownership to the waiting first send', { timeout: 10000 }, async (t) => {
  const workspace = await fs.mkdtemp(path.join(root, 'workspace-handoff-'))
  const h = await checkRefreshHandoff(t, (h) => h.call('sessions:patch', { id: h.state.activeId, workspaceDir: workspace }))
  assert.equal(h.state.activeWorkspaceDir, workspace)
  assert.equal(h.state.session.roots[0], workspace)
  assert.equal((await store.readSession(h.state.activeId)).workspaceDir, workspace)
})

test('C05 pending Pi handoff keeps immediate permission tightening, abort and another session reachable', { timeout: 10000 }, async (t) => {
  const h = await harness(t)
  await h.send('seed before pending handoff', 'retained pending seed')
  const original = h.state.session, gate = await holdRebuildWriter(h)
  const loosening = h.call('permission:set', 'confirm').then((value) => ({ value }), (error) => ({ error }))
  await gate.entered.promise
  const before = fake.requests.length
  let tightened = false
  const setPermission = original.setPermission.bind(original)
  original.setPermission = (mode) => { if (mode === 'plan') tightened = true; return setPermission(mode) }
  const tightening = h.call('permission:set', 'plan').then((value) => ({ value }), (error) => ({ error }))
  const waiting = h.call('chat:send', { text: 'must not follow another session' })
    .then((value) => ({ value }), (error) => ({ error }))
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(tightened, true, 'queued configuration must tighten the live policy immediately')
  assert.equal(await h.call('chat:abort'), true)
  const created = await h.call('sessions:new', { workspaceDir: h.state.activeWorkspaceDir })
  const another = h.state.session
  assert.notEqual(created.id, gate.sid)
  fake.queue = [{ text: 'another session remains reachable' }]
  const sent = await h.call('chat:send', { text: 'another session question' })
  assert.equal(sent.ok, true)
  await h.flush()
  assert.equal(fake.requests.length, before + 1)
  gate.release.resolve()
  const [first, second, oldSend] = await Promise.all([loosening, tightening, waiting])
  assert.equal(first.error, undefined)
  assert.equal(second.error, undefined)
  assert.match(String(oldSend.error ?? oldSend.value?.error), /会话已切换/)
  assert.equal(h.state.session, another)
  assert.equal(h.state.activeId, created.id)
  assert.equal(fake.requests.length, before + 1, 'old waiting send is never replayed on the new session')
  assert.equal(h.state.session.currentRun.status, 'done')
  assert.ok(!h.logs.some((line) => /writer lock|STALE_SNAPSHOT|初始化失败/.test(line)), h.logs.join('\n'))
})

for (const switchModel of [false, true]) test(`metadata actual IPC/factory: first-turn automatic title → ${switchModel ? 'bridge-a to bridge-b → ' : ''}second send persists without CAS conflict`, async (t) => {
  const h = await harness(t), sid = h.state.activeId
  // Same ordering as renderer send(): placeholder title patch before chat:send.
  await h.call('sessions:patch', { id: sid, title: 'Automatic first question title' })
  await h.send('FIRST-QUESTION', 'FIRST-ANSWER')
  await h.call('sessions:save', { ui: uiFromTranscript(h.state.session.messages) })
  if (switchModel) {
    const before = h.state.session
    fake.models = [fake.model]
    fake.model = { ...fake.model, id: 'bridge-b' }
    await h.call('model:set', h.modelB)
    assert.notEqual(h.state.session, before)
    assert.equal(h.state.session.cfg.llm.model, 'bridge-b')
  }
  await h.send('SECOND-QUESTION', 'SECOND-ANSWER')
  const disk = await store.readSession(sid)
  assert.equal(disk.title, 'Automatic first question title')
  assert.match(JSON.stringify(disk.messages), /FIRST-QUESTION[\s\S]*FIRST-ANSWER[\s\S]*SECOND-QUESTION[\s\S]*SECOND-ANSWER/)
  assert.match(JSON.stringify(disk.ui), /SECOND-ANSWER/)
  assert.match(seenText(fake.requests[1]), /FIRST-QUESTION[\s\S]*FIRST-ANSWER/)
  assert.deepEqual(disk.model, switchModel ? h.modelB : null)
  const sdkBytes = await fs.readFile(h.state.session.high.manager.getSessionFile())
  await h.call('sessions:activate', sid)
  assert.deepEqual(plain(h.state.activeUi), plain(disk.ui))
  assert.deepEqual(plain(h.state.session.messages), disk.messages)
  assert.deepEqual(await fs.readFile(h.state.session.high.manager.getSessionFile()), sdkBytes)
  assert.equal(fake.requests.length, 2)
  if (switchModel) {
    assert.deepEqual(fake.requests.map((request) => request.model.id), ['bridge-a', 'bridge-b'])
    const tree = (await h.call('chat:tree')).tree
    const firstAnswer = tree.nodes.find((node) => node.role === 'assistant' && node.preview.includes('FIRST-ANSWER'))
    const result = await h.call('chat:navigate-tree', { sessionId: sid, entryId: firstAnswer.id,
      expectedLeafId: tree.leafId, summarize: false })
    assert.equal(result.ok, true, result.error)
    assert.match(JSON.stringify(result.snapshot.ui), /FIRST-ANSWER/)
    assert.doesNotMatch(JSON.stringify(result.snapshot.ui), /SECOND-/)
    assert.deepEqual(plain(result.snapshot.model), h.modelB, 'navigation retains current explicitly selected billing model')
    await h.flush()
    await h.call('sessions:activate', sid)
    assert.equal(h.state.session.cfg.llm.model, 'bridge-b')
    assert.doesNotMatch(JSON.stringify(h.state.activeUi), /SECOND-/)
    assert.equal(fake.requests.length, 2, 'non-summary navigation makes no model request')
  }
  await h.drain()
  t.diagnostic(JSON.stringify({ switchModel, rev: disk.rev, requests: 2, shutdown: 'pass', provider: 'substitute only', storage: 'real isolated SDK/host files', reopen: 'pass', navigation: switchModel ? 'pass; explicit model retained' : 'not requested', persistenceErrors: h.logs.filter((line) => /落盘失败/.test(line)) }))
})

test('metadata actual IPC serializes concurrent metadata and queued transcript without stale SDK/UI or metadata overwrite', async (t) => {
  const h = await harness(t), sid = h.state.activeId
  await h.send('CONCURRENT-QUESTION', 'CONCURRENT-ANSWER')
  const messages = structuredClone(h.state.session.messages)
  const ui = plain(uiFromTranscript(h.state.session.uiMessages))
  ui.at(-1).elapsedMs = 12345
  const annotatedId = ui.at(-1).id
  const sdkFile = h.state.session.high.manager.getSessionFile(), sdkBefore = await fs.readFile(sdkFile)
  const gate = deferred(), entered = deferred(), originalWrite = h.state.writeSession
  let first = true
  h.state.writeSession = async (...args) => {
    if (first) { first = false; entered.resolve(); await gate.promise }
    return originalWrite(...args)
  }
  const firstSave = h.call('sessions:save', { ui })
  await entered.promise
  const patch = h.call('sessions:patch', { id: sid, title: 'Concurrent title', projectId: 'concurrent-project', pinned: true, archived: true })
  const secondSave = h.call('sessions:save', { ui })
  gate.resolve()
  await Promise.all([firstSave, patch, secondSave])
  await h.flush()
  const disk = await store.readSession(sid)
  assert.equal(disk.title, 'Concurrent title'); assert.equal(disk.projectId, 'concurrent-project')
  assert.equal(disk.pinned, true); assert.equal(disk.archived, true)
  assert.deepEqual(plain(disk.ui), ui)
  assert.equal(disk.ui.at(-1).id, annotatedId)
  assert.equal(disk.ui.at(-1).elapsedMs, 12345)
  assert.deepEqual(disk.messages, messages)
  assert.deepEqual(await fs.readFile(sdkFile), sdkBefore, 'metadata never rewrites SDK history')
  assert.deepEqual(plain(h.state.activeUi), ui)
  t.diagnostic('Blocked real host write → metadata patch → already-captured UI save: all commits succeed; SDK bytes unchanged; newest metadata and renderer row IDs retained')
})

test('metadata actual navigation reports committed SDK branch and reopen requirement when host CAS fails', async (t) => {
  const h = await harness(t), sid = h.state.activeId
  await h.send('NAV-FIRST', 'NAV-FIRST-ANSWER')
  await h.send('NAV-SECOND', 'NAV-SECOND-ANSWER')
  const tree = (await h.call('chat:tree')).tree
  const first = tree.nodes.find((node) => node.role === 'assistant' && node.preview.includes('NAV-FIRST-ANSWER'))
  const external = await store.readSession(sid)
  await store.writeSession({ ...external, title: 'External metadata' }, external.rev)
  const file = path.join(data, 'sessions', `${sid}.json`), bytes = await fs.readFile(file)
  const result = await h.call('chat:navigate-tree', { sessionId: sid, entryId: first.id, expectedLeafId: tree.leafId, summarize: false })
  assert.equal(result.ok, false)
  assert.equal(result.historyCommitted, true); assert.equal(result.requiresReopen, true)
  assert.match(result.error, /历史节点已切换[\s\S]*重新打开/)
  assert.notEqual(result.navigation.leafId, tree.leafId)
  assert.match(JSON.stringify(result.snapshot.ui), /NAV-FIRST-ANSWER/)
  assert.doesNotMatch(JSON.stringify(result.snapshot.ui), /NAV-SECOND/)
  assert.deepEqual(await fs.readFile(file), bytes, 'host CAS rejection does not overwrite external metadata/UI')
  await h.call('sessions:activate', sid)
  assert.doesNotMatch(JSON.stringify(h.state.session.messages), /NAV-SECOND/)
  assert.equal(fake.requests.length, 2)
  t.diagnostic('SDK branch really commits; host CAS rejects unchanged side-record bytes; result carries actual tree/UI, historyCommitted=true and requiresReopen=true')
})

test('metadata actual IPC cannot adopt an external CAS revision or overwrite external legacy history/UI', async (t) => {
  const h = await harness(t)
  const id = 'external-cas', messages = [{ role: 'user', content: 'ORIGINAL', timestamp: 1 }]
  await store.writeSession({ id, title: 'Original', project: '', projectId: '', workspaceDir: '', pinned: false, archived: false,
    createdAt: 1, updatedAt: 1, lastMessageAt: 1, messageCount: 1, messages, ui: uiFromTranscript(messages), rev: 0 }, 0)
  await h.call('sessions:activate', id)
  const owner = h.state.sessionOwners.get(id), ownedRev = owner.rev
  const external = await store.readSession(id)
  external.messages.push({ role: 'assistant', content: 'EXTERNAL-NEW-HISTORY', timestamp: 2 })
  external.ui = uiFromTranscript(external.messages)
  assert.equal((await store.writeSession(external, external.rev)).ok, true)
  const file = path.join(data, 'sessions', `${id}.json`), bytes = await fs.readFile(file)
  await assert.rejects(h.call('sessions:save', { ui: [] }), /已被更新/)
  await assert.rejects(h.call('sessions:patch', { id, title: 'Must not mask conflict' }), /已被更新/)
  await assert.rejects(h.call('sessions:save', { ui: [] }), /已被更新/)
  assert.equal(owner.rev, ownedRev)
  assert.deepEqual(await fs.readFile(file), bytes)
  assert.equal(h.writes.filter((write) => write.record.id === id && !write.result.ok).length, 3, 'one CAS attempt per rejected operation, no retry')
  await assert.rejects(h.drain(), (error) => error.code === 'SHUTDOWN_DRAIN_FAILED', 'failed persistence rejects shutdown promptly instead of hanging or hiding the conflict')
  t.diagnostic('External real legacy write retains newer history/UI bytes; save → metadata patch → save all reject; writer never adopts external rev; drain explicitly rejects SHUTDOWN_DRAIN_FAILED')
})
