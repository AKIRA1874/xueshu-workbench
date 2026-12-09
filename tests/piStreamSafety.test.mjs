import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { register } from './helpers/ts-loader.mjs'
import { runH01Sensitivity } from './helpers/h01Sensitivity.mjs'
import { evaluateCacheWarming, getPromptCacheTtlMs, getCacheWarmingDelayMs } from '@earendil-works/pi-ai'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'

// Real ModelRuntime, ChatSession, SDK SessionManager, receipts, TaskRun and filesystem;
// only the provider transport and the cache timer's clock are controlled.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-stream-safety-'))
const data = path.join(root, 'data'), workspace = path.join(root, 'workspace')
process.env.XUESHU_DATA_ROOT = data
process.env.XUESHU_DATA_DIR = data
await fs.mkdir(workspace, { recursive: true })
register()
const { DEFAULT_CONFIG } = await import('../src/main/config.ts')
const { runtimeFor, runtimeForLlm, modelForLlm } = await import('../src/pi/runtime.ts')
const { ChatSession } = await import('../src/engine/session.ts')
const { createPiSessionStore } = await import('../src/main/piSessionStore.ts')
const { getTask } = await import('../src/main/taskRuns.ts')
const { agentStream, openStream } = await import('../src/pi/stream.ts')
const { recentDiagnostics } = await import('../src/pi/diagnostics.ts')
const store = createPiSessionStore({ dataDir: data })
const sessions = []
let sequence = 0
const syntheticKey = 'SYNTHETIC-REQUEST-CREDENTIAL-42791'
const syntheticHeader = 'SYNTHETIC-GATEWAY-SECRET-58326'
const usage = { input: 8000, output: 8, cacheRead: 0, cacheWrite: 0, totalTokens: 8008,
  cost: { input: 0.8, output: 0.00008, cacheRead: 0, cacheWrite: 0, total: 0.80008 } }
