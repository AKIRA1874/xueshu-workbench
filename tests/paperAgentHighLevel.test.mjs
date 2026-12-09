import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { register, mock, srcPath } from './helpers/ts-loader.mjs'
import { createHash } from 'node:crypto'
import { installFakeModel, until } from './helpers/fakeModel.mjs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paper-agent-high-level-'))
process.env.XUESHU_DATA_ROOT = tmp
process.env.XUESHU_DATA_DIR = tmp
register()
globalThis.__paperAgentTestRoot = tmp
// 配置完全替换：不加载真实配置/密钥或执行历史目录迁移。
mock(srcPath('main', 'config.ts'), 'import { mkdir } from "node:fs/promises"; export const dataDir = () => globalThis.__paperAgentTestRoot; export const ensureDataDir = () => mkdir(dataDir(), { recursive: true }); export const loadConfig = async () => globalThis.__paperAgentTestConfig;')
const fake = await installFakeModel()
const { AgentSession, SessionManager } = await import('@earendil-works/pi-coding-agent')
const { createAssistantMessageEventStream } = await import('@earendil-works/pi-ai')
const { HighLevelSession } = await import('../src/pi/highLevelSession.ts')
const { writeWithTools } = await import('../src/main/paperAgent.ts')
const { ACADEMIC_CONTRACT_MARKER } = await import('../src/pi/academicSummary.ts')
const { writeSection } = await import('../src/main/paper.ts')
const { DocumentJobs } = await import('../src/main/documentJobs.ts')
const { configurePricing } = await import('../src/pi/ledger.ts')
const originalFetch = globalThis.fetch
globalThis.fetch = () => { throw new Error('Paper Agent tests forbid network access') }
after(async () => {
  globalThis.fetch = originalFetch
  delete globalThis.__paperAgentTestRoot
  delete globalThis.__paperAgentTestConfig
  await fs.rm(tmp, { recursive: true, force: true })
})

const ctx = {
  evidence: '本节受控证据：隔离样本312家，低资源模型仍能收敛。',
  glossary: [{ src: 'retrieval augmentation', dst: '检索增强' }],
  sections: [{ title: '引言', content: '已保存的原生章节，版本4。' }],
  outline: '1 引言\n2 研究方法', refs: '[@fixture2026] 隔离参考文献',
  lang: 'zh', words: 500, instruction: '仅使用已挂证据', title: '隔离测试论文',
  abstract: '', keywords: [], sectionTitle: '研究方法', prevTail: '前节结尾。'
}
const pricing = { currency: 'CNY', inputPerMillion: 2, outputPerMillion: 6 }
let serial = 0
async function fixture() {
  const root = path.join(tmp, `case-${++serial}`)
  await fs.mkdir(root)
  globalThis.__paperAgentTestRoot = root
  fake.queue = []
  fake.requests = []
  fake.responder = null
  fake.model = { ...fake.model, contextWindow: 128000 }
  configurePricing(pricing)
  const llm = { model: fake.model.id, providerId: 'fake', apiKey: 'fixture-only-no-real-key', contextWindow: 128000, maxTokens: 4096, pricing }
  const app = { llm, workspace: { defaultRoot: root } }
  globalThis.__paperAgentTestConfig = app
  return { root, llm, app, signal: new AbortController().signal }
}
const ledgerRows = async (root) => {
  try { return (await fs.readFile(path.join(root, 'pi', 'costs.jsonl'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line)) }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
}
const receipts = async (root) => {
  const dir = path.join(root, 'pi', 'requests')
  try { return Promise.all((await fs.readdir(dir)).filter((file) => file.endsWith('.json')).map(async (file) => JSON.parse(await fs.readFile(path.join(dir, file), 'utf8')))) }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
}
function observe(t, options = {}) {
  const high = [], events = [], disposed = [], aborted = []
  const prompt = HighLevelSession.prototype.prompt
  const abort = HighLevelSession.prototype.abort
  const dispose = HighLevelSession.prototype.dispose
  t.mock.method(HighLevelSession.prototype, 'prompt', async function (...args) {
    high.push(this)
    this.settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 }, ...options.settings })
    this.subscribe((event) => events.push(event))
    return prompt.apply(this, args)
  })
  t.mock.method(HighLevelSession.prototype, 'abort', async function (...args) { aborted.push(this); return abort.apply(this, args) })
  t.mock.method(HighLevelSession.prototype, 'dispose', function (...args) { disposed.push(this); return dispose.apply(this, args) })
  return { high, events, disposed, aborted }
}
const call = (f, signal = f.signal, onDelta = () => {}, timeout) => writeWithTools(f.app, f.llm, ctx, signal, onDelta, timeout)
function summaryReply(prompt, alter = (value) => value) {
  if (!prompt.startsWith(ACADEMIC_CONTRACT_MARKER)) return null
  const contract = JSON.parse(prompt.slice(ACADEMIC_CONTRACT_MARKER.length).split('\nEND_HOST_ACADEMIC_SUMMARY_CONTRACT')[0])
  return { text: JSON.stringify(alter({ contract, narrative: [] })) }
}
function respondWithContract(alter) {
  fake.responder = (prompt) => summaryReply(prompt, alter) ?? fake.queue.shift()
}
const summaryRequests = () => fake.requests.filter((request) => request.prompt?.startsWith(ACADEMIC_CONTRACT_MARKER))
const compactionSettings = { compaction: { enabled: true, reserveTokens: 4096, keepRecentTokens: 1 } }
const toolStep = (name, args = {}) => ({ toolCalls: [{ name, args }], stopReason: 'toolUse' })
function abortableProvider(t) {
  const originalStream = fake.stream
  t.after(() => { fake.stream = originalStream })
  // 通用 fake 的 hang 有意永不结束，取消测试需要另一个会响应 signal 的 transport 替身。
  fake.stream = (model, context, options) => {
    fake.requests.push({ messages: structuredClone(context.messages) })
    const output = createAssistantMessageEventStream()
    const finish = () => {
      const message = {
        role: 'assistant', api: model.api, provider: model.provider, model: model.id,
        content: [], timestamp: Date.now(), stopReason: 'aborted', errorMessage: 'fixture aborted',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
      }
      output.push({ type: 'error', reason: 'aborted', error: message })
      output.end(message)
    }
    if (options.signal.aborted) finish()
    else options.signal.addEventListener('abort', finish, { once: true })
    return output
  }
}

