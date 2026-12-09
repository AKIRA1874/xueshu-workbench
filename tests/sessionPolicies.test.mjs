import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installFakeModel, until, seenText } from './helpers/fakeModel.mjs'
import { mock, srcPath } from './helpers/ts-loader.mjs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-session-policy-'))
process.env.XUESHU_DATA_ROOT = path.join(tmp, 'data')
process.env.XUESHU_DATA_DIR = process.env.XUESHU_DATA_ROOT
process.env.APPDATA = path.join(tmp, 'appdata')
const workspace = path.join(tmp, 'workspace')
await fs.mkdir(workspace, { recursive: true })
after(async () => {
  await settleSessions()
  await fs.rm(tmp, { recursive: true, force: true })
})
const fake = await installFakeModel()
// Isolated fault re-injection for F02: mutate actual loaded modules, never source files on disk.
if (process.env.HEIMAO_POLICY_MUTANT === 'budget') {
  const file = srcPath('engine', 'session.ts')
  const original = await fs.readFile(file, 'utf8')
  const before = 'return Boolean(this.taskBudget && (this.taskBudget.requests >= this.cfg.runtime.maxTurns || budgetTokens(this.taskBudget) >= this.cfg.runtime.tokenBudget))'
  assert.ok(original.includes(before), 'budget mutation anchor exists')
  mock(file, original.replace(before, 'return this.turns >= this.cfg.runtime.maxTurns || this.totals.input + this.totals.output >= this.cfg.runtime.tokenBudget'))
}
if (process.env.HEIMAO_POLICY_MUTANT === 'nested') {
  const file = srcPath('pi', 'codemode.ts')
  const original = await fs.readFile(file, 'utf8')
  const before = 'if (host.execute) res = await host.execute('
  assert.ok(original.includes(before), 'nested mutation anchor exists')
  mock(file, original.replace(before, 'if (false && host.execute) res = await host.execute('))
}
const { DEFAULT_CONFIG } = await import('../src/main/config.ts')
const { ChatSession } = await import('../src/engine/session.ts')
const { createRunCodeTool } = await import('../src/pi/codemode.ts')
const { obj, str } = await import('@earendil-works/pi-schema')
const { getTask, taskStore } = await import('../src/main/taskRuns.ts')
const { emptyTaskBudget, addBudgetMessage, budgetTokens } = await import('../src/pi/taskBudget.ts')
const { deriveContext, estimateTokens, toolMessageGroups } = await import('../src/pi/context.ts')
const cfg = { ...DEFAULT_CONFIG, permission: 'full', workspace: { roots: [workspace], defaultRoot: workspace },
  runtime: { ...DEFAULT_CONFIG.runtime, telemetry: false, tokenBudget: 1_000_000, maxTurns: 20 } }
let counter = 0
async function settleSessions() {
  // The test worker owns this registry, including directly constructed/restarted runtimes.
  // SDK disposal and host finalizers are separate barriers; either may expose more pending work.
  do {
    await Promise.all(ChatSession.getLiveInstances().map(async (runtime) => {
      await runtime.ready()
      await runtime.dispose()
    }))
    await Promise.all(ChatSession.getShutdownFinalizers())
  } while (ChatSession.getLiveInstances().length || ChatSession.getShutdownFinalizers().length)
  assert.deepEqual(ChatSession.getShutdownFailures(), [], 'test teardown must surface failed host finalizers')
}
function session({ config = cfg, history = [], tools = [], confirm = async () => true, transcript = () => {} } = {}) {
  const done = [], logs = [], toolEnd = []
  const s = new ChatSession(config, { onDelta() {}, onToolStart() {}, onToolEnd: (e) => toolEnd.push(e), onDone: (e) => done.push(e), onConfirm: confirm,
    onTranscript: (messages) => transcript(messages, s.captureRuntimeState()) }, (line) => logs.push(line), history, [workspace], `policy-${++counter}`, tools)
  return { s, done, logs, toolEnd }
}
function readTool(name, execute) { return { name, label: name, description: name, parameters: obj({ path: str() }), replay: 'safe', readOnly: true, execute } }
function summaryReply(context) {
  const marker = 'HOST_ACADEMIC_SUMMARY_CONTRACT_V1\n'
  const text = context.messages.at(-1).content
  assert.ok(text.startsWith(marker), 'successful summary fixture must receive the production academic contract')
  return JSON.stringify({ contract: JSON.parse(text.slice(marker.length).split('\nEND_HOST_ACADEMIC_SUMMARY_CONTRACT')[0]), narrative: [] })
}
function reset(steps = []) { fake.queue = steps; fake.requests = []; fake.responder = null }
const usage = (input, output, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite, cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })

