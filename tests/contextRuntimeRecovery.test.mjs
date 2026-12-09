import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installFakeModel, seenText, until } from './helpers/fakeModel.mjs'
import { recoveryHistory, isRecoverySummary, enableSdkRecovery, persistedRecovery, integrationForHandle } from './helpers/contextRecovery.mjs'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-context-runtime-'))
process.env.XUESHU_DATA_ROOT = path.join(root, 'data')
process.env.XUESHU_DATA_DIR = path.join(root, 'data')
process.env.APPDATA = path.join(root, 'appdata')
const workspace = path.join(root, 'workspace'); await fs.mkdir(workspace)
const fake = await installFakeModel()
const { DEFAULT_CONFIG } = await import('../src/main/config.ts')
const { ChatSession } = await import('../src/engine/session.ts')
const { getTask, listTaskEvents } = await import('../src/main/taskRuns.ts')
const sessions = []
after(async () => {
  for (const session of sessions) {
    await session.waitForIdle()
    const run = session.currentRun
    if (!run) continue
    await until(async () => {
      const saved = await getTask(run.id)
      const events = await listTaskEvents(run.id, 1000)
      return saved?.status === run.status && saved?.eventCount === run.eventCount && events.some((event) => event.seq === run.eventCount)
    }, { label: 'final task checkpoint and event persisted' })
    session.high.dispose()
  }
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
})
function summaryReply(context) {
  const marker = 'HOST_ACADEMIC_SUMMARY_CONTRACT_V1\n'
  const text = context.messages.at(-1).content
  assert.ok(text.startsWith(marker), 'successful summary fixture must receive the production academic contract')
  return JSON.stringify({ contract: JSON.parse(text.slice(marker.length).split('\nEND_HOST_ACADEMIC_SUMMARY_CONTRACT')[0]), narrative: [] })
}

const cfg = { ...DEFAULT_CONFIG, permission: 'full', workspace: { defaultRoot: workspace, roots: [workspace] },
  runtime: { ...DEFAULT_CONFIG.runtime, telemetry: false, tokenBudget: 200000, maxTurns: 30 } }
function open(id, integration) {
  const done = [], tools = []
  const session = new ChatSession(cfg, { onDelta() {}, onToolStart: (info) => tools.push(info), onToolEnd() {}, onDone: (info) => done.push(info),
    onConfirm: async () => true }, () => {}, [], [workspace], id, [], '', '', integration)
  sessions.push(session)
  return { session, done, tools }
}
async function historical(id, constraint) {
  fake.requests = []; fake.queue = []; fake.responder = null
  const history = recoveryHistory(fake.model, constraint)
  const persistence = await persistedRecovery(process.env.XUESHU_DATA_ROOT, workspace, id, history)
  const h = open(id, persistence.integration)
  const events = await enableSdkRecovery(h.session)
  assert.equal(h.session.backend, 'pi-session-manager')
  return { ...h, ...persistence, history, events }
}

test('B02 SDK context-overflow recovery retries the model request without replaying a successful file write', async () => {
  const h = await historical('overflow-once')
  const file = path.join(workspace, 'only-once.txt')
  let conversations = 0, summaries = 0, writes = 0
  const write = h.session.allTools.find((tool) => tool.name === 'write_file')
  const execute = write.execute.bind(write)
  write.execute = (...args) => { writes++; return execute(...args) }
  fake.responder = (_prompt, context) => {
    if (isRecoverySummary(context)) { summaries++; return { text: summaryReply(context) } }
    conversations++
    if (conversations === 1) return { toolCalls: [{ name: 'write_file', args: { path: file, content: 'already committed once' } }] }
    if (conversations === 2) return { error: 'maximum context length exceeded' }
    return { text: 'verified saved content, no repeat' }
  }
  await h.session.prompt('Write the isolated fixture once, then report.')
  assert.equal(conversations, 3)
  assert.ok(summaries >= 1 && summaries <= 2)
  assert.equal(fake.requests.length, conversations + summaries)
  assert.equal(h.events.filter((event) => event.type === 'compaction_start' && event.reason === 'overflow').length, 1)
  assert.equal(h.events.filter((event) => event.type === 'compaction_end' && event.reason === 'overflow' && event.willRetry && event.result).length, 1)
  assert.equal(h.events.filter((event) => event.type === 'agent_settled').length, 1)
  assert.equal(writes, 1)
  assert.equal(h.tools.filter((tool) => tool.name === 'write_file').length, 1)
  assert.equal(await fs.readFile(file, 'utf8'), 'already committed once')
  assert.match(seenText(fake.requests.at(-1)), /already committed once/)
  assert.equal(h.done.length, 1)
  assert.equal(h.done[0].finishReason, 'stop')
  assert.equal(h.session.captureRuntimeState().budget.requests, fake.requests.length)
  assert.equal(h.session.captureRuntimeState().context, undefined, 'persistent SDK context must not acquire a parallel legacy projection')
})