test('F-03 genuine high-level session owns a multi-tool paper job with only controlled read-only tools and no persistent SDK history', async (t) => {
  const f = await fixture()
  const observed = observe(t)
  const originalCtx = structuredClone(ctx)
  fake.queue = [toolStep('read_glossary', { query: 'retrieval' }), toolStep('read_evidence'), toolStep('read_section', { title: '引言' }), toolStep('read_outline'), { text: '以下是本节的正文：本研究采用检索增强，并依据312家样本完成分析。' }]
  const streamed = []
  const result = await call(f, f.signal, (delta) => streamed.push(delta))
  assert.equal(result.ok, true, result.error)
  assert.equal(result.text, '本研究采用检索增强，并依据312家样本完成分析。')
  assert.equal(streamed.join(''), '以下是本节的正文：本研究采用检索增强，并依据312家样本完成分析。')
  assert.equal(observed.high.length, 1, 'all tools share one high-level session, not one per paragraph')
  const high = observed.high[0]
  assert.ok(high.sdk instanceof AgentSession)
  assert.ok(high.manager instanceof SessionManager)
  assert.equal(high.manager.isPersisted(), false)
  assert.equal(high.manager.getSessionFile(), undefined)
  assert.deepEqual(high.sdk.getAllTools().map((tool) => tool.name).sort(), ['read_context_source', 'read_evidence', 'read_glossary', 'read_outline', 'read_section'])
  const branch = high.manager.getBranch()
  assert.equal(branch.filter((entry) => entry.type === 'message' && entry.message.role === 'toolResult').length, 4)
  assert.match(JSON.stringify(fake.requests.at(-1).messages), /检索增强|312家|版本4|fixture2026/)
  assert.match(JSON.stringify(fake.requests[0]), /论文的作者|仅使用已挂证据/)
  assert.equal(observed.events.filter((event) => event.type === 'agent_settled').length, 1)
  assert.equal(observed.disposed.length, 1)
  assert.equal(high.isIdle, true)
  assert.deepEqual(ctx, originalCtx, 'domain documents/versions are not mutated by SDK history')
  const rows = await ledgerRows(f.root)
  assert.equal(rows.length, fake.requests.length)
  assert.equal(new Set(rows.map((row) => row.requestId)).size, rows.length)
  assert.ok(rows.every((row) => row.task === 'paper' && row.purpose === 'paper'))
  assert.equal(new Set(rows.map((row) => row.sessionId)).size, 1)
  assert.ok((await receipts(f.root)).every((receipt) => receipt.status === 'settled'))
  assert.doesNotMatch(JSON.stringify(rows) + JSON.stringify(await receipts(f.root)), /fixture-only-no-real-key/)
})

