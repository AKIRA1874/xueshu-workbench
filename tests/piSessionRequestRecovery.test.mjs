import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import fsSync from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { installFakeModel, until, seenText } from './helpers/fakeModel.mjs'
import { createRollbackPhases, createRollbackTaskAccounting, runRollbackProgramChain, verifyRollbackTaskAccounting } from '../scripts/pi-program-rollback-history.mjs'
import { createDisabledMcpServers } from '../scripts/verify-packaged-pointer-isolation.mjs'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-session-request-recovery-'))
const workspace = path.join(root, 'workspace')
process.env.XUESHU_DATA_ROOT = path.join(root, 'data')
process.env.XUESHU_DATA_DIR = process.env.XUESHU_DATA_ROOT
process.env.APPDATA = path.join(root, 'appdata')
await fs.mkdir(workspace, { recursive: true })
const fake = await installFakeModel()
const { DEFAULT_CONFIG } = await import('../src/main/config.ts')
const { ChatSession } = await import('../src/engine/session.ts')
const { createPiSessionStore } = await import('../src/main/piSessionStore.ts')
const { beginRequest, settleRequest } = await import('../src/pi/requestReceipts.ts')
const { taskStore, getTask } = await import('../src/main/taskRuns.ts')
const { createTaskRun, transitionTaskRun } = await import('../src/shared/taskRun.ts')
const { emptyTaskBudget, budgetTokens } = await import('../src/pi/taskBudget.ts')
const store = createPiSessionStore({ dataDir: process.env.XUESHU_DATA_ROOT })
const sessions = []
let sequence = 0
const config = { ...DEFAULT_CONFIG, permission: 'full', workspace: { roots: [workspace], defaultRoot: workspace },
  runtime: { ...DEFAULT_CONFIG.runtime, telemetry: false, maxTurns: 30, tokenBudget: 1000000 } }
after(async () => {
  for (const session of sessions) await session.dispose().catch(() => {})
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 })
})
function reset() { fake.queue = []; fake.requests = []; fake.responder = null }
async function attach(handle, { callbacks = {}, cfg = config, ready = true } = {}) {
  let writer = Promise.resolve()
  const session = new ChatSession(cfg, { onDelta() {}, onToolStart() {}, onToolEnd() {}, onDone() {}, onConfirm: async () => true, ...callbacks },
    () => {}, [], [workspace], handle.manifest.sid, [], '', '', {
      sessionManager: handle.manager,
      withWriter: (operation) => {
        const pending = writer.then(() => handle.withWriter(operation))
        writer = pending.catch(() => {})
        return pending
      }, flush: () => writer, close: () => handle.close(),
    })
  sessions.push(session)
  if (ready) {
    await session.ready()
    session.high.settingsManager.applyOverrides({ compaction: { enabled: false } })
  }
  return session
}
async function receipts(sid) {
  const dir = path.join(process.env.XUESHU_DATA_ROOT, 'pi', 'requests')
  return (await Promise.all((await fs.readdir(dir)).filter((name) => name.endsWith('.json')).map(async (name) =>
    JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'))))).filter((row) => row.sessionId === sid)
}
async function seed(sid, { inputEstimate = 300, ledgerBeforeReceipt = false } = {}) {
  const handle = await store.create(sid, workspace)
  let run = transitionTaskRun(createTaskRun({ sessionId: sid, title: 'interrupted', prompt: 'interrupted' }), 'running')
  run = { ...run, budget: emptyTaskBudget(run.id) }
  await taskStore().save(run)
  await handle.withWriter((manager) => manager.appendMessage({ role: 'user', content: run.prompt, timestamp: run.createdAt }))
  const receipt = await beginRequest({ sessionId: sid, taskRunId: run.id, provider: fake.model.provider, model: fake.model.id,
    purpose: 'conversation', attempt: 0, inputEstimate })
  if (ledgerBeforeReceipt) {
    await settleRequest(receipt, { input: 17, output: 3, cacheRead: 2, cacheWrite: 1 })
    const { root: ignored, ...pending } = receipt
    await fs.writeFile(path.join(receipt.root, 'pi', 'requests', `${receipt.requestId}.json`), JSON.stringify(pending))
  }
  await handle.close()
  return { run, receipt }
}

test('D04 production SDK retry defaults are finite and request attempts remain attached across a tool turn', async () => {
  reset()
  const sid = `attempt-${++sequence}`
  const session = await attach(await store.create(sid, workspace))
  const defaults = session.high.settingsManager.getRetrySettings()
  assert.equal(defaults.enabled, true)
  assert.equal(defaults.maxRetries, 3)
  session.high.settingsManager.applyOverrides({ retry: { ...defaults, baseDelayMs: 1 } })
  fake.queue = [{ error: '429 rate limit exceeded' }, { error: '503 service unavailable' },
    { toolCalls: [{ name: 'list_dir', args: { path: workspace } }] }, { text: 'finished after tool' }]
  await session.prompt('retry then inspect')
  const rows = (await receipts(sid)).sort((a, b) => a.createdAt - b.createdAt)
  assert.deepEqual(rows.map((row) => row.attempt), [0, 1, 2, 0])
  assert.ok(rows.every((row) => row.purpose === 'conversation' && row.taskRunId === session.currentRun.id))
})

test('D04 transient network and 5xx retries stop at the SDK limit; auth is terminal', async () => {
  for (const error of ['fetch failed', '503 service unavailable', '401 unauthorized invalid API key']) {
    reset()
    const sid = `bounded-${++sequence}`
    const session = await attach(await store.create(sid, workspace))
    session.high.settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } })
    fake.responder = () => ({ error })
    await session.prompt(`boundary ${error}`)
    assert.equal(fake.requests.length, error.startsWith('401') ? 1 : 3)
    const rows = await receipts(sid)
    assert.deepEqual(rows.map((row) => row.attempt).sort(), error.startsWith('401') ? [0] : [0, 1, 2])
  }
})

