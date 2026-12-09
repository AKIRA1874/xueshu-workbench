import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installFakeModel, seenText } from './helpers/fakeModel.mjs'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-sdk-compaction-deadline-'))
const data = path.join(root, 'data')
const workspace = path.join(root, 'workspace')
process.env.XUESHU_DATA_ROOT = data
process.env.XUESHU_DATA_DIR = data
process.env.APPDATA = path.join(root, 'appdata')
await fs.mkdir(workspace, { recursive: true })
const fake = await installFakeModel()
const { createAssistantMessageEventStream } = await import('@earendil-works/pi-ai/utils/event-stream')
const { DEFAULT_CONFIG } = await import('../src/main/config.ts')
const { ChatSession } = await import('../src/engine/session.ts')
const { createPiSessionStore } = await import('../src/main/piSessionStore.ts')
const store = createPiSessionStore({ dataDir: data })
const sessions = []
const config = {
  ...DEFAULT_CONFIG, permission: 'full',
  workspace: { roots: [workspace], defaultRoot: workspace },
  runtime: { ...DEFAULT_CONFIG.runtime, telemetry: false, maxTurns: 30, tokenBudget: 1_000_000 }
}
after(async () => {
  for (const session of sessions) await session.dispose()
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 })
})
async function open(sid, handle) {
  const session = new ChatSession(config, {
    onDelta() {}, onToolStart() {}, onToolEnd() {}, onDone() {}, onConfirm: async () => true
  }, () => {}, [], [workspace], sid, [], '', '', {
    sessionManager: handle.manager,
    withWriter: (operation) => handle.withWriter(operation),
    close: () => handle.close(),
  })
  sessions.push(session)
  await session.ready()
  session.high.settingsManager.applyOverrides({
    compaction: { enabled: false, reserveTokens: 2048, keepRecentTokens: 256 },
    retry: { enabled: false },
  })
  return session
}
const digestHistory = (session) => JSON.parse(JSON.stringify(session.messages))

test('D01 real SDK compaction provider deadline preserves disk history and reopens without replay or a false checkpoint', { timeout: 15000 }, async () => {
  const sid = 'sdk-compaction-provider-deadline'
  fake.requests = []; fake.queue = []; fake.responder = null
  const handle = await store.create(sid, workspace)
  const session = await open(sid, handle)
  for (let index = 0; index < 5; index++) {
    fake.queue = [{ text: `CONFIRMED-ANSWER-${index}: ${'preserve the original evidence. '.repeat(45)}` }]
    await session.prompt(`UNIQUE-CONSTRAINT-${index}: ${'Retain all source identities and do not replay committed writes. '.repeat(30)}`)
    assert.match(JSON.stringify(session.messages.at(-1)), new RegExp(`CONFIRMED-ANSWER-${index}`), 'history fixture must finish each provider response within the model window')
  }
  await session.waitForIdle()
  const original = digestHistory(session)
  const leaf = handle.manager.getLeafId()
  const originalCompactions = handle.manager.getEntries().filter((entry) => entry.type === 'compaction').length
  const providerStream = fake.stream
  let deadlineRequests = 0
  fake.stream = (model, context, options) => {
    if (!seenText({ messages: context.messages }).includes('You are a context summarization assistant.')) {
      return providerStream(model, context, options)
    }
    deadlineRequests++
    fake.requests.push({ model: { id: model.id, provider: model.provider }, messages: structuredClone(context.messages), prompt: 'SDK-COMPACTION-DEADLINE' })
    const output = createAssistantMessageEventStream()
    const timer = setTimeout(() => {
      const error = {
        role: 'assistant', api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), content: [], stopReason: 'error', errorMessage: 'Provider request deadline exceeded (fixture)',
        usage: { input: 23, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 23,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      }
      output.push({ type: 'error', reason: 'error', error })
      output.end(error)
    }, 25)
    options?.signal?.addEventListener('abort', () => clearTimeout(timer), { once: true })
    return output
  }
  try {
    await assert.rejects(session.compact(), /deadline|timed out|compaction.*failed/i)
  } finally { fake.stream = providerStream }
  assert.equal(deadlineRequests, 1, 'disabled SDK retry must not resend a timed-out summary')
  assert.deepEqual(digestHistory(session), original, 'failed summary must preserve canonical message content')
  assert.equal(handle.manager.getLeafId(), leaf, 'failed summary must not move the active disk leaf')
  assert.equal(handle.manager.getEntries().filter((entry) => entry.type === 'compaction').length, originalCompactions)
  assert.equal(session.compactionSnapshot?.status, 'failed')
  assert.match(session.compactionSnapshot?.error ?? '', /deadline|timed out|compaction.*failed/i)
  await session.dispose()

  const reopened = await open(sid, await store.open(sid))
  assert.deepEqual(digestHistory(reopened), original, 'real disk reopen must recover the full pre-deadline history')
  fake.queue = [{ text: 'CONTINUED-AFTER-SDK-DEADLINE' }]
  await reopened.prompt('Continue safely after the failed summary; no tool operation is needed.')
  assert.match(seenText(fake.requests.at(-1)), /UNIQUE-CONSTRAINT-0/)
  assert.match(seenText(fake.requests.at(-1)), /CONFIRMED-ANSWER-4/)
  assert.match(JSON.stringify(reopened.messages), /CONTINUED-AFTER-SDK-DEADLINE/)
  assert.equal(reopened.messages.some((message) => message.role === 'toolResult'), false)
  const receipts = await Promise.all((await fs.readdir(path.join(data, 'pi', 'requests'))).filter((file) => file.endsWith('.json'))
    .map(async (file) => JSON.parse(await fs.readFile(path.join(data, 'pi', 'requests', file), 'utf8'))))
  const summaries = receipts.filter((receipt) => receipt.sessionId === sid && receipt.purpose === 'compaction')
  assert.equal(summaries.length, 1)
  assert.equal(summaries[0].status, 'settled', 'failed provider attempt must still settle its request intent')
  const ledger = (await fs.readFile(path.join(data, 'pi', 'costs.jsonl'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line))
  assert.equal(ledger.filter((row) => row.requestId === summaries[0].requestId).length, 1, 'deadline attempt is billed exactly once')
})
