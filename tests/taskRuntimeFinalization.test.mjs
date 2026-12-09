import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installFakeModel, until, seenText } from './helpers/fakeModel.mjs'
import { recoveryHistory, isRecoverySummary, enableSdkRecovery, persistedRecovery } from './helpers/contextRecovery.mjs'
import { mock, srcPath } from './helpers/ts-loader.mjs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-runtime-finalization-'))
process.env.XUESHU_DATA_ROOT = path.join(tmp, 'data')
process.env.XUESHU_DATA_DIR = process.env.XUESHU_DATA_ROOT
process.env.APPDATA = path.join(tmp, 'appdata')
const workspace = path.join(tmp, 'workspace')
await fs.mkdir(workspace, { recursive: true })
const sessions = []
after(async () => {
  await Promise.all(sessions.map((s) => s.waitForIdle()))
  await new Promise((resolve) => setTimeout(resolve, 150))
  await fs.rm(tmp, { recursive: true, force: true })
})
const fake = await installFakeModel()

// Inject only deriveContext's return flags, keeping real ChatSession, request transport,
// budget, tool execution, and persistence. Tiny projected messages deliberately fit:
// a flag-only gate regression must not be masked by the independent token-size gate.
globalThis.__finalizationContext = { fault: null, calls: [] }
const contextFile = srcPath('pi', 'context.ts')
let contextSource = await fs.readFile(contextFile, 'utf8')
const contextAnchor = '  const window = Number.isFinite(contextWindow)'
assert.equal(contextSource.split(contextAnchor).length, 2, 'deriveContext injection anchor is unique')
contextSource = contextSource.replace(contextAnchor, `  const probe = (globalThis as any).__finalizationContext
  if (probe) {
    probe.calls.push({ force: Boolean(options.force) })
    const fault = typeof probe.fault === 'function' ? probe.fault(options) : probe.fault
    if (fault) return { messages: [], state: { version: 1, beforeTokens: 0, afterTokens: 0, reservedTokens: 0, summaryCost: 0 },
      ...(fault === 'error' ? { error: 'injected deriveContext error' } : { overflow: { reason: 'budget_exceeded', contextWindow, tokens: 0, reservedTokens: 0 } }) }
  }
${contextAnchor}`)
mock(contextFile, contextSource)

// Optional, isolated fault re-injection proves these assertions fail against the
// pre-fix behavior; never modify application sources or another agent's tests.
const mutant = process.env.HEIMAO_FINALIZATION_MUTANT
if (mutant && mutant !== 'ledger') {
  const file = srcPath('engine', 'session.ts')
  let source = await fs.readFile(file, 'utf8')
  const mutations = {
    cancel: ["if (this.run && ['done', 'cancelled'].includes(this.run.status)) throw new Error('任务已结束，不能继续')", '/* terminal guard removed */'],
    commit: ['catch (error) { this.codemodeStore = previous; throw error }', 'catch (error) { throw error }'],
    gate: ["derived.error || ('overflow' in derived && derived.overflow) || ", '']
  }
  assert.ok(mutations[mutant], 'known finalization mutant')
  const [before, replacement] = mutations[mutant]
  assert.ok(source.includes(before), `${mutant} mutation anchor exists`)
  source = source.replaceAll(before, replacement)
  if (mutant === 'retry') source = source.replace('attempt === 0 && isContextOverflow', 'attempt < 2 && isContextOverflow')
  mock(file, source)
}
if (mutant === 'ledger') {
  const file = srcPath('pi', 'ledger.ts')
  const source = await fs.readFile(file, 'utf8')
  const before = '...(entry.requestId ? { requestId: entry.requestId } : {}),'
  assert.ok(source.includes(before), 'ledger mutation anchor exists')
  mock(file, source.replace(before, ''))
}

const { DEFAULT_CONFIG, dataDir } = await import('../src/main/config.ts')
const { ChatSession } = await import('../src/engine/session.ts')
const { getTask } = await import('../src/main/taskRuns.ts')
const { budgetTokens } = await import('../src/pi/taskBudget.ts')
const cfg = { ...DEFAULT_CONFIG, permission: 'full', llm: { ...DEFAULT_CONFIG.llm, apiKey: '', maxTokens: 4096 },
  workspace: { roots: [workspace], defaultRoot: workspace },
  runtime: { ...DEFAULT_CONFIG.runtime, telemetry: false, remoteMode: false, tokenBudget: 1_000_000, maxTurns: 20 } }
