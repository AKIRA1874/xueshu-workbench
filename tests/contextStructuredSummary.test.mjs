import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installFakeModel, FAKE_MODEL, seenText, until } from './helpers/fakeModel.mjs'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-context-structured-'))
process.env.XUESHU_DATA_ROOT = path.join(root, 'data')
process.env.XUESHU_DATA_DIR = path.join(root, 'data')
const workspace = path.join(root, 'workspace')
await fs.mkdir(workspace)
const fake = await installFakeModel()
const { deriveContext, summarizeEvidence } = await import('../src/pi/context.ts')
const { DEFAULT_CONFIG } = await import('../src/main/config.ts')
const { ChatSession } = await import('../src/engine/session.ts')
const { getTask, listTaskEvents } = await import('../src/main/taskRuns.ts')
const { createContextSourceTool } = await import('../src/pi/contextSource.ts')
const sessions = []
after(async () => {
  for (const session of sessions) {
    const run = session.currentRun
    if (!run) continue
    await until(async () => {
      const saved = await getTask(run.id)
      const events = await listTaskEvents(run.id, 1000)
      return saved?.status === run.status && saved.eventCount === run.eventCount && events.some((event) => event.seq === run.eventCount)
    }, { label: 'structured context task persisted' })
  }
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
})
const user = (content) => ({ role: 'user', content, timestamp: 1 })
const assistant = (text) => ({ role: 'assistant', content: [{ type: 'text', text }], timestamp: 2 })
const middle = '硬性约束：必须保留术语 MIDDLE-ONLY-OMEGA-817；禁止添加附录。'
const longRequest = () => `目标：核验已提交报告。\n${'背景资料。'.repeat(4000)}\n${middle}\n${'补充资料。'.repeat(4000)}\n原始资料结束。`
const historyOf = () => [user(longRequest()),
  { role: 'assistant', content: [{ type: 'toolCall', id: 'saved', name: 'write_file', arguments: { path: 'report.md', content: 'committed once' } }], timestamp: 2 },
  { role: 'toolResult', toolCallId: 'saved', toolName: 'write_file', content: [{ type: 'text', text: 'SUCCESS-COMMITTED' }], structuredContent: { refs: [{ type: 'paper', id: 'report', rev: 7 }] }, isError: false, timestamp: 3 },
  { role: 'assistant', content: [{ type: 'toolCall', id: 'failed', name: 'read_file', arguments: { path: 'missing.md' } }], timestamp: 4 },
  { role: 'toolResult', toolCallId: 'failed', toolName: 'read_file', content: [{ type: 'text', text: 'ENOENT missing.md' }], isError: true, timestamp: 5 },
  assistant('下一步：只回读已提交报告并核对内容，不要再次写入。'),
  ...Array.from({ length: 8 }, () => assistant('irrelevant old analysis '.repeat(1000))), user('继续核验。')]

test('B01 scans the full 40k source for structured goals and middle-only constraints, operations, versions, failures and next step', () => {
  const history = historyOf()
  const original = structuredClone(history)
  const derived = deriveContext(history, 4000, { outputTokens: 512 })
  assert.equal(derived.error, undefined)
  assert.match(JSON.stringify(derived.messages), /MIDDLE-ONLY-OMEGA-817/)
  const summary = derived.state.summary
  assert.ok(summary.goals.some((entry) => /核验已提交报告/.test(entry.text)))
  assert.ok(summary.constraints.some((entry) => /MIDDLE-ONLY-OMEGA-817/.test(entry.text)))
  assert.ok(summary.constraints.some((entry) => /禁止添加附录/.test(entry.text)))
  for (const entry of [...summary.goals, ...summary.constraints]) {
    assert.equal(history[entry.source].content.slice(entry.offset, entry.offset + entry.chars), entry.text)
    assert.equal(entry.complete, true)
  }
  assert.deepEqual(summary.operations.map((operation) => operation.status), ['done', 'failed'])
  assert.deepEqual(summary.operations[0].artifactAndVersion.refs, [{ type: 'paper', id: 'report', rev: 7 }])
  assert.match(summary.operations[1].evidence, /ENOENT/)
  assert.equal(summary.next.source, 5)
  assert.match(summary.next.text, /只回读已提交报告/)
  assert.equal(summary.source.from, 0)
  assert.match(summary.source.hash, /^[a-f0-9]{64}$/)
  assert.ok(derived.state.afterTokens + derived.state.reservedTokens <= 4000)
  assert.equal(derived.state.summaryCost, 0)
  assert.deepEqual(history, original)
})

