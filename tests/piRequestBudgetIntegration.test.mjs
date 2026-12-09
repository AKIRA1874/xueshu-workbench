import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs, readdirSync, readFileSync } from 'node:fs'
import fsSync from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { Agent } from '@earendil-works/pi-agent-core'
import { installFakeModel, until, seenText } from './helpers/fakeModel.mjs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-pi-request-budget-'))
process.env.XUESHU_DATA_ROOT = path.join(tmp, 'isolated-data')
process.env.XUESHU_DATA_DIR = process.env.XUESHU_DATA_ROOT
process.env.APPDATA = path.join(tmp, 'isolated-appdata')
const workspace = path.join(tmp, 'workspace')
await fs.mkdir(workspace, { recursive: true })
const sessions = []
after(async () => {
  for (const session of sessions) session.high?.dispose()
  await new Promise((resolve) => setTimeout(resolve, 100))
  await fs.rm(tmp, { recursive: true, force: true })
})
const fake = await installFakeModel()
const { DEFAULT_CONFIG } = await import('../src/main/config.ts')
const { ChatSession } = await import('../src/engine/session.ts')
const { createHighLevelSession } = await import('../src/pi/highLevelSession.ts')
const { getTask } = await import('../src/main/taskRuns.ts')
const { budgetTokens } = await import('../src/pi/taskBudget.ts')
let sequence = 0
const usage = (input = 120, output = 40, cacheRead = 0, cacheWrite = 0, cost = 0) => ({
  input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite,
  cost: { total: cost, input: cost, output: 0, cacheRead: 0, cacheWrite: 0 },
})
function history() {
  return Array.from({ length: 6 }, (_, index) => [
    { role: 'user', content: `Archived user ${index}: preserve constraints. ${'historical context '.repeat(220)}`, timestamp: index * 2 + 1 },
    { role: 'assistant', api: fake.model.api, provider: fake.model.provider, model: fake.model.id,
      content: [{ type: 'text', text: `Archived assistant ${index}: ${'historical evidence '.repeat(220)}` }],
      usage: usage(), stopReason: 'stop', timestamp: index * 2 + 2 },
  ]).flat()
}
function summaryReply(context) {
  const marker = 'HOST_ACADEMIC_SUMMARY_CONTRACT_V1\n'
  const text = context.messages.at(-1).content
  assert.ok(text.startsWith(marker), 'successful summary fixture must receive the production academic contract')
  return JSON.stringify({ contract: JSON.parse(text.slice(marker.length).split('\nEND_HOST_ACADEMIC_SUMMARY_CONTRACT')[0]), narrative: [] })
}
function isSummary(context) {
  return seenText({ messages: context.messages }).includes('You are a context summarization assistant.')
}
async function open({ maxTurns = 20, tokenBudget = 1_000_000, historical = false, retry = false, handle, sid } = {}) {
  fake.queue = []; fake.requests = []; fake.responder = null
  const config = {
    ...DEFAULT_CONFIG, permission: 'full', workspace: { roots: [workspace], defaultRoot: workspace },
    runtime: { ...DEFAULT_CONFIG.runtime, telemetry: false, maxTurns, tokenBudget },
  }
  const done = [], events = [], toolStarts = [], compactions = []
  const session = new ChatSession(config, {
    onDelta() {}, onToolStart: (event) => toolStarts.push(event), onToolEnd() {},
    onCompact: (event) => { if (event.lifecycle) compactions.push(event.lifecycle) },
    onDone: (event) => done.push(event), onConfirm: async () => true,
  }, () => {}, historical ? history() : [], [workspace], sid ?? `request-budget-${++sequence}`, [], '', '', handle ? {
    sessionManager: handle.manager, withWriter: (operation) => handle.withWriter(operation), close: () => handle.close(),
  } : undefined)
  sessions.push(session)
  await session.ready()
  session.high.settingsManager.applyOverrides({
    compaction: { enabled: historical, reserveTokens: 2048, keepRecentTokens: 256 },
    retry: { enabled: retry, maxRetries: 1, baseDelayMs: 1 },
  })
  session.high.subscribe((event) => events.push(event))
  return { session, done, events, toolStarts, compactions }
}
async function readAccounting(session) {
  const requestDir = path.join(process.env.XUESHU_DATA_ROOT, 'pi', 'requests')
  const files = await fs.readdir(requestDir).catch((error) => error.code === 'ENOENT' ? [] : Promise.reject(error))
  const all = await Promise.all(files.filter((name) => name.endsWith('.json')).map(async (name) => JSON.parse(await fs.readFile(path.join(requestDir, name), 'utf8'))))
  const receipts = all.filter((item) => item.sessionId === session.sessionId)
  const ledger = (await fs.readFile(path.join(process.env.XUESHU_DATA_ROOT, 'pi', 'costs.jsonl'), 'utf8').catch((error) => error.code === 'ENOENT' ? '' : Promise.reject(error)))
    .split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((item) => item.sessionId === session.sessionId)
  return { receipts, ledger }
}
async function assertAccounting(session, count) {
  await session.waitForIdle()
  const { receipts, ledger } = await readAccounting(session)
  assert.equal(receipts.length, count, 'one persisted intent per actual provider request')
  assert.equal(ledger.length, count, 'one ledger row per request, with no core message_end/finishTurn double charge')
  assert.equal(new Set(receipts.map((item) => item.requestId)).size, count)
  assert.equal(new Set(ledger.map((item) => item.requestId)).size, count)
  const runId = session.currentRun.id
  for (const receipt of receipts) {
    assert.equal(receipt.status, 'settled')
    assert.equal(receipt.taskRunId, runId)
    assert.ok(ledger.some((row) => row.requestId === receipt.requestId))
  }
  const budget = session.captureRuntimeState().budget
  assert.equal(budget.requests, count)
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
    assert.equal(budget[key], ledger.reduce((sum, row) => sum + row[key], 0), `${key} includes every summary/retry exactly once`)
  }
  const saved = await getTask(runId)
  assert.equal(saved.budget.requests, count)
  return { receipts, ledger, budget }
}