test('F-03 document budget and request intent are durable before dispatch, and each terminal settles before the next tool round', async (t) => {
  const f = await fixture()
  observe(t)
  const controller = new AbortController()
  const jobs = new DocumentJobs(path.join(f.root, 'document-jobs'))
  await jobs.begin({ jobId: 'paper-job', type: 'paper', id: 'paper-domain', baselineRev: 4, baselineText: '原文' }, controller)
  const originalStream = fake.stream
  let dispatches = 0
  t.after(() => { fake.stream = originalStream })
  // Gate the actual provider boundary with real persisted snapshots/receipts using an async-safe wrapper.
  const { readFileSync, readdirSync } = await import('node:fs')
  fake.stream = (model, context, options) => {
    const saved = JSON.parse(readFileSync(path.join(f.root, 'document-jobs', 'snapshots.json'), 'utf8'))[0]
    const receiptRows = readdirSync(path.join(f.root, 'pi', 'requests')).filter((file) => file.endsWith('.json')).map((file) => JSON.parse(readFileSync(path.join(f.root, 'pi', 'requests', file), 'utf8')))
    assert.equal(saved.budget.usage.requests, dispatches + 1)
    assert.equal(receiptRows.filter((receipt) => receipt.status === 'pending').length, 1)
    assert.equal(receiptRows.filter((receipt) => receipt.status === 'settled').length, dispatches)
    assert.ok(receiptRows.some((receipt) => receipt.requestId === options.headers['x-workbench-request-id']))
    if (dispatches) assert.equal(saved.budget.usage.input, dispatches * 120)
    dispatches++
    assert.equal(options.temperature, 0.45)
    assert.equal(options.maxTokens, 660)
    return originalStream(model, context, options)
  }
  fake.queue = [toolStep('read_evidence'), { text: '本研究依据受控材料展开分析。', usage: { cost: { total: 0.25 } } }]
  const result = await jobs.run('paper-job', 'task-paper', f.llm, { maxRequests: 2 }, () => call(f, controller.signal))
  assert.equal(result.ok, true, result.error)
  const [job] = await jobs.list({ type: 'paper', id: 'paper-domain' })
  assert.equal(job.baselineRev, 4)
  assert.equal(job.baselineText, '原文')
  assert.equal(job.budget.usage.requests, 2)
  assert.equal(job.budget.usage.input, 240)
  assert.equal(job.budget.usage.output, 80)
  assert.equal(job.budget.usage.estimatedTokens, 0)
  const rows = await ledgerRows(f.root)
  assert.equal(rows.length, 2)
  assert.ok(rows.every((row) => row.taskRunId === 'task-paper'))
  assert.equal(rows.at(-1).costFromProvider, 0.25, 'known legacy cost.total does not require the new SDK flag')
  await jobs.finish('paper-job', 'done')
})

test('F-03 exhausted document budgets block the next tool-loop request and cannot trigger fallback dispatch', async (t) => {
  const f = await fixture()
  const observed = observe(t)
  const controller = new AbortController()
  const jobs = new DocumentJobs(path.join(f.root, 'document-jobs'))
  await jobs.begin({ jobId: 'budget-job', type: 'paper', id: 'paper-budget' }, controller)
  fake.queue = [toolStep('read_evidence'), { text: 'MUST NOT DISPATCH' }]
  const result = await jobs.run('budget-job', 'task-budget', f.llm, { maxRequests: 1 }, () => call(f, controller.signal))
  assert.equal(result.ok, false)
  assert.equal(result.fallback, false)
  assert.match(result.error, /预算/)
  assert.equal(fake.requests.length, 1)
  assert.equal((await ledgerRows(f.root)).length, 1)
  assert.equal(observed.events.filter((event) => event.type === 'agent_settled').length, 1)
  assert.equal(observed.high[0].isIdle, true)
  await jobs.finish('budget-job', 'failed')
})