// A-01: an old totals-at-agent_end implementation starts a second request and fails these assertions.
test('A01 current message usage stops next request; cache counts and a new task resets its own budget', async () => {
  reset([{ toolCalls: [{ name: 'list_dir', args: { path: workspace } }], usage: usage(30, 20, 40, 10) }, { text: 'fresh', usage: usage(2, 1) }])
  const { s, done } = session({ config: { ...cfg, runtime: { ...cfg.runtime, tokenBudget: 100 } } })
  await s.prompt('budget one')
  assert.equal(fake.requests.length, 1)
  assert.equal(s.currentRun.status, 'paused')
  assert.equal(s.captureRuntimeState().budget.requests, 1)
  assert.equal(budgetTokens(s.captureRuntimeState().budget), 100)
  const id = s.currentRun.id
  await s.continueRun()
  assert.equal(fake.requests.length, 1, 'resume cannot reset spent budget')
  assert.equal(s.currentRun.id, id)
  await s.prompt('new independent task')
  assert.equal(fake.requests.length, 2)
  assert.notEqual(s.currentRun.id, id)
  assert.equal(s.currentRun.usage.input, 2)
  assert.equal(done.at(-1).usage.lastRequest.input, 2)
})

test('A01 per-request settlement sees finishTurn usage and maxTurns across restart, including crash before agent_end', async () => {
  reset([{ text: 'partial', stopReason: 'aborted', usage: usage(45, 5) }])
  const limited = { ...cfg, runtime: { ...cfg.runtime, maxTurns: 1 } }
  const first = session({ config: limited })
  await first.s.prompt('persist budget')
  const id = first.s.currentRun.id
  await until(async () => (await getTask(id))?.status === 'paused')
  const saved = await getTask(id)
  assert.equal(saved.budget.requests, 1)
  const restarted = new ChatSession(limited, { onDelta() {}, onToolStart() {}, onToolEnd() {}, onDone() {}, onConfirm: async () => true }, () => {}, first.s.messages, [workspace], saved.sessionId)
  await restarted.restoreTaskRun()
  await restarted.continueRun()
  assert.equal(fake.requests.length, 1)
  assert.equal(restarted.currentRun.usage.input, 45)
  assert.equal(restarted.captureRuntimeState().budget.requests, 1)
})

test('A01 missing provider usage is a separately labelled conservative estimate, not invented billing', () => {
  const budget = addBudgetMessage(emptyTaskBudget('r'), { role: 'assistant', content: [{ type: 'text', text: '中文结果' }], stopReason: 'stop', usage: usage(0, 0) }, 123)
  assert.equal(budget.input, 0)
  assert.equal(budget.output, 0)
  assert.ok(budget.estimatedTokens >= 127)
  assert.equal(budget.requests, 1)
})

test('C03 runtime budget adoption preserves each same-run high-water counter and rejects another run before activation', async (t) => {
  const { s } = session()
  t.after(() => s.dispose())
  await s.ready()
  const original = { runId: 'carried-budget', requests: 7, input: 101, output: 12, cacheRead: 13, cacheWrite: 14, estimatedTokens: 15 }
  s.adoptRuntimeState({ budget: original })
  s.adoptRuntimeState({ budget: { ...original, requests: 1, input: 2, output: 112, cacheRead: 3, cacheWrite: 114, estimatedTokens: 4 } })
  const expected = { ...original, output: 112, cacheWrite: 114 }
  assert.deepEqual(s.captureRuntimeState().budget, expected)
  s.adoptRuntimeState({ budget: emptyTaskBudget(original.runId) })
  assert.deepEqual(s.captureRuntimeState().budget, expected, 're-adopting a stale snapshot cannot reset any counter')
  s.adoptRuntimeState({ budget: { ...original, runId: 'another-run', requests: 999 } })
  assert.deepEqual(s.captureRuntimeState().budget, expected, 'an existing carried budget also binds its run before TaskRun activation')
})