test('shared engine request stream accounts for SDK overflow compaction, summary retry and recovered conversation exactly once', async () => {
  const { session, done, events, toolStarts } = await open({ historical: true, retry: true })
  let conversation = 0, summaries = 0
  fake.responder = (_prompt, context) => {
    const requestDir = path.join(process.env.XUESHU_DATA_ROOT, 'pi', 'requests')
    const ownReceipts = readdirSync(requestDir).filter((name) => name.endsWith('.json'))
      .map((name) => JSON.parse(readFileSync(path.join(requestDir, name), 'utf8')))
      .filter((item) => item.sessionId === session.sessionId)
    assert.equal(ownReceipts.filter((item) => item.status === 'pending').length, 1, 'request intent is durable before dispatch, including SDK summary attempts')
    assert.equal(session.captureRuntimeState().budget.requests, ownReceipts.filter((item) => item.status === 'settled').length,
      'all previous provider usage settles before the next SDK request')
    if (isSummary(context)) {
      summaries++
      if (summaries === 1) return { error: '503 service unavailable' }
      return { text: summaryReply(context), usage: usage(31, 7, 5, 3, 0.125) }
    }
    conversation++
    if (conversation === 1) return { toolCalls: [{ name: 'list_dir', args: { path: workspace } }], usage: usage(11, 3, 2, 1, 0.25) }
    if (conversation === 2) return { error: 'maximum context length exceeded' }
    return { text: 'SDK recovered and completed', usage: usage(17, 5, 4, 2, 0.5) }
  }
  await session.prompt('inspect once then finish after SDK recovery')
  assert.equal(conversation, 3)
  assert.ok(summaries >= 2 && summaries <= 3)
  assert.equal(toolStarts.filter((item) => item.name === 'list_dir').length, 1)
  assert.equal(done.length, 1)
  assert.equal(done[0].finishReason, 'stop')
  assert.ok(events.some((event) => event.type === 'summarization_retry_scheduled'))
  assert.equal(events.filter((event) => event.type === 'agent_settled').length, 1)
  const { receipts, ledger } = await assertAccounting(session, fake.requests.length)
  assert.equal(receipts.filter((item) => item.purpose === 'compaction').length, summaries)
  assert.equal(receipts.filter((item) => item.purpose === 'conversation').length, conversation)
  assert.ok(receipts.some((item) => item.purpose === 'compaction' && item.attempt === 1), 'SDK summary retry retains its purpose and zero-based attempt')
  assert.ok(receipts.every((item) => Number.isSafeInteger(item.attempt) && item.attempt >= 0))
  assert.equal(done[0].usage.input, ledger.reduce((sum, row) => sum + row.input, 0))
  assert.equal(done[0].usage.costFromProvider, ledger.reduce((sum, row) => sum + (row.costFromProvider ?? 0), 0))
})

test('invalid academic summary is charged once by the original stream without saving a checkpoint or retrying', async () => {
  const { session, events } = await open({ historical: true, retry: true })
  let summaries = 0
  fake.responder = (_prompt, context) => {
    if (isSummary(context)) {
      summaries++
      const value = JSON.parse(summaryReply(context))
      delete value.contract.uncertainOperations
      return { text: JSON.stringify(value), usage: usage(37, 9, 3, 2, 0.375) }
    }
    return { text: 'initial response', usage: usage(11, 4) }
  }
  await session.prompt('start task before invalid summary')
  await assert.rejects(session.compact(), /Academic summary contract/)
  assert.equal(summaries, 1, 'deterministic contract failure is not a transient provider retry')
  assert.equal(fake.requests.length, 2)
  assert.equal(session.high.manager.getEntries().filter((entry) => entry.type === 'compaction').length, 0)
  assert.ok(events.some((event) => event.type === 'compaction_end' && /Academic summary contract/.test(event.errorMessage)))
  const { receipts, ledger } = await assertAccounting(session, 2)
  assert.equal(receipts.filter((item) => item.purpose === 'compaction').length, 1)
  assert.equal(ledger.filter((item) => item.costFromProvider === 0.375).length, 1)
})