test('B01 truncated evidence supplies executable raw-source pagination instead of claiming complete constraints', async () => {
  const history = [user('目标：核验报告。\n约束：' + '必须保留原文中的全部限定条件，'.repeat(3000)), user('continue')]
  const summary = summarizeEvidence(history, 1)
  assert.ok(summary.constraints.some((entry) => entry.complete === false))
  const read = summary.readback.find((entry) => entry.source === 0)
  assert.equal(read.tool, 'read_context_source')
  assert.equal(read.arguments.source, 0)
  assert.equal(read.arguments.offset, 0)
  assert.ok(read.arguments.limit > 0 && read.arguments.limit <= 8000)
  assert.equal(read.requiredBeforeSideEffects, true)
  const tool = createContextSourceTool(() => history)
  let args = read.arguments
  let original = ''
  for (;;) {
    const page = (await tool.execute('summary-evidence-read', args)).structuredContent
    assert.equal(page.sha256, read.sha256, 'readback resolves the exact raw message named by summary provenance')
    original += page.content
    if (page.nextOffset === undefined) break
    args = { ...args, offset: page.nextOffset }
  }
  assert.equal(original, JSON.stringify(history[0]))
  assert.match(summary.text, /read_context_source/)
})

test('B01 summary deadline and explicit failure preserve old state and raw history, and a later attempt recovers', () => {
  const history = historyOf()
  const original = structuredClone(history)
  const previous = deriveContext(history, 5000, { outputTokens: 512 }).state
  assert.ok(previous.summary)
  const timedOut = deriveContext(history, 4000, { previous, outputTokens: 512, summaryTimeoutMs: 0 })
  assert.match(timedOut.error, /timeout|超时/i)
  assert.equal(timedOut.messages, history)
  assert.equal(timedOut.state, previous)
  assert.equal(timedOut.overflow.reason, 'summary_failed')
  const failed = deriveContext(history, 4000, { previous, outputTokens: 512, summarize: () => { throw new Error('summary unavailable') } })
  assert.match(failed.error, /summary unavailable/)
  assert.equal(failed.messages, history)
  assert.equal(failed.state, previous)
  const recovered = deriveContext(history, 4000, { previous, outputTokens: 512 })
  assert.equal(recovered.error, undefined)
  assert.match(JSON.stringify(recovered.messages), /MIDDLE-ONLY-OMEGA-817/)
  assert.deepEqual(history, original)
})