test('P0 activation recovers pending intents and authoritative ledger-before-receipt before continue; second activation is idempotent', async () => {
  for (const ledgerBeforeReceipt of [false, true]) {
    reset()
    const sid = `recover-${++sequence}`
    const { run } = await seed(sid, { ledgerBeforeReceipt })
    const session = await attach(await store.open(sid))
    const rows = await receipts(sid)
    assert.equal(rows[0].status, 'settled', 'ready must settle pending request without test-side recovery')
    assert.equal(session.currentRun.id, run.id)
    assert.equal(session.captureRuntimeState().budget.requests, 1)
    assert.ok(budgetTokens(session.captureRuntimeState().budget) >= (ledgerBeforeReceipt ? 23 : 300))
    const expectedUsage = ledgerBeforeReceipt ? { input: 17, output: 3, cacheRead: 2, cacheWrite: 1 } : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    for (const [key, value] of Object.entries(expectedUsage)) {
      assert.equal(session.captureRuntimeState().budget[key], value, `${key} contains provider-reported tokens only`)
      assert.equal(session.currentRun.usage[key], value)
    }
    assert.equal(session.captureRuntimeState().budget.estimatedTokens, ledgerBeforeReceipt ? 0 : 300)
    const before = session.captureRuntimeState().budget
    await session.restoreTaskRun()
    assert.deepEqual(session.captureRuntimeState().budget, before)
    await session.dispose()
    const reopened = await attach(await store.open(sid))
    assert.deepEqual(reopened.captureRuntimeState().budget, before)
    assert.equal((await getTask(run.id)).budget.requests, 1)
    fake.queue = [{ text: 'continued exactly once' }]
    await reopened.continueRun()
    assert.equal(fake.requests.length, 1)
    assert.equal(reopened.captureRuntimeState().budget.requests, 2)
  }
})

test('C03 recovery keeps estimated receipts separate from provider token columns across disk reopen', async () => {
  reset()
  const sid = `recover-estimated-${++sequence}`
  const { run } = await seed(sid, { inputEstimate: 0 })
  const intent = { sessionId: sid, taskRunId: run.id, provider: fake.model.provider, model: fake.model.id, purpose: 'conversation', attempt: 0 }
  await settleRequest(await beginRequest(intent), { input: 17, output: 3, cacheRead: 2, cacheWrite: 1 })
  await settleRequest(await beginRequest(intent), { usage: { input: 11, output: 2, cacheRead: 3, cacheWrite: 4 }, estimated: true })
  const session = await attach(await store.open(sid))
  const expected = { runId: run.id, requests: 3, input: 17, output: 3, cacheRead: 2, cacheWrite: 1, estimatedTokens: 21 }
  assert.deepEqual(session.captureRuntimeState().budget, expected, 'an unknown zero-token request reserves one estimated token')
  const rows = await receipts(sid)
  assert.equal(rows.filter((row) => row.usage.estimated).length, 2)
  assert.equal(rows.filter((row) => !row.usage.estimated).length, 1)
  const before = JSON.stringify(rows)
  await session.dispose()
  const reopened = await attach(await store.open(sid))
  assert.deepEqual(reopened.captureRuntimeState().budget, expected)
  const saved = await getTask(run.id)
  assert.deepEqual(saved.budget, expected)
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) assert.equal(saved.usage[key], expected[key])
  assert.equal(JSON.stringify(await receipts(sid)), before, 'budget recovery does not rewrite immutable settled receipts')
  assert.equal(fake.requests.length, 0)
})