test('C03 runtime budget adoption keeps the active run budget and usage above a stale snapshot', async (t) => {
  reset([{ text: 'budget retained', usage: usage(8, 4, 2, 1) }])
  const { s } = session()
  t.after(() => s.dispose())
  await s.prompt('active budget adoption')
  const expected = { runId: s.currentRun.id, requests: 9, input: 120, output: 60, cacheRead: 14, cacheWrite: 13, estimatedTokens: 90 }
  s.adoptRuntimeState({ budget: expected })
  s.adoptRuntimeState({ budget: emptyTaskBudget(expected.runId) })
  assert.deepEqual(s.captureRuntimeState().budget, expected)
  assert.deepEqual(s.currentRun.budget, expected)
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) assert.equal(s.currentRun.usage[key], expected[key])
  s.adoptRuntimeState({ budget: { ...expected, runId: 'another-active-run', requests: 999 } })
  assert.deepEqual(s.captureRuntimeState().budget, expected)
  assert.equal(fake.requests.length, 1)
})

test('A06 nested disabled tool is denied, audited, and code failure isError is visible to SDK', async () => {
  let calls = 0
  const tool = readTool('read_probe', async () => { calls++; return { content: [{ type: 'text', text: 'secret' }], details: {} } })
  reset([{ toolCalls: [{ name: 'run_code', args: { code: 'return await tools.read_probe({path:"x"})' } }] }, { text: 'handled failure' }])
  const { s, toolEnd } = session({ tools: [tool] })
  s.setToolEnabled('read_probe', false)
  await s.prompt('nested disabled')
  assert.equal(calls, 0)
  assert.equal(toolEnd.find((e) => e.name === 'run_code')?.isError, true)
  assert.match(JSON.stringify(s.messages), /停用/)
  const run = await getTask(s.currentRun.id)
  assert.ok(run)
})

test('A06 schema/readonly contract/error/cancel enforcement applies to the public nested executor', async () => {
  let reads = 0
  const { s } = session({ tools: [readTool('read_file_probe', async () => { reads++; return { content: [{ type: 'text', text: 'bad' }], details: {}, isError: true } })] })
  assert.equal((await s.executeApprovedTool('read_file_probe', {})).isError, true)
  assert.equal(reads, 0)
  assert.equal((await s.executeApprovedTool('read_file_probe', { path: 'a' })).isError, true)
  assert.equal(reads, 1, 'unknown external tools never gain implicit retries')
  const controller = new AbortController(); controller.abort()
  assert.equal((await s.executeApprovedTool('read_file_probe', { path: 'a' }, controller.signal)).isError, true)
  assert.equal(reads, 1)
  assert.equal((await s.executeApprovedTool('run_code', { code: 'return 1' })).isError, true)
  assert.equal((await s.executeApprovedTool('academic_workflow', {})).isError, true)
  s.setPermission('plan')
  assert.equal((await s.executeApprovedTool('read_file_probe', { path: 'a' })).isError, true)
  assert.equal(reads, 1)
})

test('A05 approval snapshots cannot mutate submitted arguments, and external write always requires confirmation', async () => {
  let executed, approved, confirmations = 0
  const write = { name: 'write_probe', label: 'write_probe', description: 'write', parameters: obj({ path: str() }), replay: 'never',
    execute: async (_id, args) => { executed = args; return { content: [{ type: 'text', text: args.path }], details: {} } } }
  const args = { path: 'original' }
  const { s } = session({ tools: [write], confirm: async ({ args: snapshot }) => {
    confirmations++; approved = snapshot
    assert.equal(Object.isFrozen(snapshot), true)
    args.path = 'mutated while approval pending'
    assert.throws(() => { snapshot.path = 'injected' }, TypeError)
    return true
  } })
  const result = await s.executeApprovedTool('write_probe', args)
  assert.equal(confirmations, 1)
  assert.equal(executed, approved)
  assert.equal(executed.path, 'original')
  assert.equal(result.isError, undefined)
})

