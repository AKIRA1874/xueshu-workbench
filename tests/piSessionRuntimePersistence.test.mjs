import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installFakeModel, seenText, until } from './helpers/fakeModel.mjs'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-pi-runtime-persistence-'))
const data = path.join(root, 'data')
const workspace = path.join(root, 'workspace')
process.env.XUESHU_DATA_ROOT = data
process.env.XUESHU_DATA_DIR = data
process.env.APPDATA = path.join(root, 'appdata')
await fs.mkdir(workspace, { recursive: true })
const fake = await installFakeModel()
fake.model.reasoning = true
const { DEFAULT_CONFIG } = await import('../src/main/config.ts')
const { ChatSession } = await import('../src/engine/session.ts')
const { createPiSessionStore } = await import('../src/main/piSessionStore.ts')
const store = createPiSessionStore({ dataDir: data })
const sessions = []
const config = { ...DEFAULT_CONFIG, permission: 'full', workspace: { roots: [workspace], defaultRoot: workspace },
  runtime: { ...DEFAULT_CONFIG.runtime, telemetry: false, maxTurns: 30, tokenBudget: 1000000 } }
after(async () => {
  for (const session of sessions) await session.dispose()
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 })
})
async function attach(handle, extra = {}, cfg = config, callbacks = {}) {
  let writer = Promise.resolve()
  const session = new ChatSession(cfg, { onDelta() {}, onToolStart() {}, onToolEnd() {}, onDone() {}, onConfirm: async () => true, ...callbacks },
    () => {}, [], [workspace], handle.manifest.sid, [], '', '', {
      sessionManager: handle.manager,
      withWriter: (operation) => {
        const pending = writer.then(() => handle.withWriter(() => operation()))
        writer = pending.catch(() => {})
        return pending
      },
      flush: () => writer,
      close: () => handle.close(),
      fork: (input) => handle.fork(input),
      ...extra,
    })
  sessions.push(session)
  await session.ready()
  session.high.settingsManager.applyOverrides({ compaction: { enabled: false }, retry: { enabled: false } })
  return session
}
function reset() { fake.queue = []; fake.requests = []; fake.responder = null }