for (const savedEstimate of [7, 27, 41]) test(`H05 rollback accounting preserves receipt high water across real SDK activation (saved estimate ${savedEstimate})`, async () => {
  reset()
  const sid = `rollback-accounting-${++sequence}`
  const handle = await store.create(sid, workspace)
  await handle.withWriter(manager => manager.appendMessage({ role: 'user', content: 'Unrelated retained history', timestamp: 100 }))
  const run = createTaskRun({ id: `rollback-budget-${sequence}`, sessionId: sid, title: 'Synthetic rollback history',
    prompt: 'Never replay this isolated fixture task', status: 'paused', now: 1000 })
  run.steps = [{ id: `${run.id}-pending`, index: 0, title: 'Must stay unexecuted', status: 'pending', tool: 'write_file' }]
  run.stepSeq = 1
  run.eventCount = 1
  const receipt = await settleRequest(await beginRequest({ sessionId: sid, taskRunId: run.id, provider: 'fixture-disabled',
    model: 'never-request', purpose: 'm24-synthetic-history-no-dispatch', inputEstimate: 17 }),
  { usage: { input: 17, output: 5, cacheRead: 3, cacheWrite: 2 }, estimated: true, durationMs: 0 })
  Object.assign(run, createRollbackTaskAccounting(run.id, receipt))
  assert.equal(run.budget.estimatedTokens, 27, 'The fixture floor includes input, output and both cache columns')
  run.budget.estimatedTokens = savedEstimate
  await taskStore().save(run)
  await taskStore().appendEvent({ id: `${run.id}_1`, runId: run.id, seq: 1, at: 1000, type: 'created', data: { fixture: true } })
  await handle.close()
  const root = process.env.XUESHU_DATA_ROOT
  const protectedFiles = [path.join(root, 'pi', 'requests', `${receipt.requestId}.json`), path.join(root, 'pi', 'costs.jsonl'),
    path.join(root, 'tasks', `${run.id}.events.jsonl`)]
  const beforeFiles = await Promise.all(protectedFiles.map(file => fs.readFile(file)))
  const cfg = { ...config, providers: [], mcpServers: createDisabledMcpServers() }
  const expected = { ...run, budget: { ...run.budget, estimatedTokens: Math.max(savedEstimate, 27) } }
  for (let activation = 0; activation < 2; activation++) {
    const session = await attach(await store.open(sid), { cfg })
    assert.deepEqual(session.captureRuntimeState().budget, expected.budget)
    assert.deepEqual(await getTask(run.id), expected, 'Activation only raises a stale estimate to its durable receipt floor')
    assert.equal(fake.requests.length, 0, 'Accounting recovery must not dispatch even to the model double')
    await session.dispose()
  }
  const persisted = await getTask(run.id)
  if (savedEstimate === 7) {
    assert.throws(() => verifyRollbackTaskAccounting(run, persisted), /changed historical budget/,
      'Reproduce the original 7 -> 27 failure without weakening exact preservation')
  } else verifyRollbackTaskAccounting(run, persisted)
  assert.deepEqual(await Promise.all(protectedFiles.map(file => fs.readFile(file))), beforeFiles,
    'Repeated activation must preserve settled receipt, ledger and task events byte for byte')

  if (savedEstimate === 27) {
    // Mutate real persisted business state, not assertion inputs alone. Each
    // zero-exit-like verification leg must fail before any later leg can start.
    for (const [field, value] of [['estimatedTokens', 0], ['estimatedTokens', 26], ['estimatedTokens', 28], ['requests', 3]]) {
      const corrupted = structuredClone(persisted)
      corrupted.budget[field] = value
      await taskStore().save(corrupted)
      const phases = createRollbackPhases(true)
      await assert.rejects(runRollbackProgramChain({ hasCandidate: true, phases,
        upgrade: async () => { verifyRollbackTaskAccounting(persisted, await getTask(run.id)); return { exit: { code: 0 } } },
        rollback: () => assert.fail('Old program must not launch after accounting corruption'),
        returnCandidate: () => assert.fail('Candidate return must not launch after accounting corruption') }), /changed historical budget/)
      assert.deepEqual(Object.values(phases).map(phase => phase.status), ['fail', 'skip', 'skip'])
      assert.equal((await getTask(run.id)).budget[field], value, 'Failure must retain the corrupted state for diagnosis')
    }
    await taskStore().save(persisted)
    verifyRollbackTaskAccounting(persisted, await getTask(run.id))
  }
})