test('B02 overflow retries only the request once; completed write is never replayed', async () => {
  reset()
  const history = Array.from({ length: 6 }, (_, index) => [
    { role: 'user', content: `Historical constraint ${index}: never repeat a completed write. ${'background '.repeat(350)}`, timestamp: index * 2 + 1 },
    { role: 'assistant', api: fake.model.api, provider: fake.model.provider, model: fake.model.id,
      content: [{ type: 'text', text: `Historical evidence ${index}: ${'archived evidence '.repeat(250)}` }],
      usage: usage(120, 40), stopReason: 'stop', timestamp: index * 2 + 2 }
  ]).flat()
  const { s, done } = session({ history })
  await s.ready()
  s.high.settingsManager.applyOverrides({ compaction: { enabled: true, reserveTokens: 2048, keepRecentTokens: 256 }, retry: { enabled: false } })
  const events = []
  s.high.subscribe((event) => events.push(event))
  let conversationCalls = 0, summaryCalls = 0, writeExecutions = 0
  const write = s.allTools.find((tool) => tool.name === 'write_file')
  const execute = write.execute.bind(write)
  write.execute = (...args) => { writeExecutions++; return execute(...args) }
  fake.responder = (_prompt, context) => {
    if (seenText({ messages: context.messages }).includes('You are a context summarization assistant.')) {
      summaryCalls++
      return { text: summaryReply(context) }
    }
    conversationCalls++
    if (conversationCalls === 1) return { toolCalls: [{ name: 'write_file', args: { path: path.join(workspace, 'once.txt'), content: 'unique' } }] }
    if (conversationCalls === 2) return { error: 'maximum context length exceeded' }
    return { text: 'done after bounded retry' }
  }
  await s.prompt('write once then finish')
  assert.equal(conversationCalls, 3, 'one initial request, one overflow and exactly one recovered request')
  assert.ok(summaryCalls >= 1 && summaryCalls <= 2, 'SDK may summarize history and a split turn prefix, with bounded calls')
  assert.equal(fake.requests.length, conversationCalls + summaryCalls)
  assert.equal(done.length, 1)
  assert.equal(done[0].finishReason, 'stop')
  assert.equal(writeExecutions, 1, 'an already completed filesystem write must never execute again')
  assert.equal(s.currentRun.steps.filter((step) => step.tool === 'write_file').length, 1)
  assert.equal(await fs.readFile(path.join(workspace, 'once.txt'), 'utf8'), 'unique')
  assert.equal(s.captureRuntimeState().budget.requests, conversationCalls + summaryCalls, 'summaries and recovery both spend the same task request budget')
  assert.equal(events.filter((event) => event.type === 'compaction_start' && event.reason === 'overflow').length, 1)
  assert.equal(events.filter((event) => event.type === 'compaction_end' && event.reason === 'overflow' && event.willRetry && event.result).length, 1)
  assert.equal(events.filter((event) => event.type === 'agent_settled').length, 1)
  assert.ok(s.high.manager.getEntries().some((entry) => entry.type === 'compaction'))
  assert.match(seenText(fake.requests.at(-1)), /unique/)
})