test('SDK conversation retry consumes maxTurns and a continued task cannot reset spent request receipts', async () => {
  const { session, done, events } = await open({ maxTurns: 2, retry: true })
  fake.queue = [{ error: '503 service unavailable' }, { text: 'retry completed', usage: usage(15, 5, 4, 3) }]
  await session.prompt('bounded retry')
  assert.equal(fake.requests.length, 2)
  assert.equal(done.length, 1)
  assert.ok(events.some((event) => event.type === 'auto_retry_start'))
  assert.equal(session.currentRun.status, 'paused')
  const runId = session.currentRun.id
  await assertAccounting(session, 2)
  await session.continueRun()
  assert.equal(session.currentRun.id, runId)
  assert.equal(fake.requests.length, 2, 'same run cannot bypass its exhausted request budget')
  await assertAccounting(session, 2)
})

test('SDK history and split-turn summaries share the last remaining task request', async () => {
  const { session } = await open({ historical: true, maxTurns: 2 })
  fake.responder = (_prompt, context) => isSummary(context)
    ? { chunks: [summaryReply(context)], delayMs: 20, usage: usage(10, 2) }
    : { text: 'normal request before compaction', usage: usage(10, 2) }
  await session.prompt('one normal request')
  assert.equal(fake.requests.length, 1)
  await session.compact('retain constraints').catch((error) => assert.match(String(error), /预算|summary|summarization|compaction/i))
  assert.ok(fake.requests.length <= 2, 'history and turn-prefix summaries share the same last request slot')
  assert.equal(session.captureRuntimeState().budget.requests, 2)
  await assertAccounting(session, 2)
})

test('token exhaustion by a summary attempt prevents the SDK summarization retry from reaching the provider', async () => {
  const { session, events } = await open({ historical: true, tokenBudget: 170, retry: true })
  let summaries = 0
  fake.responder = (_prompt, context) => {
    if (isSummary(context)) { summaries++; return { error: '503 service unavailable' } }
    return { text: 'small initial request', usage: usage(8, 2) }
  }
  await session.prompt('reserve a tiny remaining budget for the summary')
  assert.equal(fake.requests.length, 1)
  await assert.rejects(session.compact(), /预算|summary|summarization|compaction/i)
  assert.equal(summaries, 1, 'the first summary consumes the token budget; SDK retry and split-turn prefix may not dispatch')
  assert.equal(fake.requests.length, 2)
  assert.ok(budgetTokens(session.captureRuntimeState().budget) >= 170)
  assert.ok(events.some((event) => event.type === 'summarization_retry_scheduled'))
  await assertAccounting(session, 2)
})

test('cancelling SDK retry backoff creates no new provider request or receipt', async () => {
  const { session, done, events } = await open({ retry: true })
  session.high.settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 2, baseDelayMs: 1000 } })
  fake.queue = [{ error: '503 service unavailable' }, { text: 'must not be sent' }]
  const pending = session.prompt('cancel retry')
  await until(() => events.some((event) => event.type === 'auto_retry_start'), { label: 'SDK retry backoff' })
  session.abort()
  await pending
  await session.waitForIdle()
  assert.equal(fake.requests.length, 1)
  assert.equal(done.length, 1)
  assert.equal(done[0].finishReason, 'abort')
  assert.equal(events.filter((event) => event.type === 'agent_settled').length, 1)
  await assertAccounting(session, 1)
})

test('cancelling an active SDK compaction settles its receipt and starts no split-turn summary', async () => {
  const { session, events } = await open({ historical: true, retry: true })
  let summaries = 0
  fake.responder = (_prompt, context) => {
    if (isSummary(context)) { summaries++; return { chunks: ['summary must be aborted'], delayMs: 100, usage: usage(10, 2) } }
    return { text: 'normal response', usage: usage(10, 2) }
  }
  await session.prompt('normal request before cancelled compaction')
  const pending = session.compact('cancel this summary')
  await until(() => summaries === 1, { label: 'SDK summary provider dispatch' })
  session.abort()
  await assert.rejects(pending, /abort|cancel|中止|取消/i)
  await session.waitForIdle()
  assert.equal(summaries, 1)
  assert.equal(fake.requests.length, 2)
  assert.equal(events.filter((event) => event.type === 'compaction_end' && event.aborted).length, 1)
  assert.ok(!session.high.manager.getEntries().some((entry) => entry.type === 'compaction'), 'an aborted summary cannot commit a compaction entry')
  await assertAccounting(session, 2)
})