test('F-03 real SDK retry creates a distinct request receipt for each attempt and settles only once', async (t) => {
  const f = await fixture()
  const observed = observe(t)
  fake.queue = [{ error: '503 service unavailable, overloaded' }, { text: '重试后的论文正文。' }]
  const result = await call(f)
  assert.equal(result.ok, true, result.error)
  assert.equal(result.text, '重试后的论文正文。')
  assert.equal(fake.requests.length, 2)
  assert.ok(observed.events.some((event) => event.type === 'auto_retry_start'))
  assert.equal(observed.events.filter((event) => event.type === 'agent_settled').length, 1)
  const rows = await ledgerRows(f.root)
  assert.equal(rows.length, 2)
  assert.notEqual(rows[0].requestId, rows[1].requestId)
  assert.equal(rows[0].incomplete, true)
  assert.deepEqual(rows.map((row) => row.attempt), [1, 2])
})

test('F-03 a retry discards failed draft text and tool narration from the final paper while charging both attempts', async (t) => {
  const f = await fixture()
  const observed = observe(t)
  const originalStream = fake.stream
  t.after(() => { fake.stream = originalStream })
  fake.queue = [{ error: '503 overloaded' }, toolStep('read_evidence'), { text: '本研究依据受控证据形成最终正文。' }]
  let attempts = 0
  fake.stream = (model, context, options) => {
    const source = originalStream(model, context, options)
    const prefix = ++attempts === 1 ? '失败请求留下的半段正文。' : attempts === 2 ? '工具轮的过程说明。' : ''
    return (async function* () {
      if (prefix) {
        const partial = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), content: [{ type: 'text', text: prefix }] }
        yield { type: 'start', partial }
        yield { type: 'text_delta', delta: prefix, partial }
      }
      for await (const event of source) if (!prefix || event.type !== 'start') yield event
    })()
  }
  const deltas = []
  const result = await call(f, f.signal, (delta) => deltas.push(delta))
  assert.equal(result.ok, true, result.error)
  assert.equal(result.text, '本研究依据受控证据形成最终正文。')
  assert.ok(deltas.join('').includes('失败请求留下的半段正文。'), 'append-only live progress remains available')
  assert.equal(fake.requests.length, 3)
  assert.equal((await ledgerRows(f.root)).length, 3)
  assert.equal(observed.events.filter((event) => event.type === 'agent_settled').length, 1)
})

test('F-03 real SDK threshold compaction uses the same charged host stream without leaking summary text into the paper', async (t) => {
  const f = await fixture()
  fake.model.contextWindow = 32768
  const observed = observe(t, { settings: { compaction: { enabled: true, reserveTokens: 4096, keepRecentTokens: 1 } } })
  respondWithContract()
  fake.queue = [toolStep('read_evidence'), { text: '需要保存的论文章节正文。', usage: { input: 31000, totalTokens: 31040 } }]
  const result = await call(f)
  assert.equal(result.ok, true, result.error)
  assert.equal(result.text, '需要保存的论文章节正文。')
  assert.ok(observed.events.some((event) => event.type === 'compaction_start'))
  assert.ok(observed.high[0].manager.getEntries().some((entry) => entry.type === 'compaction'))
  assert.equal(fake.requests.length, 3)
  assert.equal((await ledgerRows(f.root)).length, 3, 'assistant/tool-loop/SDK summary each charged once')
  assert.equal(observed.events.filter((event) => event.type === 'agent_settled').length, 1)
})

test('F-03 caller cancellation aborts the actual high-level stream and finishes accounting before return', { timeout: 10000 }, async (t) => {
  const f = await fixture()
  const observed = observe(t)
  const controller = new AbortController()
  abortableProvider(t)
  const pending = call(f, controller.signal)
  await until(() => fake.requests.length === 1, { label: 'paper provider started' })
  controller.abort()
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.error, '已停止')
  assert.notEqual(result.fallback, true)
  assert.equal(observed.aborted.length, 1)
  assert.equal(observed.events.filter((event) => event.type === 'agent_settled').length, 1)
  assert.equal(observed.events.find((event) => event.type === 'agent_settled').aborted, true)
  assert.equal(observed.disposed.length, 1)
  assert.equal(observed.high[0].isIdle, true)
  assert.equal((await ledgerRows(f.root)).length, 1)
  assert.equal((await ledgerRows(f.root))[0].incomplete, true)
  assert.equal((await receipts(f.root))[0].status, 'settled')
})