test('B01 SDK summary preserves the middle constraint and stable source readback after disk reopen without repeating committed writes', async () => {
  const { createPiSessionStore } = await import('../src/main/piSessionStore.ts')
  const { integrationForHandle } = await import('./helpers/contextRecovery.mjs')
  const disk = createPiSessionStore({ dataDir: process.env.XUESHU_DATA_ROOT })
  const cfg = { ...DEFAULT_CONFIG, permission: 'full', workspace: { defaultRoot: workspace, roots: [workspace] }, runtime: { ...DEFAULT_CONFIG.runtime, telemetry: false, maxTurns: 30, tokenBudget: 1000000 } }
  async function open(handle) {
    const tools = []
    const session = new ChatSession(cfg, { onDelta() {}, onToolStart: (info) => tools.push(info), onToolEnd() {}, onDone() {}, onConfirm: async () => true }, () => {}, [], [workspace], 'middle-source', [], '', '', integrationForHandle(handle))
    sessions.push(session)
    await session.ready()
    session.high.settingsManager.applyOverrides({ compaction: { enabled: false, reserveTokens: 2048, keepRecentTokens: 256 }, retry: { enabled: false } })
    return { session, tools }
  }
  const file = path.join(workspace, 'report.md')
  fake.model = { ...FAKE_MODEL, contextWindow: 128000 }
  fake.requests = []; fake.responder = null
  fake.queue = [{ toolCalls: [{ name: 'write_file', args: { path: file, content: 'committed once' } }] }, { text: '下一步：只回读报告并核对内容，不要再次写入。\n' + 'irrelevant old analysis '.repeat(1200) }]
  let resumed
  const first = await open(await disk.create('middle-source', workspace))
  try {
    await first.session.prompt(longRequest())
    assert.equal(await fs.readFile(file, 'utf8'), 'committed once')
    const entries = first.session.high.manager.getEntries()
    const source = entries.find((entry) => entry.type === 'message' && entry.message.role === 'user')
    assert.ok(source)
    let summaries = 0
    fake.responder = (_prompt, context) => {
      const visible = seenText({ messages: context.messages })
      assert.match(visible, /MIDDLE-ONLY-OMEGA-817/, 'the actual summary request must include the original middle constraint')
      summaries++
      const contract = JSON.parse(visible.slice(visible.lastIndexOf('HOST_ACADEMIC_SUMMARY_CONTRACT_V1\n') + 'HOST_ACADEMIC_SUMMARY_CONTRACT_V1\n'.length).split('\nEND_HOST_ACADEMIC_SUMMARY_CONTRACT')[0])
      return { text: JSON.stringify({ contract, narrative: [{ entryId: source.id, quote: middle }] }) }
    }
    const beforeSummary = fake.requests.length
    await first.session.compact('保留中段约束、已提交操作和稳定来源节点。')
    assert.ok(summaries >= 1 && summaries <= 2)
    assert.equal(fake.requests.length - beforeSummary, summaries)
    assert.ok(first.session.high.manager.getEntries().some((entry) => entry.type === 'compaction'))
    await first.session.dispose()
    resumed = await open(await disk.open('middle-source'))
    let conversation = 0
    fake.requests = []
    fake.responder = (_prompt, context) => {
      conversation++
      const visible = seenText({ messages: context.messages })
      assert.match(visible, /MIDDLE-ONLY-OMEGA-817/)
      assert.match(visible, /committed once/)
      if (conversation === 1) return { toolCalls: [{ name: 'read_file', args: { path: file } }] }
      return { text: 'verified without repeating the committed write' }
    }
    await resumed.session.prompt('继续核验先前已完成的工作。')
    assert.equal(conversation, 2)
    assert.equal(fake.requests.length, 2)
    assert.equal(first.tools.filter((tool) => tool.name === 'write_file').length + resumed.tools.filter((tool) => tool.name === 'write_file').length, 1)
    assert.equal(resumed.tools.filter((tool) => tool.name === 'read_file').length, 1)
    assert.equal(await fs.readFile(file, 'utf8'), 'committed once')
    let text = '', offset = 0
    for (;;) {
      const result = await resumed.session.executeApprovedTool('read_context_source', { entryId: source.id, offset, limit: 8000 })
      assert.notEqual(result.isError, true)
      const page = result.structuredContent
      assert.equal(page.entryId, source.id)
      text += page.content
      if (page.nextOffset === undefined) break
      offset = page.nextOffset
    }
    assert.equal(text, JSON.stringify(source.message))
    assert.match(text, /MIDDLE-ONLY-OMEGA-817/)
    assert.equal((await resumed.session.executeApprovedTool('read_context_source', { entryId: 'other-session-node' })).isError, true)
    assert.equal((await resumed.session.executeApprovedTool('read_context_source', { entryId: source.id, limit: 8001 })).isError, true)
  } finally {
    fake.responder = null
    fake.model = { ...FAKE_MODEL }
    await first.session.dispose()
    await resumed?.session.dispose()
  }
})