test('host dynamic prompt hook preserves resource base and reads updated named sections without loader reload', async (t) => {
  fake.queue = [{ text: 'first dynamic response' }, { text: 'second dynamic response' }]
  fake.requests = []; fake.responder = null
  const agent = new Agent({ initialState: { model: fake.model, tools: [], systemPrompt: 'OFFICIAL RESOURCE ADVERTISEMENT' }, streamFn: fake.stream })
  const sections = new Map([['host.rules', 'FIRST HOST SECTION']])
  const bases = []
  const high = await createHighLevelSession({
    agent, cwd: workspace, tools: [], systemPrompt: 'OFFICIAL RESOURCE ADVERTISEMENT',
    settings: { compaction: { enabled: false } },
    getSystemPrompt: (base) => { bases.push(base); return `${base}\n\n${[...sections].map(([name, content]) => `[${name}]\n${content}`).join('\n\n')}` },
  })
  t.after(() => high.dispose())
  await high.prompt('first dynamic prompt')
  sections.set('host.rules', 'SECOND HOST SECTION')
  high.manager.appendCustomEntry('host.system-section', { name: 'host.rules', content: 'SECOND HOST SECTION' })
  await high.prompt('second dynamic prompt')
  assert.equal(bases.length, 2)
  assert.ok(bases.every((base) => base.includes('OFFICIAL RESOURCE ADVERTISEMENT')))
  const firstHead = fake.requests[0].messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n')
  const secondHead = fake.requests[1].messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n')
  assert.match(firstHead, /OFFICIAL RESOURCE ADVERTISEMENT/)
  assert.match(firstHead, /FIRST HOST SECTION/)
  assert.match(secondHead, /OFFICIAL RESOURCE ADVERTISEMENT/)
  assert.match(secondHead, /SECOND HOST SECTION/)
  assert.doesNotMatch(secondHead, /FIRST HOST SECTION/)
  assert.ok(high.manager.getEntries().some((entry) => entry.type === 'custom' && entry.customType === 'host.system-section'))
})

async function diskTreeSession(options = {}) {
  const { createPiSessionStore } = await import('../src/main/piSessionStore.ts')
  const store = createPiSessionStore({ dataDir: path.join(tmp, `tree-store-${++sequence}`) })
  const sid = `production-tree-${sequence}`
  const handle = await store.create(sid, workspace)
  return { ...await open({ ...options, handle, sid }), store, handle, sid }
}
const lastAnswer = (session) => session.high.manager.getBranch().findLast((entry) => entry.type === 'message' && entry.message.role === 'assistant').id

test('D01 manual SDK lifecycle reports durable source/model/occupancy and the actual settled request receipts', async () => {
  const { session, handle, store, sid, compactions } = await diskTreeSession()
  fake.queue = [{ text: 'initial answer' }]
  await session.prompt('目标：核验资料；约束：保留独特条件 D01-SOURCE-817。')
  await handle.withWriter(async () => { for (const message of history()) session.high.appendMessage(message) })
  const source = session.treeSnapshot()
  fake.responder = (_prompt, context) => ({ text: summaryReply(context), usage: { ...usage(31, 9, 2, 1, 0.75), cost: { ...usage(31, 9, 2, 1, 0.75).cost, totalFromProvider: true } } })
  const result = await session.compact(undefined, source.leafId)
  assert.deepEqual(compactions.map((info) => info.status), ['running', 'succeeded'])
  const final = compactions.at(-1)
  assert.equal(final.reason, 'manual')
  assert.equal(final.source.leafId, source.leafId)
  assert.equal(final.source.entryCount, source.nodes.filter((node) => node.isActive).length)
  assert.ok(final.source.firstKeptEntryId)
  assert.equal(final.beforeTokens, result.tokensBefore)
  assert.equal(final.afterTokens, result.estimatedTokensAfter)
  assert.ok(Number.isFinite(final.afterTokens) && final.afterTokens > 0, 'report actual SDK occupancy even when the mandatory evidence contract grows')
  assert.equal(final.tokensEstimated, true)
  assert.equal(final.model, fake.model.id)
  const { receipts } = await readAccounting(session)
  const summaryReceipts = receipts.filter((entry) => entry.purpose === 'compaction')
  assert.ok(summaryReceipts.length > 0)
  assert.equal(final.requests.length, summaryReceipts.length, 'include every actual SDK history/split-turn summary attempt')
  for (const request of final.requests) {
    const receipt = summaryReceipts.find((item) => item.requestId === request.requestId)
    assert.ok(receipt)
    assert.equal(request.reportedCost, receipt.usage.costFromProvider)
    assert.equal(request.estimatedCost, receipt.usage.cost)
    assert.equal(request.estimated, receipt.usage.estimated === true)
  }
  final.requests[0].input = -1
  assert.equal(session.compactionSnapshot.requests[0].input, 31, 'callback DTO cannot alter retained accounting')
  const leaf = session.treeSnapshot().leafId
  await session.dispose()
  const reopened = await store.open(sid)
  assert.equal(reopened.manager.getLeafId(), leaf)
  assert.ok(reopened.manager.getEntry(session.compactionSnapshot.summaryEntryId))
  reopened.close()
})