test('F-03 timeout aborts the high-level session, and an already-aborted call creates no session or request', { timeout: 10000 }, async (t) => {
  const f = await fixture()
  const observed = observe(t)
  abortableProvider(t)
  const result = await call(f, f.signal, () => {}, 60)
  assert.equal(result.ok, false)
  assert.equal(result.error, '这次写作超时，已停止')
  assert.notEqual(result.fallback, true)
  assert.equal(observed.aborted.length, 1)
  assert.equal(observed.high[0].isIdle, true)
  const before = fake.requests.length
  const controller = new AbortController()
  controller.abort()
  assert.equal((await call(f, controller.signal)).error, '已停止')
  assert.equal(fake.requests.length, before)
  assert.equal(observed.high.length, 1)
})

test('F-03 original tool-call limit is bridged into the SDK policy, and implicit filesystem/shell tools are unavailable', async (t) => {
  const f = await fixture()
  const observed = observe(t)
  fake.queue = Array.from({ length: 10 }, () => toolStep('read_evidence'))
  const result = await call(f)
  assert.equal(result.ok, false)
  assert.equal(fake.requests.length, 9)
  const results = observed.high[0].manager.getBranch().filter((entry) => entry.type === 'message' && entry.message.role === 'toolResult').map((entry) => entry.message)
  assert.equal(results.filter((message) => !message.isError).length, 8)
  assert.ok(results.some((message) => message.isError && JSON.stringify(message.content).includes('工具调用轮次到上限')))
  assert.equal((await ledgerRows(f.root)).length, 9)
  assert.equal(observed.events.filter((event) => event.type === 'agent_settled').length, 1)
})

test('F-03 intent/ledger persistence failures cannot silently succeed or fall back to an uncharged request', async (t) => {
  const f = await fixture()
  const observed = observe(t)
  await fs.mkdir(path.join(f.root, 'pi'), { recursive: true })
  await fs.writeFile(path.join(f.root, 'pi', 'requests'), 'blocked')
  fake.queue = [{ text: 'MUST NOT DISPATCH' }]
  const blocked = await call(f)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.fallback, false)
  assert.equal(fake.requests.length, 0)
  await fs.rm(path.join(f.root, 'pi', 'requests'))
  await fs.writeFile(path.join(f.root, 'pi', 'costs.jsonl'), '{corrupt')
  fake.queue = [{ text: '已生成但费用落盘失败的正文。' }, { text: 'MUST NOT RETRY' }]
  const corrupt = await call(f)
  assert.equal(corrupt.ok, false)
  assert.equal(corrupt.fallback, false)
  assert.equal(fake.requests.length, 1)
  assert.equal(await fs.readFile(path.join(f.root, 'pi', 'costs.jsonl'), 'utf8'), '{corrupt')
  assert.equal((await receipts(f.root))[0].status, 'pending')
  assert.equal(observed.disposed.length, 2)
})

test('D-02/H-04 paper tool context stays raw until official SDK compaction, with no legacy compactMessages projection', async (t) => {
  const f = await fixture()
  f.llm.contextWindow = 512
  const observed = observe(t)
  const evidence = `唯一中段约束：保留纸稿版本。${'完整材料，'.repeat(1600)}END-RAW-PAPER`
  fake.queue = [toolStep('read_evidence'), { text: '原始证据保持完整。' }]
  const result = await writeWithTools(f.app, f.llm, { ...ctx, evidence }, f.signal, () => {})
  assert.equal(result.ok, true, result.error)
  const rawTool = fake.requests.at(-1).messages.find((message) => message.role === 'toolResult')
  assert.equal(rawTool.content[0].text, evidence)
  assert.equal(summaryRequests().length, 0)
  assert.equal(observed.events.some((event) => event.type === 'compaction_start'), false)
})