test('B02 SDK terminates repeated overflow; other provider failures are not retried', async () => {
  for (const [error, expected] of [['maximum context length exceeded', 2], ['authentication failed fixture', 1]]) {
    const h = await historical(`overflow-${expected}`)
    let conversations = 0, summaries = 0
    fake.responder = (_prompt, context) => {
      if (isRecoverySummary(context)) { summaries++; return { text: summaryReply(context) } }
      conversations++
      return { error }
    }
    await h.session.prompt('bounded error')
    assert.equal(conversations, expected)
    assert.equal(h.done.length, 1)
    assert.equal(h.done[0].finishReason, 'error')
    assert.equal(h.events.filter((event) => event.type === 'agent_settled').length, 1)
    assert.equal(h.events.filter((event) => event.type === 'compaction_start' && event.reason === 'overflow').length, error.startsWith('maximum') ? 1 : 0)
    assert.equal(fake.requests.length, conversations + summaries)
    if (error.startsWith('maximum')) {
      assert.ok(summaries >= 1 && summaries <= 2)
      assert.ok(h.events.some((event) => event.type === 'compaction_end' && !event.willRetry && /after one/i.test(event.errorMessage ?? '')))
    } else assert.equal(summaries, 0)
  }
})

test('B01 SDK summary and immutable source survive real store reopen and reach the next provider request', async () => {
  const h = await historical('summary-disk', 'UNIQUE-EARLY: preserve original evidence and never repeat completed writes')
  const summaryInputs = []
  fake.responder = (_prompt, context) => {
    if (isRecoverySummary(context)) {
      summaryInputs.push(seenText({ messages: context.messages }))
      return { text: summaryReply(context) }
    }
    return { text: 'continued from summary' }
  }
  await h.session.compact('Preserve UNIQUE-EARLY and completed operations')
  assert.ok(summaryInputs.length >= 1 && summaryInputs.length <= 2)
  assert.ok(summaryInputs.some((input) => input.includes('UNIQUE-EARLY')), 'the real SDK summary request must contain the original constraint')
  const entries = h.handle.manager.getEntries()
  const compaction = entries.find((entry) => entry.type === 'compaction')
  assert.ok(compaction)
  assert.match(compaction.summary, /UNIQUE-EARLY/)
  assert.deepEqual(entries.filter((entry) => entry.type === 'message').map((entry) => entry.message), h.history, 'compaction retains every raw source message unchanged')
  h.handle.close()
  const reopened = await h.store.open('summary-disk')
  assert.deepEqual(reopened.manager.getEntries(), entries, 'SDK IDs, summary boundaries and raw sources all survive disk reopen')
  const resumed = open('summary-disk', integrationForHandle(reopened))
  await enableSdkRecovery(resumed.session)
  fake.requests = []
  await resumed.session.prompt('Continue after reopen without repeating writes')
  assert.equal(fake.requests.length, 1, 'the persisted SDK summary is reused without regenerating it')
  assert.match(seenText(fake.requests[0]), /UNIQUE-EARLY/)
  assert.match(seenText(fake.requests[0]), /never repeat completed writes/)
  assert.equal(resumed.done[0].finishReason, 'stop')
  assert.equal(resumed.session.captureRuntimeState().context, undefined)
})