test('D01 failed and cancelled manual compaction preserve raw SDK bytes and publish settled attempted costs', async (t) => {
  for (const cancel of [false, true]) await t.test(cancel ? 'cancelled' : 'invalid summary', async () => {
    const { session, handle, compactions } = await diskTreeSession()
    fake.queue = [{ text: 'initial answer' }]; await session.prompt('目标：保留原件。')
    await handle.withWriter(async () => { for (const message of history()) session.high.appendMessage(message) })
    const before = await fs.readFile(handle.sessionFile)
    const leaf = session.treeSnapshot().leafId
    if (cancel) fake.queue = [{ chunks: ['summary must be aborted'], delayMs: 100, usage: usage(10, 2) }]
    else fake.queue = [{ text: 'invalid academic summary', usage: usage(12, 3, 0, 0, 0.2) }]
    const pending = session.compact(undefined, leaf)
    if (cancel) { await until(() => fake.requests.length > 1); session.cancelCompaction() }
    await assert.rejects(pending)
    assert.equal(compactions.at(-1).status, cancel ? 'cancelled' : 'failed')
    assert.equal(compactions.at(-1).requests.length, 1)
    assert.equal(session.treeSnapshot().leafId, leaf)
    assert.deepEqual(await fs.readFile(handle.sessionFile), before)
    await session.dispose()
  })
})

test('D01 stale cursor and exhausted budget reject manual compaction before any lifecycle/provider/history change', async () => {
  const { session, handle, compactions } = await diskTreeSession({ maxTurns: 1 })
  fake.queue = [{ text: 'one request' }]; await session.prompt('目标：预算边界。')
  const before = await fs.readFile(handle.sessionFile)
  const count = fake.requests.length
  await assert.rejects(session.compact(undefined, session.treeSnapshot().leafId), /预算/)
  assert.equal(fake.requests.length, count)
  assert.equal(compactions.length, 0)
  assert.deepEqual(await fs.readFile(handle.sessionFile), before)
  await session.dispose()
  const other = await diskTreeSession()
  const original = await fs.readFile(other.handle.sessionFile)
  await assert.rejects(other.session.compact(undefined, 'stale-leaf'), /节点已变化/)
  assert.deepEqual(await fs.readFile(other.handle.sessionFile), original)
  assert.equal(other.compactions.length, 0)
  await other.session.dispose()
})

// Real production ChatSession + AgentSession + leased SDK JSONL, with only the provider replaced.
test('B05/D05 A→B→A→C preserves extractive evidence, selected model, costs, detached tree and disk reopen', async () => {
  const { session, store, handle, sid } = await diskTreeSession()
  fake.queue = [{ text: 'answer A', usage: usage(11, 3, 1, 0, 0.125) }]
  await session.prompt('目标：完成学术报告 A；约束：禁止重复提交。')
  const a = lastAnswer(session)
  fake.queue = [{ text: 'answer B', usage: usage(13, 4, 2, 1, 0.25) }]
  await session.prompt('B 分支约束：必须保留 BRANCH-MIDDLE-817。')
  await handle.withWriter(async () => {
    session.high.appendMessage({ role: 'assistant', api: fake.model.api, provider: fake.model.provider, model: fake.model.id,
      content: [{ type: 'toolCall', id: 'saved-once', name: 'academic_save', arguments: { id: 'paper-b' } }],
      usage: usage(0, 0), stopReason: 'toolUse', timestamp: Date.now() })
    session.high.appendMessage({ role: 'toolResult', toolCallId: 'saved-once', toolName: 'academic_save',
      content: [{ type: 'text', text: 'committed paper-b once' }], isError: false,
      structuredContent: { ref: { type: 'paper', id: 'paper-b', rev: 7 } }, timestamp: Date.now() })
  })
  const b = session.high.manager.getLeafId()
  const alternate = { ...fake.model, id: 'tree-expensive-model', name: 'Tree expensive', cost: { input: 9, output: 18, cacheRead: 1, cacheWrite: 2 } }
  fake.models = [alternate]
  await session.setModel(alternate)
  fake.responder = (_prompt, context) => ({ text: summaryReply(context), usage: usage(31, 7, 5, 3, 0.75) })
  const budgetBefore = session.captureRuntimeState().budget
  const snapshot = session.treeSnapshot()
  assert.equal(snapshot.sessionId, sid)
  assert.ok(snapshot.nodes.some((node) => node.id === b && node.parentId && node.isActive))
  snapshot.nodes[0].childrenIds.push('mutated')
  assert.ok(!JSON.stringify(session.treeSnapshot()).includes('mutated'), 'snapshot is a detached serializable DTO')
  const returned = await session.navigateTree(a, true, snapshot.leafId)
  assert.equal(returned.cancelled, false)
  assert.ok(returned.summaryEntryId)
  const summary = session.high.manager.getEntry(returned.summaryEntryId)
  assert.match(summary.summary, /academic-branch-evidence-summary/)
  assert.match(summary.summary, /BRANCH-MIDDLE-817/)
  assert.match(summary.summary, /reported-success/)
  assert.match(summary.summary, /"rev":7/)
  assert.equal(session.captureRuntimeState().budget.requests, budgetBefore.requests + 1)
  assert.equal(fake.requests.at(-1).model.id, alternate.id)
  assert.equal(session.high.agent.state.model.id, alternate.id)
  assert.ok(session.messages.some((message) => message.role === 'branchSummary'))
  assert.equal(returned.snapshot.nodes.find((node) => node.id === b).isActive, false)
  fake.responder = null
  fake.queue = [{ text: 'answer C', usage: usage(17, 5, 3, 1, 0.5) }]
  await session.prompt('继续 C，只回读，不重复提交。')
  const c = lastAnswer(session)
  assert.match(seenText(fake.requests.at(-1)), /BRANCH-MIDDLE-817/)
  const receiptId = session.high.manager.getEntries().find((entry) => entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolCallId === 'saved-once').id
  const readback = await session.retryTool('read_context_source', { entryId: receiptId })
  assert.equal(readback.ok, true)
  assert.match(readback.text, /paper-b/)
  fake.responder = (_prompt, context) => ({ text: summaryReply(context), usage: usage(19, 6, 2, 1, 0.375) })
  const inherited = await session.navigateTree(a, true)
  assert.match(session.high.manager.getEntry(inherited.summaryEntryId).summary, /paper-b/, 'B evidence remains reachable through the earlier branch summary when leaving C')
  const spent = structuredClone(session.captureRuntimeState().budget)
  const final = await session.navigateTree(c, false)
  assert.equal(final.cancelled, false)
  assert.deepEqual(session.captureRuntimeState().budget, spent, 'free navigation never refunds task usage')
  const { receipts, ledger } = await readAccounting(session)
  assert.equal(receipts.length, 5)
  assert.equal(ledger.length, 5)
  assert.equal(receipts.filter((receipt) => receipt.purpose === 'branch-summary').length, 2)
  assert.equal(receipts.filter((receipt) => receipt.purpose === 'compaction').length, 0)
  assert.ok(receipts.filter((receipt) => receipt.purpose === 'branch-summary').every((receipt) => receipt.model === alternate.id && receipt.status === 'settled'))
  assert.equal(ledger.reduce((sum, row) => sum + row.costFromProvider, 0), 2)
  const diskBefore = await fs.readFile(handle.sessionFile, 'utf8')
  const messagesBefore = structuredClone(session.messages)
  const leafBefore = session.treeSnapshot().leafId
  await session.dispose()
  const reopenedHandle = await store.open(sid)
  assert.equal(reopenedHandle.manager.getLeafId(), leafBefore)
  assert.deepEqual(reopenedHandle.readActiveMessages(), messagesBefore)
  assert.equal(reopenedHandle.manager.buildSessionContext().model.modelId, alternate.id)
  const reopened = await open({ handle: reopenedHandle, sid })
  assert.equal(reopened.session.high.agent.state.model.id, alternate.id)
  assert.deepEqual(reopened.session.messages, messagesBefore)
  assert.equal(await fs.readFile(handle.sessionFile, 'utf8'), diskBefore, 'reopen does not invent history/model changes')
  assert.equal(fake.requests.length, 0, 'reopening never calls a provider')
  await reopened.session.dispose()
})