test('D-02 paper overflow uses validated SDK summary, then reads compressed raw evidence by stable entryId with matching hash', async (t) => {
  const f = await fixture()
  fake.model.contextWindow = 32768
  const observed = observe(t, { settings: compactionSettings })
  let contract, phase = 0
  fake.responder = (prompt) => {
    const summary = summaryReply(prompt)
    if (summary) { contract = JSON.parse(summary.text).contract; return summary }
    phase++
    if (phase === 1) return toolStep('read_evidence')
    if (phase === 2) return { error: 'maximum context length exceeded' }
    if (phase === 3) return toolStep('read_context_source', { entryId: contract.sources[0].entryId, offset: 0, limit: 40 })
    return { text: '压缩与原文核对后的最终正文。' }
  }
  const deltas = []
  const result = await call(f, f.signal, (delta) => deltas.push(delta))
  assert.equal(result.ok, true, result.error)
  assert.equal(result.text, '压缩与原文核对后的最终正文。')
  assert.equal(deltas.join(''), result.text)
  assert.equal(summaryRequests().length, 1)
  const high = observed.high[0]
  const compaction = high.manager.getEntries().find((entry) => entry.type === 'compaction')
  assert.ok(compaction.summary.includes(JSON.stringify({ contract, narrative: [] })), 'SDK split-turn envelope preserves the validated contract')
  assert.ok(observed.events.some((event) => event.type === 'compaction_end' && event.reason === 'overflow' && event.result))
  const resultMessage = high.manager.getBranch().findLast((entry) => entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolName === 'read_context_source').message
  assert.equal(resultMessage.isError, false)
  const page = resultMessage.details
  const raw = high.manager.getBranch().find((entry) => entry.id === page.entryId).message
  const original = JSON.stringify(raw)
  assert.equal(page.content, original.slice(0, 40))
  assert.equal(page.sha256, createHash('sha256').update(original).digest('hex'))
  assert.equal(page.nextOffset, 40)
  const tool = high.agent.state.tools.find((tool) => tool.name === 'read_context_source')
  let readback = page.content, offset = page.nextOffset
  while (offset !== undefined) {
    const next = await tool.execute('page', { entryId: page.entryId, offset, limit: 40 }, f.signal)
    readback += next.details.content
    offset = next.details.nextOffset
  }
  assert.equal(readback, original)
  await assert.rejects(() => tool.execute('foreign', { entryId: 'another-session' }, f.signal), /不属于当前会话/)
  await assert.rejects(() => tool.execute('oversize', { entryId: page.entryId, limit: 8001 }, f.signal), /分页参数无效/)
  assert.equal((await ledgerRows(f.root)).length, fake.requests.length)
  assert.equal(observed.events.filter((event) => event.type === 'agent_settled').length, 1)
})

test('D-02 invalid paper summary preserves raw history, settles its charged attempt, and cannot trigger fixed fallback or overflow continuation', async (t) => {
  const f = await fixture()
  fake.model.contextWindow = 32768
  const observed = observe(t, { settings: compactionSettings })
  respondWithContract((value) => { delete value.contract.sources; return value })
  fake.queue = [toolStep('read_evidence'), { error: 'maximum context length exceeded' }, { text: 'MUST NOT DISPATCH' }]
  const result = await call(f)
  assert.equal(result.ok, false)
  assert.equal(result.fallback, false)
  assert.match(result.error, /Academic summary contract/)
  assert.equal(summaryRequests().length, 1)
  assert.equal(fake.requests.length, 3)
  assert.equal(observed.high[0].manager.getEntries().some((entry) => entry.type === 'compaction'), false)
  assert.ok(observed.high[0].manager.getEntries().some((entry) => entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolName === 'read_evidence'))
  assert.equal((await ledgerRows(f.root)).length, 3)
  assert.ok((await receipts(f.root)).every((receipt) => receipt.status === 'settled'))
})

test('D-02 summary requests obey document budget and host request cap before dispatch', async (t) => {
  for (const limit of ['document', 'host']) await t.test(limit, async (t) => {
    const f = await fixture()
    fake.model.contextWindow = 32768
    const observed = observe(t, { settings: compactionSettings })
    respondWithContract()
    fake.queue = [toolStep('read_evidence'), { text: '已生成正文但摘要预算不足。', usage: { input: 31000, totalTokens: 31040 } }]
    let result
    if (limit === 'document') {
      const jobs = new DocumentJobs(path.join(f.root, 'document-jobs'))
      const controller = new AbortController()
      await jobs.begin({ jobId: 'summary-budget', type: 'paper', id: 'paper-budget' }, controller)
      result = await jobs.run('summary-budget', 'task-summary', f.llm, { maxRequests: 2 }, () => call(f, controller.signal))
      await jobs.finish('summary-budget', 'failed')
    } else result = await writeWithTools(f.app, f.llm, ctx, f.signal, () => {}, 10000, 2)
    assert.equal(result.ok, false)
    assert.equal(result.fallback, false)
    assert.match(result.error, /预算/)
    assert.equal(fake.requests.length, 2)
    assert.equal(summaryRequests().length, 0)
    assert.equal((await ledgerRows(f.root)).length, 2)
    assert.equal(observed.high[0].isIdle, true)
  })
})