test('B02 repeated overflow terminates, and non-overflow errors never get an automatic extra request', async () => {
  for (const [error, expected] of [['maximum context length exceeded', 2], ['network unavailable', 1]]) {
    reset()
    const history = Array.from({ length: 6 }, (_, index) => [
      { role: 'user', content: `Historical user ${index}: ${'background '.repeat(350)}`, timestamp: index * 2 + 1 },
      { role: 'assistant', api: fake.model.api, provider: fake.model.provider, model: fake.model.id,
        content: [{ type: 'text', text: `Historical assistant ${index}: ${'archived evidence '.repeat(250)}` }],
        usage: usage(120, 40), stopReason: 'stop', timestamp: index * 2 + 2 }
    ]).flat()
    const { s, done } = session({ history })
    await s.ready()
    s.high.settingsManager.applyOverrides({ compaction: { enabled: true, reserveTokens: 2048, keepRecentTokens: 256 }, retry: { enabled: false } })
    let conversationCalls = 0, summaryCalls = 0
    const events = []
    s.high.subscribe((event) => events.push(event))
    fake.responder = (_prompt, context) => {
      if (seenText({ messages: context.messages }).includes('You are a context summarization assistant.')) {
        summaryCalls++
        return { text: summaryReply(context) }
      }
      conversationCalls++
      return { error }
    }
    await s.prompt('bounded error')
    assert.equal(conversationCalls, expected)
    assert.equal(fake.requests.length, conversationCalls + summaryCalls)
    assert.equal(done.length, 1)
    assert.equal(done[0].finishReason, 'error')
    assert.equal(s.captureRuntimeState().budget.requests, fake.requests.length)
    assert.equal(events.filter((event) => event.type === 'agent_settled').length, 1)
    assert.equal(events.filter((event) => event.type === 'compaction_start').length, error.startsWith('maximum') ? 1 : 0)
    if (error.startsWith('maximum')) assert.ok(summaryCalls >= 1 && summaryCalls <= 2)
    else assert.equal(summaryCalls, 0, 'non-overflow transport failures must not trigger summarization or recovery')
  }
})

test('B01/B02 offline summary retains early full constraints, receipts, failed attempts, provenance, all tool batches and raw history', () => {
  const messages = [{ role: 'system', content: 'system rules', timestamp: 0 }, { role: 'user', content: '任何时候都须保留罕见约束-AZ19；不得覆写已成功产物。' + '更多普通约束。'.repeat(30), timestamp: 1 }]
  for (let i = 0; i < 15; i++) messages.push(
    { role: 'assistant', content: [{ type: 'toolCall', id: `c${i}`, name: 'write_file', arguments: { path: `artifact-${i}.md`, rev: i } }], timestamp: 2 + i * 2 },
    { role: 'toolResult', toolCallId: `c${i}`, toolName: 'write_file', content: [{ type: 'text', text: `receipt-${i} ` + 'intermediate '.repeat(4000) }], structuredContent: { path: `artifact-${i}.md`, rev: i }, isError: i === 3, timestamp: 3 + i * 2 })
  messages.push({ role: 'user', content: '继续下一步核对来源，不要重复写入。', timestamp: 100 })
  const raw = JSON.stringify(messages)
  const result = deriveContext(messages, 12000, { outputTokens: 2000 })
  assert.equal(JSON.stringify(messages), raw, 'full raw originals are untouched')
  assert.ok(result.state.summary)
  assert.match(result.state.summary.text, /罕见约束-AZ19/)
  assert.equal(result.state.summary.goalsAndConstraints[0].text, messages[1].content)
  assert.equal(result.state.summary.operations.find((op) => op.id === 'c3').status, 'failed')
  assert.deepEqual(result.state.summary.operations[0].artifactAndVersion, { path: 'artifact-0.md', rev: 0 })
  assert.equal(result.state.summary.source.from, 0)
  assert.equal(result.state.summary.source.hash.length, 64)
  assert.equal(result.state.summaryCost, 0)
  assert.ok(result.state.afterTokens < result.state.beforeTokens / 2)
  const flat = toolMessageGroups(result.messages).flatMap((g) => g.messages)
  assert.deepEqual(flat, result.messages)
  const failed = deriveContext(messages, 12000, { previous: result.state, summarize() { throw new Error('injected summary failure') } })
  assert.equal(failed.messages, messages)
  assert.deepEqual(failed.state, result.state)
  assert.match(failed.error, /injected/)
})

test('B02 multi-tool group, partial failure, orphan exclusion and image/schema/output reserves are explicit', () => {
  const messages = [{ role: 'user', content: [{ type: 'image', data: 'x', mimeType: 'image/png' }] },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'a', name: 'read_file', arguments: {} }, { type: 'toolCall', id: 'b', name: 'search_text', arguments: {} }] },
    { role: 'toolResult', toolCallId: 'a', content: [{ type: 'text', text: 'yes' }], isError: false },
    { role: 'toolResult', toolCallId: 'b', content: [{ type: 'text', text: 'no' }], isError: true },
    { role: 'toolResult', toolCallId: 'orphan', content: [] }, { role: 'user', content: 'current' }]
  const groups = toolMessageGroups(messages)
  assert.equal(groups[1].messages.length, 3)
  assert.ok(!groups.flatMap((g) => g.messages).includes(messages[4]))
  assert.ok(estimateTokens(messages) >= 6000)
  const result = deriveContext(messages, 24000, { outputTokens: 4000, systemPrompt: 'rules', tools: [{ name: 'example', parameters: { type: 'object' } }] })
  assert.ok(result.state.reservedTokens > 4000)
})