const turn = () => new Promise((resolve) => setImmediate(resolve))
async function flush() { for (let i = 0; i < 12; i++) await turn() }
after(async () => {
  for (const session of sessions) await session.dispose()
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 })
})
function config(extra = {}) {
  const id = `stream-safety-${++sequence}`
  const model = { id: 'priced-cache-model', enabled: true, kind: 'chat', contextWindow: 32768, maxOutput: 1024 }
  const provider = { id, name: id, enabled: true, apiKey: syntheticKey, apiFormat: 'openai', baseUrl: 'http://127.0.0.1:9/v1', models: [model] }
  return { ...structuredClone(DEFAULT_CONFIG), providers: [provider], activeModel: { providerId: id, modelId: model.id },
    llm: { ...DEFAULT_CONFIG.llm, providerId: id, apiKey: syntheticKey, apiFormat: 'openai', baseUrl: provider.baseUrl, model: model.id, maxTokens: 1024 },
    permission: 'full', workspace: { roots: [workspace], defaultRoot: workspace },
    runtime: { ...DEFAULT_CONFIG.runtime, telemetry: true, maxTurns: 8, tokenBudget: 1000000,
      cacheRetention: 'short', cacheWarming: true, headers: JSON.stringify({ 'x-gateway-key': syntheticHeader }), ...extra } }
}
function transport(cfg, kind = 'done', answer = 'normal provider answer') {
  const models = runtimeFor(cfg), model = modelForLlm(models, cfg, cfg.llm)
  assert.ok(model)
  // SDK TTL is in seconds. These prices make idle warming profitable, not a zero-price no-op.
  model.promptCache = { short: 11 }
  model.cost = { input: 100, output: 10, cacheRead: 0.01, cacheWrite: 0 }
  const requests = []
  const message = (sentModel, fields = {}) => ({ role: 'assistant', api: sentModel.api, provider: sentModel.provider,
    model: sentModel.id, content: [], timestamp: Date.now(), usage, stopReason: 'stop', ...fields })
  const send = (sentModel, _context, options) => {
    requests.push({ requestId: options.headers?.['x-workbench-request-id'], cacheRetention: options.cacheRetention, maxTokens: options.maxTokens })
    const detail = `AUTH_REJECTED (401) [${sentModel.provider}]: upstream echoed ${options.apiKey}; gateway=${options.headers?.['x-gateway-key']}`
    if (kind !== 'done') {
      const diagnostic = { note: detail, nested: { state: 'before-mutation' } }
      options.onPayload?.(diagnostic)
      options.onResponse?.({ status: 401, detail })
      options.onProviderStreamEvent?.({ type: 'error', detail })
      diagnostic.nested.state = `late diagnostic mutation ${options.apiKey}`
    }
    if (kind === 'throw') throw new Error(detail)
    const out = createAssistantMessageEventStream()
    if (kind === 'error' || kind === 'shared-error') {
      const error = message(sentModel)
      if (kind === 'shared-error') {
        error.content = [{ type: 'text', text: answer }]
        out.push({ type: 'start', partial: error })
        out.push({ type: 'text_delta', contentIndex: 0, delta: answer, partial: error })
      }
      Object.assign(error, { stopReason: 'error', errorMessage: detail, providerDetail: { detail } })
      out.push({ type: 'error', reason: 'error', error }); out.end(error)
    } else {
      const final = message(sentModel, { content: [{ type: 'text', text: answer }] })
      out.push({ type: 'text_delta', delta: answer, partial: final })
      out.push({ type: 'done', reason: 'stop', message: final }); out.end(final)
    }
    return out
  }
  models.setProvider({ ...models.getProvider(model.provider), streamSimple: send, stream: send })
  return { models, model, requests }
}
function mutableTransport(cfg, answer = 'safe streamed prefix') {
  const wire = transport(cfg)
  const send = (sentModel, _context, options) => {
    wire.requests.push({ requestId: options.headers?.['x-workbench-request-id'] })
    wire.output = { role: 'assistant', api: sentModel.api, provider: sentModel.provider, model: sentModel.id,
      content: [{ type: 'text', text: answer }], timestamp: Date.now(), usage: structuredClone(usage),
      providerDetail: { state: 'streaming' }, stopReason: 'stop' }
    wire.out = createAssistantMessageEventStream()
    wire.delta = { type: 'text_delta', contentIndex: 0, delta: answer, partial: wire.output }
    wire.out.push({ type: 'start', partial: wire.output })
    wire.out.push(wire.delta)
    return wire.out
  }
  wire.models.setProvider({ ...wire.models.getProvider(wire.model.provider), streamSimple: send, stream: send })
  wire.mutate = () => {
    const detail = `AUTH_REJECTED (401): ${syntheticKey}; gateway=${syntheticHeader}`
    wire.output.stopReason = 'error'
    wire.output.errorMessage = detail
    wire.output.providerDetail.detail = detail
    wire.output.content[0].text = detail
    wire.delta.delta = detail
  }
  wire.finish = () => {
    wire.out.push({ type: 'error', reason: 'error', error: wire.output })
    wire.out.end(wire.output)
  }
  return wire
}
async function openSession(cfg) {
  const sid = `stream-session-${sequence}`, handle = await store.create(sid, workspace)
  const done = [], ui = [], runs = [], logs = [], transcript = []
  const logFile = path.join(data, 'logs', `${sid}.log`)
  let logChain = fs.mkdir(path.dirname(logFile), { recursive: true })
  const log = (line) => { logs.push(line); logChain = logChain.then(() => fs.appendFile(logFile, `${line}\n`)) }
  const session = new ChatSession(cfg, {
    onDelta() {}, onToolStart() {}, onToolEnd() {}, onConfirm: async () => true,
    onDone: (info) => { done.push(info); log(`本轮结束 in=${info.usage.input} out=${info.usage.output} err=${info.error ?? '-'} session=${sid}`) },
    onRun: (info) => runs.push(structuredClone(info)), onUiMessages: (messages) => ui.push(structuredClone(messages)),
    onTranscript: (messages) => transcript.push(structuredClone(messages)),
  }, log, [], [workspace], sid, [], '', '', {
    sessionManager: handle.manager, withWriter: (operation) => handle.withWriter(operation), close: () => handle.close(),
  })
  sessions.push(session)
  await session.ready()
  session.high.settingsManager.applyOverrides({ compaction: { enabled: false }, retry: { enabled: false } })
  return { session, handle, sid, done, ui, runs, logs, transcript, logFile, flushLogs: () => logChain }
}
async function accounting(sid) {
  const files = await fs.readdir(path.join(data, 'pi', 'requests'))
  const receipts = (await Promise.all(files.filter((name) => name.endsWith('.json')).map(async (name) => JSON.parse(await fs.readFile(path.join(data, 'pi', 'requests', name), 'utf8'))))).filter((row) => row.sessionId === sid)
  const ledger = (await fs.readFile(path.join(data, 'pi', 'costs.jsonl'), 'utf8')).split('\n').filter(Boolean).map((row) => JSON.parse(row)).filter((row) => row.sessionId === sid)
  return { receipts, ledger }
}
function warmingClock(model) {
  assert.equal(evaluateCacheWarming(model, usage.input, 'idle').action, 'warm', 'fixture must actually reach the old profitable warming path')
  const delay = getCacheWarmingDelayMs(getPromptCacheTtlMs(model, { cacheRetention: 'short' }))
  assert.equal(delay, 1000)
  const original = globalThis.setTimeout, scheduled = []
  globalThis.setTimeout = (callback, ms, ...args) => {
    if (ms !== delay) return original(callback, ms, ...args)
    const timer = { unref() { return timer } }
    scheduled.push(() => callback(...args))
    return timer
  }
  return { restore: () => { globalThis.setTimeout = original }, fire: async () => {
    for (const callback of scheduled.splice(0)) callback()
    await flush()
  } }
}
function assertClean(value, label) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  assert.equal(text.includes(syntheticKey), false, `${label}: request credential leaked`)
  assert.equal(text.includes(syntheticHeader), false, `${label}: secret header leaked`)
}