test('B05/D05 invalid summaries and explicit cancellation keep leaf, raw disk and host state; attempts still settle once', async () => {
  const { session, handle } = await diskTreeSession({ retry: true })
  fake.queue = [{ text: 'A' }, { text: 'B' }]
  await session.prompt('目标：A')
  const a = lastAnswer(session)
  await session.prompt('约束：B-FORBIDDEN-TO-DROP')
  const before = session.treeSnapshot()
  const rawBefore = await fs.readFile(handle.sessionFile, 'utf8')
  session.codemodeStore = { keep: 'on failure' }
  fake.responder = () => ({ text: '{"narrative":[]}', usage: usage(37, 9, 3, 2, 0.625) })
  await assert.rejects(session.navigateTree(a, true), /Academic summary contract/)
  assert.deepEqual(session.treeSnapshot(), before)
  assert.equal(await fs.readFile(handle.sessionFile, 'utf8'), rawBefore)
  assert.deepEqual(session.codemodeStore, { keep: 'on failure' })
  assert.equal(fake.requests.length, 3, 'contract error is not retried')
  let summarizing = false
  fake.responder = (_prompt, context) => {
    summarizing = true
    return { chunks: [summaryReply(context)], delayMs: 100 }
  }
  const pending = session.navigateTree(a, true)
  await until(() => summarizing, { label: 'production tree summary dispatch' })
  session.cancelTreeNavigation()
  const cancelled = await pending
  assert.equal(cancelled.cancelled, true)
  assert.equal(cancelled.aborted, true)
  assert.deepEqual(cancelled.snapshot, before)
  assert.deepEqual(session.codemodeStore, { keep: 'on failure' })
  assert.equal(await fs.readFile(handle.sessionFile, 'utf8'), rawBefore)
  assert.equal(fake.requests.length, 4)
  const accounting = await readAccounting(session)
  assert.equal(accounting.receipts.length, 4)
  assert.equal(accounting.ledger.length, 4)
  assert.equal(accounting.receipts.filter((receipt) => receipt.purpose === 'branch-summary' && receipt.status === 'settled').length, 2)
  assert.equal(session.captureRuntimeState().budget.requests, 3, 'failed and cancelled attempts both consume the B task budget')
  await assert.rejects(session.navigateTree(a, false, 'stale-leaf'), /已变化/)
  assert.equal(fake.requests.length, 4)
  await assert.rejects(session.navigateTree('foreign-session-entry', true), /not found/)
  assert.deepEqual(session.treeSnapshot(), before)
  session.abort()
  await session.waitForIdle()
  fake.responder = (_prompt, context) => ({ text: summaryReply(context) })
  assert.equal((await session.navigateTree(a, true)).cancelled, false, 'failure/cancel and an earlier conversation abort leave a fresh tree summary reusable')
  assert.deepEqual(session.codemodeStore, {})
  await session.dispose()
})