for (const scenario of ['pause', 'cancel', 'external-aborted', 'external-AbortError', 'pause-provider-error']) {
  test(`host stop provenance ${scenario}: one terminal, settled projection and real disk reopen agree`, async () => {
    reset()
    const { createAssistantMessageEventStream } = await import('@earendil-works/pi-ai/utils/event-stream')
    const { uiFromTranscript } = await import('../src/shared/transcriptUi.ts')
    const hostStore = await import('../src/main/store.ts')
    const { getTask, listTaskEvents } = await import('../src/main/taskRuns.ts')
    const sid = `runtime-stop-${scenario}`, receipt = `READ-RECEIPT-${scenario}`
    const target = path.join(workspace, `${scenario}.txt`)
    await fs.writeFile(target, receipt)
    const handle = await store.create(sid, workspace)
    const events = { done: [], ui: [], tools: [] }, defaultStream = fake.stream
    const activeStop = ['pause', 'cancel', 'pause-provider-error'].includes(scenario)
    const expectedError = scenario === 'pause' || scenario === 'cancel' ? undefined : 'Request was aborted'
    const status = scenario === 'cancel' ? 'cancelled' : expectedError ? 'failed' : 'paused'
    const stopReason = ['external-AbortError', 'pause-provider-error'].includes(scenario) ? 'error' : 'aborted'
    const session = await attach(handle, {}, config, {
      onDelta(text) {
        if (text !== 'PARTIAL_ANSWER' || !activeStop) return
        if (scenario === 'cancel') assert.equal(session.cancelRun(), true)
        else session.abort()
      },
      onDone(info) { events.done.push(structuredClone(info)) },
      onToolEnd(info) { events.tools.push(structuredClone(info)) },
      onUiMessages(messages) { events.ui.push(uiFromTranscript(messages)) },
    })
    fake.queue = [{ toolCalls: [{ id: 'read-terminal', name: 'read_file', args: { path: target } }] }]
    fake.stream = (model, context, options) => {
      if (fake.requests.length === 0) return defaultStream(model, context, options)
      fake.requests.push({ model: { provider: model.provider, id: model.id }, messages: structuredClone(context.messages) })
      if (scenario === 'external-AbortError') throw Object.assign(new Error('Request was aborted'), { name: 'AbortError' })
      const output = createAssistantMessageEventStream()
      const message = { role: 'assistant', api: model.api, provider: model.provider, model: model.id,
        content: [{ type: 'text', text: 'PARTIAL_ANSWER' }], timestamp: Date.now(), stopReason, errorMessage: 'Request was aborted',
        usage: { input: 12, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }
      let ended = false
      const finish = () => {
        if (ended) return
        ended = true
        output.push({ type: 'error', reason: stopReason, error: message })
        output.end(message)
      }
      output.push({ type: 'start', partial: { ...message, content: [], stopReason: 'stop', errorMessage: undefined } })
      output.push({ type: 'text_delta', delta: 'PARTIAL_ANSWER', partial: message })
      if (activeStop) options.signal.addEventListener('abort', finish, { once: true })
      else queueMicrotask(finish)
      return output
    }
    try {
      await session.prompt('Read the fixture, then explain it.')
      await session.waitForIdle()
      const run = structuredClone(session.currentRun)
      // Feed the original stale failure card through real Store persistence as the GUI did.
      const stale = uiFromTranscript(session.uiMessages)
      stale.at(-1).error = 'Request was aborted'
      stale.at(-1).usage = { input: 12, output: 3 }
      await hostStore.writeSession({ id: sid, title: scenario, project: '', createdAt: 1, updatedAt: 2,
        backend: 'pi-session-manager', messages: [], ui: stale })
      const transcript = await fs.readFile(handle.sessionFile, 'utf8')
      const storedRun = await getTask(run.id), runEvents = await listTaskEvents(run.id)
      const rawMessages = structuredClone(session.messages)
      if (scenario === 'cancel') await assert.rejects(session.continueRun(), /任务已结束/)
      await session.dispose()
      const reopenedHandle = await createPiSessionStore({ dataDir: data }).open(sid)
      const reopened = await attach(reopenedHandle)
      const read = await hostStore.readSession(sid)
      const reopenedUi = uiFromTranscript(reopened.uiMessages)
      const evidence = { scenario, model: 'deterministic transport substitute; real SDK, filesystem and Store',
        run, storedRun, runEvents, events, rawMessages, read, reopenedUi, transcript }
      if (process.env.HEIMAO_PAUSE_EVIDENCE_DIR) {
        await fs.mkdir(process.env.HEIMAO_PAUSE_EVIDENCE_DIR, { recursive: true })
        await fs.writeFile(path.join(process.env.HEIMAO_PAUSE_EVIDENCE_DIR, `${scenario}.json`), JSON.stringify(evidence, null, 2))
      }
      assert.equal(events.done.length, 1, 'exactly one host terminal per turn')
      assert.equal(events.done[0].finishReason, expectedError ? 'error' : 'abort')
      assert.equal(events.done[0].error, expectedError)
      assert.equal(run.status, status)
      assert.equal(storedRun.status, status)
      assert.equal(run.error, expectedError)
      assert.equal(events.ui.length, 1, 'exactly one settled UI projection after the writer commits')
      const expectedUsage = {
        input: scenario === 'external-AbortError' ? 0 : 12,
        output: scenario === 'external-AbortError' ? 0 : 3,
        cacheRead: 0, cacheWrite: 0,
        totalTokens: scenario === 'external-AbortError' ? 0 : 15,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
      }
      assert.deepEqual(rawMessages.at(-1).usage, expectedUsage, 'SDK terminal usage reflects the response, or zero when transport throws before responding')
      for (const [label, rows] of [['settled', events.ui[0]], ['disk', read.ui], ['reopened', reopenedUi]]) {
        assert.equal(rows.at(-1).error, expectedError, `${label}: user intent must survive projection without hiding external failures`)
        assert.equal(rows.at(-1).interrupted, true)
        assert.equal(rows.at(-1).content, scenario === 'external-AbortError' ? '' : 'PARTIAL_ANSWER')
        assert.deepEqual(rows.at(-1).usage, expectedUsage, `${label}: retain the complete SDK usage instead of the stale failure card totals`)
        const tool = rows.flatMap((row) => row.tools).find((item) => item.id === 'read-terminal')
        assert.equal(tool.status, 'done')
        assert.match(tool.preview, new RegExp(receipt))
      }
      assert.equal(events.tools.length, 1)
      assert.equal(rawMessages.at(-1).errorMessage, 'Request was aborted', 'original SDK diagnostics remain intact')
      assert.equal(read.messages.at(-1).errorMessage, 'Request was aborted')
      assert.equal(read.messages.at(-1).stopReason, stopReason)
      assert.equal(read.ui.at(-1).entryId, events.ui[0].at(-1).entryId)
      assert.deepEqual(read.messages.at(-1).usage, expectedUsage, 'disk transcript retains the same canonical usage as the settled SDK message')
      assert.equal(await fs.readFile(reopenedHandle.sessionFile, 'utf8'), transcript, 'reopen must not rewrite SDK history')
      assert.equal(fake.requests.length, 2)
      fake.stream = defaultStream
      if (scenario === 'pause') {
        fake.queue = [{ text: 'RESUMED_WITHOUT_READING_AGAIN' }]
        await reopened.continueRun()
        await reopened.waitForIdle()
        assert.equal(reopened.currentRun.id, run.id)
        assert.equal(reopened.currentRun.status, 'done')
        assert.equal(reopened.messages.filter((message) => message.role === 'toolResult' && message.toolCallId === 'read-terminal').length, 1)
        assert.match(seenText(fake.requests.at(-1)), new RegExp(receipt))
        assert.equal(uiFromTranscript(reopened.uiMessages).find((row) => row.entryId === read.ui.at(-1).entryId).error, undefined)
      }
      await reopened.dispose()
    } finally { fake.stream = defaultStream }
  })
}

test('production disk runtime rewinds the canonical branch, preserves abandoned history and reopens the active prefix', async () => {
  reset()
  const handle = await store.create('runtime-history', workspace)
  const session = await attach(handle)
  fake.queue = [{ text: 'FIRST-ANSWER' }, { text: 'SECOND-ANSWER' }, { text: 'THIRD-ANSWER' }]
  await session.prompt('FIRST-QUESTION')
  await session.prompt('SECOND-QUESTION')
  await session.prompt('THIRD-QUESTION')
  const entries = handle.manager.getEntries().length
  await session.rewindHistory(1)
  fake.queue = [{ text: 'RETRIED-MIDDLE' }]
  await session.prompt('SECOND-RETRIED')
  const seen = seenText(fake.requests.at(-1))
  assert.match(seen, /FIRST-QUESTION/)
  assert.match(seen, /FIRST-ANSWER/)
  assert.doesNotMatch(seen, /SECOND-ANSWER|THIRD-QUESTION|THIRD-ANSWER/)
  assert.ok(handle.manager.getEntries().length > entries, 'rewind records a new branch without deleting abandoned entries')
  assert.match(JSON.stringify(session.tree()), /THIRD-ANSWER/)
  await session.dispose()
  const reopened = await attach(await store.open('runtime-history'))
  assert.equal(reopened.backend, 'pi-session-manager')
  assert.match(JSON.stringify(reopened.messages), /RETRIED-MIDDLE/)
  assert.doesNotMatch(JSON.stringify(reopened.messages), /THIRD-ANSWER/)
  assert.match(JSON.stringify(reopened.tree()), /THIRD-ANSWER/)
})

test('named system sections and notices survive disk reopen and reset creates a durable empty branch', async () => {
  reset()
  const session = await attach(await store.create('runtime-sections', workspace))
  await session.setSection('academic.contract', 'MIDDLE-ONLY-CONSTRAINT-523')
  await session.addNotice('CONFIRMED-RECEIPT-523', 'warn')
  await session.dispose()
  const reopened = await attach(await store.open('runtime-sections'))
  fake.queue = [{ text: 'section retained' }]
  await reopened.prompt('check restored contract')
  assert.match(seenText(fake.requests.at(-1)), /MIDDLE-ONLY-CONSTRAINT-523/)
  assert.match(seenText(fake.requests.at(-1)), /CONFIRMED-RECEIPT-523/)
  await reopened.setSection('academic.contract', null)
  fake.queue = [{ text: 'section removed' }]
  await reopened.prompt('check removed contract')
  assert.doesNotMatch(fake.requests.at(-1).messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n'), /MIDDLE-ONLY-CONSTRAINT-523/)
  await reopened.reset()
  await reopened.dispose()
  const cleared = await attach(await store.open('runtime-sections'))
  assert.equal(cleared.messages.filter((message) => message.role === 'user' || message.role === 'assistant').length, 0)
  assert.match(JSON.stringify(cleared.tree()), /MIDDLE-ONLY-CONSTRAINT-523/, 'reset retains the old archived branch')
})

test('disk model and thinking choices win over creation defaults until an explicit settings override', async () => {
  reset()
  const session = await attach(await store.create('runtime-settings', workspace))
  fake.models = [{ ...fake.model, id: 'saved-model-b' }]
  await session.setModel(fake.models[0])
  await session.setThinking('high')
  await session.dispose()
  const reopened = await attach(await store.open('runtime-settings'))
  assert.match(reopened.inspect().model, /saved-model-b$/)
  assert.equal(reopened.inspect().thinkingLevel, 'high')
  fake.queue = [{ text: 'saved model response' }]
  await reopened.prompt('use saved model')
  assert.equal(fake.requests.at(-1).model.id, 'saved-model-b')
  assert.equal(reopened.high.sdk.model.id, 'saved-model-b')
  await reopened.dispose()
  const overridden = await attach(await store.open('runtime-settings'), { restoreSettings: false })
  assert.equal(overridden.high.sdk.model.id, fake.model.id)
  assert.equal(overridden.historyManager.buildSessionContext().model.modelId, fake.model.id)
})

test('verified interrupted filesystem writes are committed to SDK history before a resumed request', async () => {
  reset()
  const handle = await store.create('runtime-interrupted', workspace)
  const target = path.join(workspace, 'committed.txt')
  await fs.writeFile(target, 'COMMITTED-ONCE-523')
  await handle.withWriter((manager) => {
    manager.appendMessage({ role: 'user', content: 'write the unique receipt', timestamp: 1 })
    manager.appendMessage({ role: 'assistant', api: fake.model.api, provider: fake.model.provider, model: fake.model.id,
      content: [{ type: 'toolCall', id: 'committed-call', name: 'write_file', arguments: { path: target, content: 'COMMITTED-ONCE-523' } }],
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } }, stopReason: 'toolUse', timestamp: 2 })
  })
  const session = await attach(handle)
  await session.restoreTaskRun()
  assert.match(JSON.stringify(session.messages), /这一步已经完成/)
  await session.dispose()
  const reopened = await attach(await store.open('runtime-interrupted'))
  assert.match(JSON.stringify(reopened.messages), /这一步已经完成/)
  fake.queue = [{ text: 'confirmed existing write, no replay' }]
  await reopened.continueRun()
  assert.match(seenText(fake.requests.at(-1)), /这一步已经完成/)
  assert.equal(await fs.readFile(target, 'utf8'), 'COMMITTED-ONCE-523')
})

test('dispose waits for the host write barrier before closing the storage generation', async () => {
  reset()
  let release
  const barrier = new Promise((resolve) => { release = resolve })
  let closed = false, flushing = false
  const handle = await store.create('runtime-close-barrier', workspace)
  const session = await attach(handle, {
    flush: async () => { flushing = true; await barrier },
    close: () => { closed = true; handle.close() },
  })
  const pending = session.dispose()
  await until(() => flushing)
  assert.equal(closed, false)
  release()
  await pending
  assert.equal(closed, true)
})