test('P0 activation recovers a settled receipt even if the previous recovery crashed before saving the task budget', async () => {
  reset()
  const sid = `recover-settled-${++sequence}`
  const { run, receipt } = await seed(sid)
  await settleRequest(receipt)
  const session = await attach(await store.open(sid), { cfg: { ...config, runtime: { ...config.runtime, maxTurns: 1 } } })
  assert.equal(session.currentRun.id, run.id)
  assert.equal(session.captureRuntimeState().budget.requests, 1)
  fake.queue = [{ text: 'must not send' }]
  await session.continueRun()
  assert.equal(fake.requests.length, 0)
})

test('P0 recovery storage failure explicitly rejects ready, prompt and continue without provider dispatch', async () => {
  reset()
  const sid = `recover-fail-${++sequence}`
  await seed(sid)
  const original = fsSync.renameSync
  const originalAsync = fs.rename
  const rejectRename = (...args) => {
    if (String(args[1]).includes(`${path.sep}pi${path.sep}requests${path.sep}`)) throw Object.assign(new Error('injected recovery EIO'), { code: 'EIO' })
    return original(...args)
  }
  fsSync.renameSync = rejectRename
  fs.rename = async (...args) => {
    if (String(args[1]).includes(`${path.sep}pi${path.sep}requests${path.sep}`)) throw Object.assign(new Error('injected recovery EIO'), { code: 'EIO' })
    return originalAsync(...args)
  }
  syncBuiltinESMExports()
  try {
    const session = await attach(await store.open(sid), { ready: false })
    await assert.rejects(session.ready(), /recovery|恢复|EIO/i)
    await assert.rejects(session.prompt('must not send'), /recovery|恢复|EIO/i)
    await assert.rejects(session.continueRun(), /recovery|恢复|EIO/i)
    assert.equal(fake.requests.length, 0)
  } finally { fsSync.renameSync = original; fs.rename = originalAsync; syncBuiltinESMExports() }
})

test('settled UI projection follows onDone, host transcript completion and writer commit, with actual SDK entry IDs', async () => {
  reset()
  const sid = `ui-commit-${++sequence}`
  const handle = await store.create(sid, workspace)
  const order = []
  let release
  const barrier = new Promise((resolve) => { release = resolve })
  const projections = []
  const session = await attach(handle, { callbacks: {
    onDone() { order.push('done') },
    async onTranscript() { order.push('transcript-start'); await barrier; order.push('transcript') },
    onUiMessages(messages) { order.push('ui'); projections.push(messages) },
  } })
  fake.queue = [{ text: 'stable UI answer' }]
  const pending = session.prompt('stable UI question')
  await until(() => order.includes('transcript-start'))
  assert.equal(projections.length, 0)
  release()
  await pending
  assert.equal(projections.length, 1)
  assert.equal(order.at(-1), 'ui')
  assert.ok(order.indexOf('done') >= 0 && order.indexOf('done') < order.indexOf('ui'))
  const disk = await store.readSnapshot(sid)
  const ids = new Set(disk.entries.map((entry) => entry.id))
  assert.ok(projections[0].filter((message) => ['user', 'assistant'].includes(message.role)).every((message) => ids.has(message.entryId)))
  assert.deepEqual(projections[0], session.uiMessages)
})