test('B05/D05 branch summaries share request/token budgets and exhausted navigation sends no request or disk change', async (t) => {
  for (const boundary of ['requests', 'tokens']) await t.test(boundary, async () => {
    const { session, handle } = await diskTreeSession(boundary === 'requests' ? { maxTurns: 2 } : { tokenBudget: 180 })
    fake.queue = [{ text: 'A', usage: usage(5, 2) }, { text: 'B', usage: usage(5, 2) }]
    await session.prompt('目标：A')
    const a = lastAnswer(session)
    await session.prompt('约束：B')
    const b = lastAnswer(session)
    fake.responder = (_prompt, context) => ({ text: summaryReply(context), usage: usage(150, 30, 5, 2, 0.25) })
    await session.navigateTree(a, true)
    assert.equal(fake.requests.length, 3)
    const spent = structuredClone(session.captureRuntimeState().budget)
    await session.navigateTree(b, false)
    assert.deepEqual(session.captureRuntimeState().budget, spent)
    const before = session.treeSnapshot()
    const disk = await fs.readFile(handle.sessionFile, 'utf8')
    await assert.rejects(session.navigateTree(a, true), /预算/)
    assert.equal(fake.requests.length, 3)
    assert.deepEqual(session.treeSnapshot(), before)
    assert.equal(await fs.readFile(handle.sessionFile, 'utf8'), disk)
    assert.deepEqual(session.captureRuntimeState().budget, spent)
    const { receipts, ledger } = await readAccounting(session)
    assert.equal(receipts.length, 3)
    assert.equal(ledger.length, 3)
    await session.dispose()
  })
})

test('B05/D05 branch summary 429 uses native SDK retry and cancellation stops retry without another charge', async (t) => {
  for (const cancel of [false, true]) await t.test(cancel ? 'cancel rate-limit backoff' : 'retry rate-limit response', async () => {
    const { session, events } = await diskTreeSession({ retry: true })
    fake.queue = [{ text: 'A' }, { text: 'B' }]
    await session.prompt('目标：A')
    const a = lastAnswer(session)
    await session.prompt('约束：B')
    const before = session.treeSnapshot()
    let summaries = 0
    session.high.settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 1, baseDelayMs: cancel ? 1000 : 1 } })
    fake.responder = (_prompt, context) => ++summaries === 1
      ? { error: '429 rate limit exceeded' }
      : { text: summaryReply(context), usage: usage(17, 6, 2, 1, 0.25) }
    const pending = session.navigateTree(a, true)
    if (cancel) {
      await until(() => events.some((event) => event.type === 'summarization_retry_scheduled'), { label: 'SDK branch summary rate-limit backoff' })
      session.cancelTreeNavigation()
      const result = await pending
      assert.equal(result.cancelled, true)
      assert.deepEqual(session.treeSnapshot(), before)
    } else assert.equal((await pending).cancelled, false)
    assert.equal(summaries, cancel ? 1 : 2)
    assert.equal(fake.requests.length, cancel ? 3 : 4)
    assert.ok(fake.requests.every((request) => request.model.provider === fake.model.provider && request.model.id === fake.model.id))
    const { receipts, ledger } = await readAccounting(session)
    assert.equal(receipts.length, fake.requests.length)
    assert.equal(ledger.length, fake.requests.length)
    assert.equal(receipts.filter((receipt) => receipt.purpose === 'branch-summary').length, summaries)
    assert.equal(session.captureRuntimeState().budget.requests, summaries + 1)
    await session.dispose()
  })
})