test('D-02 cancelling an active paper summary aborts its actual provider and accounts before returning', { timeout: 10000 }, async (t) => {
  const f = await fixture()
  fake.model.contextWindow = 32768
  const observed = observe(t, { settings: compactionSettings })
  const controller = new AbortController()
  const normalStream = fake.stream
  t.after(() => { fake.stream = normalStream })
  fake.queue = [toolStep('read_evidence'), { text: '取消前的草稿。', usage: { input: 31000, totalTokens: 31040 } }]
  fake.stream = (model, context, options) => {
    const prompt = context.messages.at(-1).content
    if (typeof prompt !== 'string' || !prompt.startsWith(ACADEMIC_CONTRACT_MARKER)) return normalStream(model, context, options)
    fake.requests.push({ prompt, messages: structuredClone(context.messages) })
    const output = createAssistantMessageEventStream()
    const finish = () => {
      const message = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, content: [], timestamp: Date.now(), stopReason: 'aborted', errorMessage: 'summary cancelled', usage: { input: 5, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 5, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }
      output.push({ type: 'error', reason: 'aborted', error: message }); output.end(message)
    }
    if (options.signal.aborted) finish()
    else options.signal.addEventListener('abort', finish, { once: true })
    return output
  }
  const pending = call(f, controller.signal)
  await until(() => summaryRequests().length === 1, { label: 'paper summary provider started' })
  controller.abort()
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.error, '已停止')
  assert.notEqual(result.fallback, true)
  assert.equal(fake.requests.length, 3)
  assert.equal((await ledgerRows(f.root)).length, 3)
  assert.equal((await ledgerRows(f.root)).at(-1).incomplete, true)
  assert.ok((await receipts(f.root)).every((receipt) => receipt.status === 'settled'))
  assert.equal(observed.high[0].isIdle, true)
  assert.equal(observed.high[0].manager.getEntries().some((entry) => entry.type === 'compaction'), false)
})

const nativeDoc = (content = '') => ({
  id: 'paper-native', title: ctx.title, abstract: '', keywords: [], lang: 'zh', refs: [], projectId: '', glossaryUse: { mode: 'off' },
  sections: [{ id: 'intro', title: '引言', content: '前文已经完成。', status: 'done', level: 1 },
    { id: 'methods', title: '研究方法', content, status: 'draft', level: 1, facts: ['受控样本312家'], contract: { targetChars: 200, brief: { mustCover: ['原生契约唯一约束'] } } }]
})
const nativeRequest = (doc = nativeDoc()) => ({ doc, sectionId: 'methods', words: 200, instruction: '仅使用已挂证据', workflow: 'autonomous' })

test('F-03 native writeSection opt-in calls real SDK paper agent and returns settled prose with native contract validation, without mutating the document', async (t) => {
  const f = await fixture()
  const observed = observe(t)
  const doc = nativeDoc()
  const original = structuredClone(doc)
  const text = '本研究通过受控材料界定研究方法，并核对样本所对应的适用条件。'
  fake.queue = [{ error: '503 overloaded' }, { ...toolStep('read_evidence'), text: '我先查看材料。' }, { text: `以下是本节的正文：${text}` }]
  const deltas = []
  const result = await writeSection(f.llm, nativeRequest(doc), f.signal, (delta) => deltas.push(delta))
  assert.equal(result.ok, true, result.error)
  assert.equal(result.text, text)
  assert.equal(deltas.join(''), text)
  assert.equal(result.accept.target, 200)
  assert.equal(result.accept.ok, false, 'short output is reported honestly, without a second host writing loop')
  assert.ok(result.accept.issues.some((issue) => /字数/.test(issue)))
  assert.equal(fake.requests.length, 3)
  assert.equal(observed.high.length, 1)
  assert.match(JSON.stringify(fake.requests[0]), /原生契约唯一约束/)
  assert.match(JSON.stringify(fake.requests.at(-1).messages), /受控样本312家/)
  assert.deepEqual(doc, original)
  assert.equal((await ledgerRows(f.root)).length, 3)
})