test('trusted tool context binds actual SDK entry and request and ignores caller-supplied ownership', async () => {
  reset()
  const sid = `context-${++sequence}`
  const session = await attach(await store.create(sid, workspace))
  fake.queue = [{ toolCalls: [{ id: 'context-parent', name: 'list_dir', args: { path: workspace } }] }, { text: 'context answer' }]
  await session.prompt('inspect context owner')
  const parent = session.getExecutionContext('context-parent')
  assert.ok(Object.isFrozen(parent))
  assert.equal(parent.sessionId, sid)
  assert.equal(parent.taskRunId, session.currentRun.id)
  const entry = session.historyManager.getEntry(parent.sdkEntryId)
  assert.ok(entry.message.content.some((part) => part.type === 'toolCall' && part.id === 'context-parent'))
  assert.ok((await receipts(sid)).some((row) => row.requestId === parent.requestId))
  const result = await session.executeApprovedTool('list_dir', { path: workspace }, undefined, {
    toolCallId: 'context-child', parentToolCallId: 'context-parent', sessionId: 'forged-session',
    taskRunId: 'forged-run', requestId: 'forged-request', sdkEntryId: 'forged-entry',
  })
  assert.equal(Boolean(result.isError), false)
  assert.deepEqual(session.getExecutionContext('context-child'), { ...parent, toolCallId: 'context-child', parentToolCallId: 'context-parent' })
})

test('C04 SDK queue append failure cannot dispatch a queued request before its identity is durable', async () => {
  reset()
  const sid = `queue-sdk-fail-${++sequence}`
  const session = await attach(await store.create(sid, workspace))
  fake.queue = [{ chunks: ['first'], delayMs: 80 }, { text: 'queue delivered' }]
  const pending = session.prompt('hold for durable queue')
  await until(() => fake.requests.length === 1)
  session.followUp('SDK-QUEUE-PERSIST-FAIL')
  const staleState = session.captureRuntimeState()
  const original = fsSync.appendFileSync
  let failures = 0
  fsSync.appendFileSync = (...args) => {
    if (String(args[1]).includes(staleState.queueItems[0].id)) {
      failures++
      throw Object.assign(new Error('injected queue append EIO'), { code: 'EIO' })
    }
    return original(...args)
  }
  syncBuiltinESMExports()
  try { await pending; await session.waitForIdle().catch(() => {}) }
  finally { fsSync.appendFileSync = original; syncBuiltinESMExports() }
  assert.ok(failures > 0)
  const sentBeforeRestart = fake.requests.filter((request) => request.messages.some((message) => message.queueId === staleState.queueItems[0].id)).length
  assert.equal(sentBeforeRestart, 0, 'SDK must not send an uncommitted consumed queue message')
  await session.dispose().catch(() => {})
  const reopened = await attach(await store.open(sid))
  reopened.adoptRuntimeState(staleState)
  fake.queue = [{ text: 'initial resume' }, { text: 'durable queued reply' }]
  await reopened.continueRun()
  assert.equal(fake.requests.filter((request) => request.messages.some((message) => message.queueId === staleState.queueItems[0].id)).length, 1,
    'restart dispatches the failed-to-persist queue delivery exactly once')
})

test('C04 consumed duplicate queue text survives failed host transcript persistence without being resent on reopen', async () => {
  reset()
  const sid = `queue-host-fail-${++sequence}`
  let failures = 0
  const session = await attach(await store.create(sid, workspace), { callbacks: {
    onTranscript(messages) {
      if (messages.some((message) => message.queueId)) { failures++; throw new Error('injected host state persistence failure') }
    },
  } })
  fake.queue = [{ chunks: ['first'], delayMs: 80 }, { text: 'queue consumed' }]
  const pending = session.prompt('hold turn open')
  await until(() => fake.requests.length === 1)
  session.followUp('DUPLICATE-TEXT')
  const staleState = session.captureRuntimeState()
  await pending
  assert.ok(failures > 0)
  await session.dispose()
  const reopened = await attach(await store.open(sid))
  reopened.adoptRuntimeState(staleState)
  assert.equal(reopened.queueStatus().queued, 0)
  fake.queue = [{ text: 'new task' }]
  const before = fake.requests.length
  await reopened.prompt('new task after reopen')
  assert.equal(fake.requests.length, before + 1)
  assert.equal(fake.requests.at(-1).messages.filter((message) => message.queueId === staleState.queueItems[0].id).length, 1)
  assert.equal(seenText(fake.requests.at(-1)).match(/DUPLICATE-TEXT/g)?.length, 1)
})