for (const mode of ['available budget', 'exhausted budget', 'cancelled', 'disposed']) test(`C03 legacy cacheWarming=true has no background dispatch after ${mode}`, async () => {
  const cfg = config({ maxTurns: mode === 'exhausted budget' ? 1 : 8 })
  const wire = transport(cfg), clock = warmingClock(wire.model)
  try {
    const { session, sid } = await openSession(cfg)
    await session.prompt('check controlled prompt cache')
    await session.waitForIdle()
    if (mode === 'cancelled') session.abort()
    if (mode === 'disposed') await session.dispose()
    await clock.fire()
    const counts = await accounting(sid)
    assert.equal(wire.requests.length, 1, 'no unowned provider replay may escape budget and billing')
    assert.equal(wire.requests[0].cacheRetention, 'short', 'normal prompt cache remains enabled')
    assert.equal(counts.receipts.length, 1)
    assert.equal(counts.ledger.length, 1)
    assert.equal(counts.receipts[0].requestId, counts.ledger[0].requestId)
    assert.equal(counts.receipts[0].status, 'settled')
    assert.equal(session.captureRuntimeState().budget.requests, 1)
  } finally { clock.restore() }
})

test('C03 standalone openStream cannot start an unowned warming replay with old enabled configuration', async () => {
  const cfg = config(), wire = transport(cfg), clock = warmingClock(wire.model)
  try {
    for await (const _ of openStream({ cfg: cfg.llm, appConfig: cfg, messages: [{ role: 'user', content: 'standalone warming' }],
      task: 'stream-safety', cacheWarming: true, cacheRetention: 'short' })) { /* consume terminal */ }
    await clock.fire()
    assert.equal(wire.requests.length, 1, 'standalone stream must not schedule an unowned request')
  } finally { clock.restore() }
})