test('C04 VM aggregate matches ordinary reads with much smaller model output; state commits only fully successful batches', async () => {
  const sources = ['A', 'B', 'C'].map((name, i) => ({ name, count: i + 1, noise: 'intermediate '.repeat(5000) }))
  let calls = 0, committed = {}, commits = 0
  const tool = readTool('read_probe', async (_id, { path }) => { calls++; return { content: [{ type: 'text', text: JSON.stringify(sources[Number(path)]) }], details: {} } })
  const run = createRunCodeTool([tool], false, { getStore: () => committed, commitStore: (next) => { committed = next; commits++ } })
  const result = await run.execute('batch', { code: `const rows = await Promise.all([0,1,2].map(async i => JSON.parse((await tools.read_probe({path:String(i)})).content[0].text))); const out = {total:rows.reduce((n,r)=>n+r.count,0),sources:rows.map(r=>r.name)}; store('receipt',out); return out` })
  assert.equal(result.isError, false)
  const text = result.content[0].text
  assert.deepEqual(JSON.parse(text), { total: 6, sources: ['A', 'B', 'C'] })
  assert.equal(calls, 3)
  assert.ok(text.length < JSON.stringify(sources).length / 100)
  assert.equal(commits, 1)
  const checkpoint = structuredClone(committed)
  const fail = await run.execute('fail', { code: `store('receipt', 'must rollback'); throw new Error('rollback')` })
  assert.equal(fail.isError, true)
  assert.deepEqual(JSON.parse(JSON.stringify(committed)), checkpoint)
  const restored = createRunCodeTool([], false, { getStore: () => JSON.parse(JSON.stringify(committed)) })
  assert.deepEqual(JSON.parse((await restored.execute('read-state', { code: `return load('receipt')` })).content[0].text), checkpoint.receipt)
  const cancelled = new AbortController(); cancelled.abort()
  assert.equal((await run.execute('cancel', { code: `store('receipt', 'bad')` }, cancelled.signal)).isError, true)
  assert.deepEqual(JSON.parse(JSON.stringify(committed)), checkpoint)
  const bounded = await run.execute('output', { code: `text('x'.repeat(50000))` })
  assert.ok(bounded.content[0].text.length <= 16100)
})

test('C04 caught nested failure remains auditable error and cannot commit VM state; writes are never exposed', async () => {
  let writes = 0, commits = 0
  const bad = readTool('bad_read', async () => ({ content: [{ type: 'text', text: 'read failed' }], details: {}, isError: true }))
  const write = { ...readTool('write_forbidden', async () => { writes++; return { content: [], details: {} } }), replay: 'never' }
  const run = createRunCodeTool([bad, write], false, { commitStore: () => { commits++ } })
  const result = await run.execute('caught', { code: `try { await tools.bad_read({path:'x'}) } catch(e) {} store('bad',1); return 'not success'` })
  assert.equal(result.isError, true)
  assert.equal(commits, 0)
  assert.equal((await run.execute('write', { code: `await tools.write_forbidden({path:'x'})` })).isError, true)
  assert.equal(writes, 0)
})