let serial = 0
function reset(steps = [], fault = null) {
  fake.queue = steps
  fake.requests = []
  fake.responder = null
  globalThis.__finalizationContext = { fault, calls: [] }
}
function session({ transcript = () => {}, config = cfg, history = [], integration } = {}) {
  const done = [], toolEnd = [], logs = []
  const id = `finalization-${++serial}`
  const s = new ChatSession(config, { onDelta() {}, onToolStart() {}, onToolEnd: (e) => toolEnd.push(e),
    onDone: (e) => done.push(e), onConfirm: async () => true,
    onTranscript: (messages) => transcript(messages, s.captureRuntimeState()) }, (line) => logs.push(line), history, [workspace], id, [], '', '', integration)
  sessions.push(s)
  return { s, id, done, toolEnd, logs }
}
async function sdkSession() {
  const persistence = await persistedRecovery(process.env.XUESHU_DATA_ROOT, workspace, `finalization-${serial + 1}`, recoveryHistory(fake.model))
  return { ...session({ integration: persistence.integration }), ...persistence }
}
const usage = (input, output, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite,
  totalTokens: input + output + cacheRead + cacheWrite,
  cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })
function summaryReply(context) {
  const marker = 'HOST_ACADEMIC_SUMMARY_CONTRACT_V1\n'
  const text = context.messages.at(-1).content
  assert.ok(text.startsWith(marker), 'successful summary fixture must receive the production academic contract')
  return JSON.stringify({ contract: JSON.parse(text.slice(marker.length).split('\nEND_HOST_ACADEMIC_SUMMARY_CONTRACT')[0]), narrative: [] })
}
const storeOf = (s) => s.captureRuntimeState().codemodeStore ?? {}
async function ledgerRows() {
  try { return (await fs.readFile(path.join(dataDir(), 'pi', 'costs.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse) }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
}
async function rowsFor(id, expected) {
  await until(async () => (await ledgerRows()).filter((r) => r.sessionId === id).length >= expected, { label: `ledger ${id}` })
  return (await ledgerRows()).filter((r) => r.sessionId === id)
}

async function assertReceiptLinks(id, rows) {
  const dir = path.join(dataDir(), 'pi', 'requests')
  const files = await fs.readdir(dir)
  const receipts = (await Promise.all(files.filter((name) => name.endsWith('.json')).map(async (name) => JSON.parse(await fs.readFile(path.join(dir, name), 'utf8')))))
    .filter((receipt) => receipt.sessionId === id)
  assert.equal(receipts.length, rows.length, 'one durable receipt per dispatched request')
  assert.deepEqual(rows.map((row) => row.requestId).sort(), receipts.map((receipt) => receipt.requestId).sort())
  for (const receipt of receipts) {
    assert.equal(receipt.status, 'settled')
    assert.match(receipt.requestId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i)
    const row = rows.find((item) => item.requestId === receipt.requestId)
    assert.equal(row.taskRunId, receipt.taskRunId)
    assert.equal(row.task, receipt.purpose)
    assert.deepEqual(row, receipt.usage, 'receipt and ledger agree on the exact settled usage')
  }
}

test('finalization cancelRun forbids continueRun without new requests or terminal-state mutation', async () => {
  reset([{ chunks: ['partial', ' remaining'], delayMs: 40 }, { text: 'must not run' }])
  const { s, done, id } = session()
  const running = s.prompt('cancel while provider is active')
  await until(() => fake.requests.length === 1 && s.inspect().isStreaming)
  assert.equal(s.cancelRun(), true)
  await running
  await s.waitForIdle()
  assert.equal(s.currentRun.status, 'cancelled')
  const runId = s.currentRun.id
  const before = JSON.stringify({ messages: s.messages, runtime: s.captureRuntimeState(), run: s.currentRun, done })
  await assert.rejects(s.continueRun(), /任务已结束/)
  assert.equal(fake.requests.length, 1)
  assert.equal(s.currentRun.id, runId)
  assert.equal(s.currentRun.status, 'cancelled')
  assert.equal(JSON.stringify({ messages: s.messages, runtime: s.captureRuntimeState(), run: s.currentRun, done }), before)
  await until(async () => (await getTask(runId))?.status === 'cancelled')
  assert.equal((await getTask(runId)).sessionId, id)
  assert.equal(s.cancelRun(), false)
})

test('finalization completed tasks also reject continueRun with zero extra requests', async () => {
  reset([{ text: 'finished' }, { text: 'must not run' }])
  const { s, done } = session()
  await s.prompt('finish normally')
  assert.equal(s.currentRun.status, 'done')
  const checkpoint = JSON.stringify({ messages: s.messages, runtime: s.captureRuntimeState(), run: s.currentRun, done })
  await assert.rejects(s.continueRun(), /任务已结束/)
  assert.equal(fake.requests.length, 1)
  assert.equal(s.currentRun.status, 'done')
  assert.equal(JSON.stringify({ messages: s.messages, runtime: s.captureRuntimeState(), run: s.currentRun, done }), checkpoint)
  await until(async () => (await getTask(s.currentRun.id))?.status === 'done')
})

test('finalization ChatSession codemode host rolls back store when transcript commit rejects', async () => {
  const disk = path.join(tmp, 'runtime-commit.json')
  const previous = { receipt: { revision: 7, paths: ['before.txt'] }, retained: true }
  await fs.writeFile(disk, JSON.stringify({ codemodeStore: previous }))
  let rejected = 0
  reset([{ toolCalls: [{ name: 'run_code', args: { code: "const r=load('receipt'); r.revision=8; store('receipt',r); store('newKey','must rollback'); return 'vm succeeded'" } }] },
    { text: 'failure acknowledged' }])
  const { s, toolEnd } = session({ transcript: async (_messages, state) => {
    if (state.codemodeStore?.newKey) { rejected++; throw new Error('injected transcript disk failure') }
    await fs.writeFile(disk, JSON.stringify(state))
  } })
  s.adoptRuntimeState({ codemodeStore: previous })
  await s.prompt('commit VM state')
  assert.equal(rejected, 1, 'failure occurs exactly at real host commit, after VM success')
  const end = toolEnd.filter((e) => e.name === 'run_code')
  assert.equal(end.length, 1)
  assert.equal(end[0].isError, true)
  assert.match(end[0].preview, /injected transcript disk failure/)
  assert.deepEqual(storeOf(s), previous)
  assert.deepEqual(JSON.parse(await fs.readFile(disk, 'utf8')).codemodeStore, previous)
  const receipt = s.messages.find((m) => m.role === 'toolResult' && m.toolName === 'run_code')
  assert.equal(receipt?.isError, true)
  assert.equal(receipt?.details?.ok, false)
  const restarted = session().s
  restarted.adoptRuntimeState(JSON.parse(await fs.readFile(disk, 'utf8')))
  assert.deepEqual(storeOf(restarted), previous)
  // A later successful commit must still work, not leave the host permanently poisoned.
  reset([{ toolCalls: [{ name: 'run_code', args: { code: "store('receipt',{revision:9}); return 9" } }] }, { text: 'committed' }])
  await s.prompt('commit after recovery')
  assert.equal(toolEnd.filter((e) => e.name === 'run_code').at(-1).isError, false)
  assert.deepEqual(storeOf(s), { receipt: { revision: 9 }, retained: true })
  assert.deepEqual(JSON.parse(await fs.readFile(disk, 'utf8')).codemodeStore, storeOf(s))
})

for (const fault of ['overflow', 'error']) {
  test(`finalization deriveContext ${fault} flag blocks ChatSession before any provider request`, async () => {
    reset([{ text: 'must not run' }], fault)
    const { s, done, id } = session()
    await s.prompt(`local ${fault} gate`)
    assert.equal(fake.requests.length, 0)
    assert.equal(done.length, 1)
    assert.equal(done[0].finishReason, 'error')
    assert.match(done[0].error, /未发起模型请求/)
    assert.equal(s.currentRun.status, 'failed')
    assert.equal(s.captureRuntimeState().budget.requests, 0)
    assert.equal((await ledgerRows()).filter((r) => r.sessionId === id).length, 0, 'local block is not a billed request')
    assert.ok(globalThis.__finalizationContext.calls.length > 0)
  })
}

test('finalization local context rejection after a completed tool counts only the dispatched request', async () => {
  reset([{ toolCalls: [{ name: 'list_dir', args: { path: workspace } }], usage: usage(4, 2) }, { text: 'must not run' }],
    () => fake.requests.length ? 'error' : null)
  const { s, id, done, toolEnd } = session()
  await s.prompt('one real request then block locally')
  assert.equal(fake.requests.length, 1)
  assert.equal(toolEnd.filter((e) => e.name === 'list_dir').length, 1)
  assert.equal(done[0].finishReason, 'error')
  assert.equal(s.captureRuntimeState().budget.requests, 1)
  assert.equal((await rowsFor(id, 1)).length, 1)
  // The next independent task must not inherit a stale local-block marker.
  reset([{ text: 'fresh task', usage: usage(3, 1) }])
  await s.prompt('fresh independent request')
  assert.equal(s.captureRuntimeState().budget.requests, 1)
  const rows = await rowsFor(id, 2)
  assert.equal(rows.length, 2)
  assert.equal(rows.find((r) => r.taskRunId === s.currentRun.id)?.input, 3)
})

test('finalization real deriveContext rejects an oversized live user turn without provider traffic', async () => {
  reset([{ text: 'must not run' }])
  const { s, done } = session()
  await s.prompt('不可截断的新要求。'.repeat(8000))
  assert.equal(fake.requests.length, 0)
  assert.equal(done[0].finishReason, 'error')
  assert.equal(s.captureRuntimeState().budget.requests, 0)
})

test('finalization SDK repeated overflow stops after its bounded recovery and never replays committed writes', async () => {
  const file = path.join(workspace, 'write-once.txt')
  reset()
  const { s, done, toolEnd, id } = await sdkSession()
  const events = await enableSdkRecovery(s)
  let conversations = 0, summaries = 0
  fake.responder = (_prompt, context) => {
    if (seenText({ messages: context.messages }).includes('You are a context summarization assistant.')) { summaries++; return { text: summaryReply(context) } }
    conversations++
    if (conversations === 1) return { toolCalls: [{ name: 'write_file', args: { path: file, content: 'committed-side-effect-947' } }] }
    return { error: 'maximum context length exceeded' }
  }
  await s.prompt('write once, then answer; never repeat a completed write')
  assert.equal(conversations, 3, 'one tool request, one overflow, and exactly one SDK recovery request')
  assert.equal(done.length, 1)
  assert.equal(done[0].finishReason, 'error')
  assert.equal(s.currentRun.status, 'failed')
  assert.equal(toolEnd.filter((e) => e.name === 'write_file').length, 1)
  assert.equal(s.currentRun.steps.filter((step) => step.tool === 'write_file').length, 1)
  assert.equal(s.currentRun.steps.find((step) => step.tool === 'write_file').status, 'done')
  assert.equal(await fs.readFile(file, 'utf8'), 'committed-side-effect-947')
  assert.ok(summaries >= 1 && summaries <= 2, 'SDK history and split-turn summaries are bounded')
  assert.match(seenText(fake.requests.at(-1)), /committed-side-effect-947|committed write-once/)
  assert.equal(events.filter((event) => event.type === 'compaction_start' && event.reason === 'overflow').length, 1)
  assert.ok(events.some((event) => event.type === 'compaction_end' && event.reason === 'overflow' && event.willRetry && event.result))
  assert.ok(events.some((event) => event.type === 'compaction_end' && !event.willRetry && /after one/i.test(event.errorMessage ?? '')))
  assert.equal(events.filter((event) => event.type === 'agent_settled').length, 1)
  assert.equal(s.captureRuntimeState().budget.requests, fake.requests.length)
  const rows = await rowsFor(id, fake.requests.length)
  assert.equal(rows.length, fake.requests.length, 'every SDK summary and conversation request settles exactly once')
  assert.equal(new Set(rows.map((r) => r.requestId)).size, rows.length)
  assert.ok(rows.every((r) => r.taskRunId === s.currentRun.id))
})


for (const failure of ['provider-error', 'cancelled']) {
  test(`finalization SDK compaction ${failure} terminates overflow recovery without a conversation retry or fake receipt`, async () => {
    reset()
    const { s, done, id } = await sdkSession()
    const events = await enableSdkRecovery(s)
    let conversations = 0, summaries = 0
    fake.responder = (_prompt, context) => {
      if (isRecoverySummary(context)) {
        summaries++
        return failure === 'provider-error' ? { error: 'summary authentication denied fixture' } : { chunks: ['must not commit an aborted summary'], delayMs: 100 }
      }
      conversations++
      return { error: 'maximum context length exceeded' }
    }
    const pending = s.prompt('SDK compaction failure must stop overflow recovery')
    if (failure === 'cancelled') {
      await until(() => summaries === 1, { label: 'SDK compaction provider request started' })
      s.high.abortCompaction()
    }
    await pending
    assert.equal(conversations, 1, 'failed or cancelled compaction must never dispatch the recovery conversation')
    assert.equal(summaries, 1, 'summary failures are not retried with SDK retry disabled')
    assert.equal(fake.requests.length, 2)
    assert.equal(done.length, 1)
    assert.equal(done[0].finishReason, 'error')
    assert.equal(s.currentRun.status, 'failed')
    const end = events.filter((event) => event.type === 'compaction_end')
    assert.equal(end.length, 1)
    assert.equal(end[0].willRetry, false)
    assert.equal(end[0].result, undefined)
    assert.equal(end[0].aborted, failure === 'cancelled')
    if (failure === 'provider-error') assert.match(end[0].errorMessage, /summary authentication denied fixture/)
    assert.equal(events.filter((event) => event.type === 'agent_settled').length, 1)
    assert.ok(!s.high.manager.getEntries().some((entry) => entry.type === 'compaction'), 'no incomplete summary may replace the raw history')
    assert.equal(s.captureRuntimeState().budget.requests, 2)
    assert.equal((await rowsFor(id, 2)).length, 2, 'only dispatched overflow and summary requests are charged')
    await assertReceiptLinks(id, await rowsFor(id, 2))
  })
}

test('finalization a provider stream ending without terminal usage persists one incomplete estimated receipt and no invented cost', async () => {
  reset([{ text: 'partial text before transport disconnect' }])
  const original = fake.stream
  fake.stream = (...args) => {
    const source = original(...args)
    return {
      async *[Symbol.asyncIterator]() {
        for await (const event of source) {
          if (event.type === 'done' || event.type === 'error') return
          yield event
        }
      }
    }
  }
  const { s, id, done } = session()
  try {
    await s.prompt('disconnect before any terminal usage')
    assert.equal(fake.requests.length, 1)
    assert.equal(done.length, 1)
    assert.equal(done[0].finishReason, 'error')
    const rows = await rowsFor(id, 1)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].estimated, true)
    assert.equal(rows[0].incomplete, true)
    assert.equal(rows[0].cost, 0)
    assert.equal(rows[0].costFromProvider, undefined, 'missing usage cannot fabricate a provider-reported bill')
    assert.equal(rows[0].output, 0)
    assert.equal(s.captureRuntimeState().budget.requests, 1)
    assert.ok(budgetTokens(s.captureRuntimeState().budget) > 0)
    await assertReceiptLinks(id, rows)
  } finally { fake.stream = original }
})

test('finalization usage ledger readback preserves run/session/request linkage and estimate semantics', async () => {
  reset([{ toolCalls: [{ name: 'list_dir', args: { path: workspace } }], usage: usage(11, 7, 5, 3) },
    { text: 'provider explicitly reports zero usage; budget estimate only', usage: usage(0, 0) }, { text: 'second task', usage: usage(2, 1) }])
  const { s, id } = session()
  await s.prompt('first metered task')
  const firstRun = s.currentRun.id
  let rows = await rowsFor(id, 2)
  assert.equal(rows.length, 2)
  assert.equal(new Set(rows.map((r) => r.requestId)).size, 2)
  assert.ok(rows.every((r) => r.requestId && r.task === 'conversation' && r.taskRunId === firstRun && r.sessionId === id))
  await assertReceiptLinks(id, rows)
  assert.ok(rows.every((r) => r.provider === 'app:fake' && r.model === 'fake-chat'))
  const metered = rows.find((r) => !r.estimated)
  assert.deepEqual([metered.input, metered.output, metered.cacheRead, metered.cacheWrite], [11, 7, 5, 3])
  assert.equal(metered.estimated, false)
  assert.equal(metered.incomplete, undefined)
  const reportedZero = rows.find((r) => r.requestId !== metered.requestId)
  assert.ok(reportedZero)
  assert.equal(reportedZero.estimated, false, 'explicit provider zero usage remains reported usage, not invented billing')
  assert.equal(reportedZero.incomplete, undefined)
  assert.deepEqual([reportedZero.input, reportedZero.output, reportedZero.cacheRead, reportedZero.cacheWrite, reportedZero.cost, reportedZero.costFromProvider], [0, 0, 0, 0, 0, 0])
  const budget = s.captureRuntimeState().budget
  assert.deepEqual([budget.input, budget.output, budget.cacheRead, budget.cacheWrite], [11, 7, 5, 3])
  assert.ok(budget.estimatedTokens > 0)
  assert.ok(budgetTokens(budget) > 26, 'conservative budget estimate is separate from zero billable usage')
  await s.prompt('new run under same session')
  assert.notEqual(s.currentRun.id, firstRun)
  rows = await rowsFor(id, 3)
  assert.equal(rows.length, 3)
  const next = rows.find((r) => r.taskRunId === s.currentRun.id)
  assert.ok(next)
  assert.ok(next.requestId)
  await assertReceiptLinks(id, rows)
  assert.equal(next.sessionId, id)
  assert.equal(next.estimated, false)
  assert.equal(new Set(rows.map((r) => r.requestId)).size, 3)
  assert.equal(fake.requests.length, 3)
})