for (const kind of ['error', 'throw']) test(`A05 provider ${kind} is clean before SDK history, UI, TaskRun, logs, trace and disk reopen`, async () => {
  const cfg = config({ cacheWarming: false }), wire = transport(cfg, kind === 'error' ? 'shared-error' : kind)
  const probe = await openSession(cfg)
  const mainEvents = []
  const unsubscribe = probe.session.agent.subscribe((event) => {
    if (['message_start', 'message_update', 'message_end'].includes(event.type)) mainEvents.push(event)
  })
  try {
    await probe.session.prompt('exercise synthetic provider authentication failure')
    await probe.session.waitForIdle()
  } finally { unsubscribe() }
  await probe.flushLogs()
  const runId = probe.session.currentRun.id
  await probe.session.dispose()
  const reopened = await store.open(probe.sid)
  const diskHistory = await fs.readFile(reopened.sessionFile, 'utf8')
  const history = reopened.manager.getEntries()
  reopened.close()
  const persistedRun = await getTask(runId)
  const trace = await fs.readFile(path.join(data, 'pi', 'traces', `${probe.sid}.jsonl`), 'utf8')
  const mainLog = await fs.readFile(probe.logFile, 'utf8')
  let diagnostics
  for (let i = 0; i < 100; i++) {
    diagnostics = (await recentDiagnostics(500)).filter((row) => JSON.stringify(row).includes(`[${wire.model.provider}]`))
    if (diagnostics.length >= 3) break
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.equal(wire.requests.length, 1)
  const evidence = { sdkJsonl: diskHistory, sdkReopened: history, ui: [probe.ui, probe.session.uiMessages],
    taskRun: persistedRun, callbacks: [probe.done, probe.runs, probe.transcript], mainEvents, mainLog, sessionLog: probe.logs, trace, diagnostics }
  for (const [name, value] of Object.entries(evidence)) assertClean(value, name)
  assert.match(diskHistory, /AUTH_REJECTED/)
  assert.match(probe.done[0].error, /AUTH_REJECTED/)
  assert.match(JSON.stringify(persistedRun), /AUTH_REJECTED/)
  assert.match(trace, /AUTH_REJECTED/)
  assert.match(mainLog, /AUTH_REJECTED/)
  assert.equal(diagnostics.length, 3, 'this request must have all three actual diagnostic writes read back')
  assert.deepEqual(diagnostics.map((row) => row.kind).sort(), ['payload', 'provider_event', 'response'])
  assert.equal(diagnostics.find((row) => row.kind === 'payload').payload.payload.nested.state, 'before-mutation')
  if (kind === 'error') assert.ok(mainEvents.some((event) => event.type === 'message_update'))
  console.log(`A05 ${kind}: SDK JSONL reopened; main events/UI/TaskRun/callback log/trace/diagnostic readback clean; category AUTH_REJECTED retained`)
})

test('A05 standalone stream error and diagnostics remove embedded current key and secret header', async () => {
  const cfg = config({ cacheWarming: false }), wire = transport(cfg, 'error')
  const events = []
  for await (const event of openStream({ cfg: cfg.llm, appConfig: cfg, headers: { 'x-gateway-key': syntheticHeader },
    messages: [{ role: 'user', content: 'standalone diagnostic' }], task: 'standalone-secret-probe' })) events.push(event)
  assert.equal(wire.requests.length, 1)
  assertClean(events, 'openStream events')
  assert.match(JSON.stringify(events), /AUTH_REJECTED/)
})

test('A05 reused provider partials cannot leak error metadata or mutate already delivered events', async () => {
  const { createRequestRedactor } = await import('../src/pi/diagnostics.ts')
  const { redactStreamEvent } = await import('../src/pi/diagnostics.ts')
  const answer = `ordinary quoted content ${syntheticKey} / ${syntheticHeader}`
  const detail = `AUTH_REJECTED (401): ${syntheticKey}; gateway=${syntheticHeader}`
  const cfg = config({ cacheWarming: false }), { models, model } = transport(cfg)
  let mutatePartial
  const send = (sentModel) => {
    const output = { role: 'assistant', api: sentModel.api, provider: sentModel.provider, model: sentModel.id,
      content: [{ type: 'text', text: answer }], timestamp: Date.now(), usage, stopReason: 'stop' }
    const out = createAssistantMessageEventStream()
    // Real provider implementations enqueue these events using the same mutable output object.
    out.push({ type: 'start', partial: output })
    out.push({ type: 'text_delta', contentIndex: 0, delta: answer, partial: output })
    output.stopReason = 'error'
    output.errorMessage = detail
    output.providerDetail = { detail }
    mutatePartial = () => { output.providerDetail.detail = `${detail}; mutated after delivery` }
    out.push({ type: 'error', reason: 'error', error: output }); out.end(output)
    return out
  }
  models.setProvider({ ...models.getProvider(model.provider), streamSimple: send, stream: send })
  for (const lane of ['agent', 'standalone']) {
    const events = []
    const stream = lane === 'agent'
      ? agentStream(models, model, { messages: [{ role: 'user', content: 'partial metadata' }] }, { headers: { 'x-gateway-key': syntheticHeader } })
      : openStream({ cfg: cfg.llm, appConfig: cfg, headers: { 'x-gateway-key': syntheticHeader },
        messages: [{ role: 'user', content: 'partial metadata' }], task: 'partial-metadata' })
    for await (const event of stream) events.push(event)
    mutatePartial()
    assert.equal(events.length, 3)
    for (const event of events.filter((row) => row.partial)) {
      const { content, ...metadata } = event.partial
      assertClean(metadata, `${lane} partial metadata`)
      assert.match(metadata.errorMessage, /AUTH_REJECTED \(401\)/)
      assert.equal(content[0].text, answer, 'normal partial content must not be rewritten')
    }
    assert.equal(events.find((event) => event.type === 'text_delta').delta, answer)
    assertClean(events.at(-1), `${lane} terminal error`)
  }
  // A late error must not contaminate an event that was already handed to a caller.
  assert.equal(typeof redactStreamEvent, 'function')
  const partial = { content: [{ type: 'text', text: answer }], providerDetail: { state: 'streaming' } }
  const delivered = redactStreamEvent({ type: 'start', partial }, createRequestRedactor({ apiKey: syntheticKey }))
  partial.errorMessage = detail
  partial.providerDetail.detail = detail
  assert.equal(delivered.partial.errorMessage, undefined)
  assert.equal(delivered.partial.providerDetail.detail, undefined)
  assert.equal(delivered.partial.content[0].text, answer)
})

test('A05 late provider mutation cannot change delivered events in either stream lane', async () => {
  const answer = `ordinary quoted content ${syntheticKey} / ${syntheticHeader}`
  for (const lane of ['agent', 'standalone']) {
    const cfg = config({ cacheWarming: false }), wire = mutableTransport(cfg, answer)
    const stream = lane === 'agent'
      ? agentStream(wire.models, wire.model, { messages: [{ role: 'user', content: 'late mutation' }] }, { headers: { 'x-gateway-key': syntheticHeader } })
      : openStream({ cfg: cfg.llm, appConfig: cfg, headers: { 'x-gateway-key': syntheticHeader },
        messages: [{ role: 'user', content: 'late mutation' }], task: 'late-mutation' })
    const iterator = stream[Symbol.asyncIterator]()
    const events = [(await iterator.next()).value, (await iterator.next()).value]
    assert.deepEqual(events.map((event) => event.type), ['start', 'text_delta'])
    const delivered = structuredClone(events)
    wire.mutate()
    wire.finish()
    for (;;) {
      const next = await iterator.next()
      if (next.done) break
      events.push(next.value)
    }
    assert.deepEqual(events.slice(0, 2), delivered, `${lane}: delivered stream snapshot changed after provider mutation`)
    assert.equal(events[1].delta, answer)
    assert.equal(events[0].partial.content[0].text, answer)
    const terminal = events.at(-1)
    assert.equal(terminal.type, 'error')
    assertClean(terminal, `${lane} late terminal error`)
    assert.match(terminal.error.errorMessage, /AUTH_REJECTED/)
    const finalSnapshot = structuredClone(terminal)
    wire.output.errorMessage += ` late ${syntheticKey}`
    wire.output.providerDetail.detail += ` late ${syntheticHeader}`
    assert.deepEqual(terminal, finalSnapshot)
    if (lane === 'agent') assert.deepEqual(await stream.result(), terminal.error)
    assert.equal(wire.requests.length, 1)
  }
})

test('A05 late mutation stays clean across main events, persisted history, TaskRun and logs', { timeout: 15000 }, async () => {
  const cfg = config({ cacheWarming: false }), wire = mutableTransport(cfg)
  const probe = await openSession(cfg)
  const observed = Promise.withResolvers(), release = Promise.withResolvers(), mainEvents = []
  const unsubscribe = probe.session.agent.subscribe(async (event) => {
    if (['message_start', 'message_update', 'message_end'].includes(event.type)) mainEvents.push(event)
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
      observed.resolve()
      await release.promise
    }
  })
  const prompt = probe.session.prompt('deterministic delayed error')
  // The provider cannot mutate until the genuine SDK has handed the delta to the host.
  try {
    await observed.promise
    wire.mutate()
    wire.finish()
  } finally { release.resolve(); unsubscribe() }
  await prompt
  await probe.session.waitForIdle()
  await probe.flushLogs()
  const runId = probe.session.currentRun.id
  await probe.session.dispose()
  const reopened = await store.open(probe.sid)
  const sdkJsonl = await fs.readFile(reopened.sessionFile, 'utf8')
  const sdkReopened = reopened.manager.getEntries()
  reopened.close()
  const taskRun = await getTask(runId)
  const mainLog = await fs.readFile(probe.logFile, 'utf8')
  const trace = await fs.readFile(path.join(data, 'pi', 'traces', `${probe.sid}.jsonl`), 'utf8')
  const evidence = { sdkJsonl, sdkReopened, taskRun, mainLog, trace, mainEvents,
    callbacks: [probe.done, probe.runs, probe.ui, probe.transcript] }
  for (const [name, value] of Object.entries(evidence)) assertClean(value, `late ${name}`)
  assert.ok(mainEvents.some((event) => event.type === 'message_update'))
  for (const value of [sdkJsonl, JSON.stringify(taskRun), mainLog, trace, probe.done[0].error]) assert.match(value, /AUTH_REJECTED/)
  assert.equal(wire.requests.length, 1)
  console.log('A05 late mutation: explicit host-delivery barrier; main event references/SDK JSONL reopen/TaskRun/main log/trace clean')
})