test('F-03 native autonomous resume preserves the original and returns only new text', async (t) => {
  const f = await fixture()
  observe(t)
  const existing = '原稿已明确研究对象，并限定了材料范围。'
  const doc = nativeDoc(existing)
  const added = '本研究进一步核对材料来源，并将不确定项留给后续验证。'
  fake.queue = [toolStep('read_outline'), { text: `${existing}${added}` }]
  const result = await writeSection(f.llm, { ...nativeRequest(doc), mode: 'resume', words: 120 }, f.signal, () => {})
  assert.equal(result.ok, true, result.error)
  assert.equal(result.text, added)
  assert.equal(doc.sections[1].content, existing)
  assert.equal(result.accept.target, 120)
  assert.match(JSON.stringify(fake.requests[0]), /只需新增约 120 字/)
  assert.match(fake.requests[0].prompt, /原稿已明确研究对象/)
})

test('F-03 native autonomous cancellation returns no draft and preserves original document contents', { timeout: 10000 }, async (t) => {
  const f = await fixture()
  const observed = observe(t)
  const doc = nativeDoc('不可覆盖的原稿。')
  const original = structuredClone(doc)
  const controller = new AbortController()
  const deltas = []
  abortableProvider(t)
  const pending = writeSection(f.llm, nativeRequest(doc), controller.signal, (delta) => deltas.push(delta))
  await until(() => fake.requests.length === 1, { label: 'native autonomous request started' })
  controller.abort()
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.error, '已停止')
  assert.deepEqual(deltas, [])
  assert.deepEqual(doc, original)
  assert.equal(observed.high[0].isIdle, true)
  assert.equal((await ledgerRows(f.root)).length, 1)
  assert.ok((await receipts(f.root)).every((receipt) => receipt.status === 'settled'))
})

test('D-02 official paper summary output limit is reserved before dispatch instead of inheriting the short section budget', async (t) => {
  const f = await fixture()
  fake.model.contextWindow = 32768
  observe(t, { settings: compactionSettings })
  const controller = new AbortController()
  const jobs = new DocumentJobs(path.join(f.root, 'document-jobs'))
  await jobs.begin({ jobId: 'summary-limit', type: 'paper', id: 'paper-summary-limit' }, controller)
  const { readFileSync } = await import('node:fs')
  const originalStream = fake.stream
  const outputLimits = []
  t.after(() => { fake.stream = originalStream })
  fake.stream = (model, context, options) => {
    outputLimits.push(options.maxTokens)
    const [saved] = JSON.parse(readFileSync(path.join(f.root, 'document-jobs', 'snapshots.json'), 'utf8'))
    assert.ok(saved.budget.usage.estimatedTokens >= options.maxTokens, 'active output limit is durably reserved')
    return originalStream(model, context, options)
  }
  respondWithContract()
  fake.queue = [toolStep('read_evidence'), { text: '论文正文。', usage: { input: 31000, totalTokens: 31040 } }]
  const result = await jobs.run('summary-limit', 'task-summary-limit', f.llm, {}, () => call(f, controller.signal))
  assert.equal(result.ok, true, result.error)
  assert.deepEqual(outputLimits, [660, 660, fake.model.maxTokens])
  assert.equal((await ledgerRows(f.root)).length, 3)
  await jobs.finish('summary-limit', 'done')
})

test('F-03 native autonomous failure never enters fixed fallback, and fixed default creates no SDK paper session', async (t) => {
  const f = await fixture()
  const observed = observe(t)
  const deltas = []
  fake.queue = [toolStep('read_evidence'), { text: 'MUST NOT DISPATCH' }]
  const denied = await writeSection(f.llm, nativeRequest(), f.signal, (delta) => deltas.push(delta), undefined, { maxCalls: 1 })
  assert.equal(denied.ok, false)
  assert.match(denied.error, /预算/)
  assert.equal(fake.requests.length, 1)
  assert.deepEqual(deltas, [])
  const highCount = observed.high.length
  fake.queue = [{ text: '固定边界的正文使用既有分块算法。'.repeat(20) }]
  const fixed = await writeSection(f.llm, { ...nativeRequest(), workflow: undefined }, f.signal, () => {}, undefined, { maxCalls: 1 })
  assert.equal(fixed.ok, true, fixed.error)
  assert.equal(observed.high.length, highCount)
  assert.equal(fake.requests.length, 2)
})