test('E01 stable queue IDs survive rebuild, individual withdrawal does not consume duplicate text, and consumption is persisted before transcript callback', async () => {
  reset([{ text: 'base' }, { text: 'steer one' }, { text: 'follow one' }])
  const snapshots = []
  const first = session()
  first.s.steer('duplicate'); first.s.followUp('duplicate'); first.s.steer('withdraw')
  const items = first.s.queueStatus().items
  assert.equal(first.s.queueStatus().queued, 3)
  assert.equal(first.s.removeQueued(items[2].id), true)
  assert.equal(first.s.removeQueued(items[2].id), false)
  const saved = first.s.captureRuntimeState()
  const restored = session({ transcript: (_messages, state) => snapshots.push(state) })
  restored.s.adoptRuntimeState(saved); restored.s.adoptRuntimeState(saved)
  assert.equal(restored.s.queueStatus().queued, 2)
  await restored.s.prompt('start')
  assert.equal(restored.s.queueStatus().queued, 0)
  assert.equal(restored.s.queueStatus().items.filter((i) => i.status === 'consumed').length, 2)
  assert.equal(restored.s.messages.filter((m) => m.queueId === items[0].id).length, 1)
  assert.equal(restored.s.messages.filter((m) => m.queueId === items[1].id).length, 1)
  assert.equal(restored.s.messages.filter((m) => m.queueId === items[2].id).length, 0)
  assert.ok(snapshots.some((s) => s.queueItems?.find((i) => i.id === items[0].id)?.status === 'consumed'))
  const again = session({ history: restored.s.messages })
  again.s.adoptRuntimeState(saved)
  assert.equal(again.s.queueStatus().queued, 0, 'transcript queueId defeats stale queued runtime snapshots')
})

test('test cleanup drains every live session and late nested TaskRun finalizer before removing its data directory', async (t) => {
  reset([{ text: 'cleanup fixture' }])
  const { s } = session()
  const raw = new ChatSession(cfg, { onDelta() {}, onToolStart() {}, onToolEnd() {}, onDone() {}, onConfirm: async () => true },
    () => {}, [], [workspace], `cleanup-raw-${++counter}`)
  await s.prompt('settle the runtime before its host finalizers')
  const run = structuredClone(s.currentRun)
  let releaseOuter, releaseNested, nested, outerSaved = false, cleanupSettled = false
  const outerGate = new Promise((resolve) => { releaseOuter = resolve })
  const nestedGate = new Promise((resolve) => { releaseNested = resolve })
  const event = { id: `${run.id}_cleanup`, runId: run.id, seq: run.eventCount + 1, at: Date.now(), type: 'note', data: { stage: 'late nested cleanup finalizer' } }
  const outer = s.trackShutdownFinalizer((async () => {
    await outerGate
    await taskStore().save({ ...run, title: 'LATE-CLEANUP-CHECKPOINT' })
    nested = s.trackShutdownFinalizer((async () => {
      await nestedGate
      await taskStore().appendEvent(event)
    })())
    outerSaved = true
  })())
  // Release both gates even when the negative control fails so teardown itself stays deterministic.
  t.after(async () => {
    releaseOuter(); releaseNested()
    await outer
    await nested
    await Promise.all(ChatSession.getLiveInstances().map(async (runtime) => { await runtime.ready(); await runtime.dispose() }))
    while (ChatSession.getShutdownFinalizers().length) await Promise.all(ChatSession.getShutdownFinalizers())
  })
  const cleanup = settleSessions().then(() => { cleanupSettled = true })
  await until(() => s.isDisposing || cleanupSettled, { label: 'cleanup runtime disposal' })
  assert.equal(s.isDisposing, true, 'cleanup must dispose sessions, including instances constructed outside the local factory')
  await until(() => !ChatSession.getLiveInstances().includes(s), { label: 'SDK disposal before host finalizers' })
  assert.equal(cleanupSettled, false, 'an idle and disposed SDK cannot release a pending host write')
  releaseOuter()
  await until(() => outerSaved, { label: 'late TaskRun checkpoint' })
  assert.equal(cleanupSettled, false, 'cleanup must discover a finalizer registered while another finalizer settles')
  releaseNested()
  await cleanup
  assert.equal(raw.isDisposing, true, 'directly constructed runtimes are drained too')
  assert.deepEqual(ChatSession.getLiveInstances(), [])
  assert.deepEqual(ChatSession.getShutdownFinalizers(), [])
  assert.equal((await getTask(run.id)).title, 'LATE-CLEANUP-CHECKPOINT')
  assert.ok((await taskStore().listEvents(run.id)).some((entry) => entry.id === event.id))
})