test('A05 normal model answer and text deltas remain byte-for-byte unchanged', async () => {
  const answer = `normal quoted example: ${syntheticKey} / ${syntheticHeader}`
  for (const lane of ['agent', 'standalone']) {
    const cfg = config({ cacheWarming: false }), { models, model } = transport(cfg, 'done', answer)
    const events = []
    const stream = lane === 'agent'
      ? agentStream(models, model, { messages: [{ role: 'user', content: 'normal answer' }] },
        { apiKey: syntheticKey, headers: { 'x-gateway-key': syntheticHeader } })
      : openStream({ cfg: cfg.llm, appConfig: cfg, headers: { 'x-gateway-key': syntheticHeader },
        messages: [{ role: 'user', content: 'normal answer' }], task: 'normal-body' })
    for await (const event of stream) events.push(event)
    assert.equal(events.find((event) => event.type === 'text_delta').delta, answer)
    assert.equal(events.find((event) => event.type === 'done').message.content[0].text, answer)
  }
  const cfg = config({ cacheWarming: false }), wire = transport(cfg, 'done', answer), probe = await openSession(cfg)
  await probe.session.prompt('retain ordinary quoted text')
  await probe.session.waitForIdle()
  await probe.session.dispose()
  const reopened = await store.open(probe.sid)
  const final = reopened.manager.buildSessionContext().messages.find((message) => message.role === 'assistant')
  reopened.close()
  assert.equal(final.content[0].text, answer, 'normal body must survive actual SDK disk reopen unchanged')
  assert.equal(wire.requests.length, 1)
})

test('A05 sensitivity rejects terminal-only redaction in each real stream lane', { timeout: 120000 }, async () => {
  for (const lane of ['agent', 'standalone']) {
    await runH01Sensitivity({
      name: `A05 ${lane} terminal-only redaction`, file: 'src/pi/stream.ts',
      before: lane === 'agent' ? 'const ev = redactStreamEvent(raw, redactor)' : 'const raw = redactStreamEvent(event, redactor)',
      after: lane === 'agent' ? "const ev = raw.type === 'error' ? redactor.value(raw) : raw" : "const raw = event.type === 'error' ? redactor.value(event) : event",
      testFile: 'tests/piStreamSafety.test.mjs',
      pattern: 'A05 late provider mutation cannot change delivered events in either stream lane',
      assertion: ['assert.deepEqual(events.slice(0, 2), delivered,', '`${lane}: delivered stream snapshot changed after provider mutation`)'].join(' '),
      operator: 'deepStrictEqual',
      diagnostic: new RegExp(`${lane}: delivered stream snapshot changed after provider mutation`)
    })
  }
})