test('B05 SDK user targets return editor text, custom/model targets persist, and same-leaf navigation is a no-op', async () => {
  const { session, store, sid } = await diskTreeSession()
  fake.queue = [{ text: 'A' }, { text: 'B' }]
  await session.prompt('目标：用户 A')
  const a = lastAnswer(session)
  await session.setSection('branch-rules', 'only B')
  const custom = session.high.manager.getLeafId()
  await session.prompt('约束：用户 B 的可编辑内容')
  const userB = session.high.manager.getBranch().findLast((entry) => entry.type === 'message' && entry.message.role === 'user')
  session.codemodeStore = { unchanged: true }
  const same = session.treeSnapshot()
  assert.equal((await session.navigateTree(same.leafId, false)).leafId, same.leafId)
  assert.deepEqual(session.treeSnapshot(), same)
  assert.deepEqual(session.codemodeStore, { unchanged: true })
  const userTarget = await session.navigateTree(userB.id, false)
  assert.equal(userTarget.editorText, '约束：用户 B 的可编辑内容')
  assert.ok(!session.messages.some((message) => message.role === 'user' && message.content === userTarget.editorText))
  assert.equal(session.systemSections.get('branch-rules'), 'only B')
  assert.equal((await session.navigateTree(custom, false)).cancelled, false)
  const modelNode = session.high.manager.getEntries().find((entry) => entry.type === 'model_change')
  assert.equal((await session.navigateTree(modelNode.id, false)).cancelled, false)
  assert.equal(session.systemSections.has('branch-rules'), false)
  await session.navigateTree(a, false)
  assert.equal(fake.requests.length, 2)
  const before = session.treeSnapshot()
  await session.dispose()
  const reopened = await store.open(sid)
  assert.equal(reopened.manager.getLeafId(), before.leafId)
  reopened.close()
})

test('M02 production rewind restores SDK leaf, JSONL and host state after partial disk append failure', async (t) => {
  const { session, handle, store, sid } = await diskTreeSession()
  fake.queue = [{ text: 'A' }, { text: 'B' }]
  await session.prompt('目标：A')
  await session.setSection('rewind-rule', 'keep on failed rewind')
  await session.prompt('约束：B')
  session.codemodeStore = { keep: true }
  session.queueItems = [{ id: 'queued-before-rewind', kind: 'followUp', text: 'preserve me', at: 123, status: 'queued' }]
  const before = session.treeSnapshot()
  const raw = await fs.readFile(handle.sessionFile, 'utf8')
  const runtime = session.captureRuntimeState()
  const run = structuredClone(session.currentRun)
  const originalAppend = fsSync.appendFileSync
  const append = t.mock.method(fsSync, 'appendFileSync', (...args) => {
    if (String(args[0]) === handle.sessionFile) {
      originalAppend(args[0], String(args[1]).slice(0, 13))
      throw Object.assign(new Error('injected partial rewind ENOSPC'), { code: 'ENOSPC' })
    }
    return originalAppend(...args)
  })
  syncBuiltinESMExports()
  try { await assert.rejects(session.rewindHistory(1), /partial rewind ENOSPC/) }
  finally { append.mock.restore(); syncBuiltinESMExports() }
  assert.deepEqual(session.treeSnapshot(), before)
  assert.equal(await fs.readFile(handle.sessionFile, 'utf8'), raw)
  assert.deepEqual(session.captureRuntimeState(), runtime)
  assert.deepEqual(session.currentRun, run)
  assert.equal(session.systemSections.get('rewind-rule'), 'keep on failed rewind')
  const reopened = await store.open(sid)
  assert.equal(reopened.manager.getLeafId(), before.leafId)
  reopened.close()
  assert.ok(await session.rewindHistory(1) > 0, 'same runtime can rewind after the disk recovers')
  assert.equal(fake.requests.length, 2)
  await session.dispose()
})

test('B05 SDK append failure rolls back both pure navigation and a validated summary before writer commit', async (t) => {
  for (const summarize of [false, true]) await t.test(summarize ? 'summary append failure' : 'branch marker append failure', async (t) => {
    const { session, handle, store, sid } = await diskTreeSession()
    fake.queue = [{ text: 'A' }, { text: 'B' }]
    await session.prompt('目标：A')
    const a = lastAnswer(session)
    await session.prompt('约束：B')
    const before = session.treeSnapshot()
    const raw = await fs.readFile(handle.sessionFile, 'utf8')
    session.codemodeStore = { keep: true }
    fake.responder = (_prompt, context) => ({ text: summaryReply(context), usage: usage(17, 6, 2, 1, 0.5) })
    const originalAppend = fsSync.appendFileSync
    let injected = 0
    const append = t.mock.method(fsSync, 'appendFileSync', (...args) => {
      if (String(args[0]) === handle.sessionFile && injected++ === 0) throw Object.assign(new Error('injected SDK disk full'), { code: 'ENOSPC' })
      return originalAppend(...args)
    })
    syncBuiltinESMExports()
    try { await assert.rejects(session.navigateTree(a, summarize), /injected SDK disk full/) }
    finally { append.mock.restore(); syncBuiltinESMExports() }
    assert.deepEqual(session.treeSnapshot(), before)
    assert.equal(await fs.readFile(handle.sessionFile, 'utf8'), raw)
    assert.deepEqual(session.codemodeStore, { keep: true })
    const accounting = await readAccounting(session)
    assert.equal(accounting.receipts.length, summarize ? 3 : 2)
    assert.equal(accounting.ledger.length, summarize ? 3 : 2)
    const reopened = await store.open(sid)
    assert.equal(reopened.manager.getLeafId(), before.leafId)
    reopened.close()
    assert.equal((await session.navigateTree(a, false)).cancelled, false, 'the same SDK manager remains usable after failed I/O')
    await session.dispose()
  })
})
