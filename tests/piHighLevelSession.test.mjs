import test from 'node:test'
import assert from 'node:assert/strict'
import { Agent } from '@earendil-works/pi-agent-core'
import {
  createFauxCore, fauxAssistantMessage, fauxToolCall,
  createAssistantMessageEventStream,
} from '@earendil-works/pi-ai'
import {
  AgentSession, SessionManager, SettingsManager, createExtensionRuntime, createSyntheticSourceInfo,
} from '@earendil-works/pi-coding-agent'
import {
  HighLevelSession, createHighLevelSession, createHighLevelModelRuntime,
} from '../src/pi/highLevelSession.ts'

const cwd = process.cwd()
const usage = () => ({
  input: 50, output: 10, cacheRead: 2, cacheWrite: 0, totalTokens: 62,
  cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
})
function response(text, options) {
  const message = fauxAssistantMessage(text, options)
  message.usage = usage()
  return message
}
function tool(name = 'host_tool', execute = async () => ({ content: [{ type: 'text', text: 'executed' }], details: { retained: true } })) {
  return {
    name, label: name, description: 'Host-owned test tool',
    parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] }, execute,
  }
}
function harness(options = {}) {
  const faux = createFauxCore({
    provider: 'isolated-high-level-test', api: 'faux-high-level-test',
    models: [{ id: 'model-a', reasoning: true, contextWindow: 200000, maxTokens: 4096 }],
    tokensPerSecond: 1_000_000, tokenSize: { min: 256, max: 256 },
  })
  const requests = []
  const streamFn = (model, context, streamOptions) => {
    requests.push({ model, context: structuredClone(context), options: streamOptions })
    return faux.streamSimple(model, context, streamOptions)
  }
  const agent = new Agent({
    initialState: { model: faux.getModel(), tools: options.tools ?? [], systemPrompt: 'EXACT HOST PROMPT', thinkingLevel: 'low' },
    streamFn,
    ...options.agentOptions,
  })
  const create = (overrides = {}) => createHighLevelSession({
    agent, cwd, tools: options.tools ?? [], systemPrompt: 'EXACT HOST PROMPT',
    settings: { compaction: { enabled: false }, retry: { enabled: false } },
    ...overrides,
  })
  return { agent, faux, streamFn, requests, create }
}
function loaderWithHandlers(handlers = new Map()) {
  const extensionPath = '<inline:explicit-test-extension>'
  const runtime = createExtensionRuntime()
  const extension = {
    path: extensionPath, resolvedPath: extensionPath,
    sourceInfo: createSyntheticSourceInfo(extensionPath, { source: 'test', scope: 'temporary' }),
    handlers, tools: new Map(), commands: new Map(), flags: new Map(), shortcuts: new Map(), messageRenderers: new Map(),
  }
  return {
    runtime, extension,
    getExtensions: () => ({ extensions: [extension], errors: [], runtime }),
    getSkills: () => ({ skills: [], diagnostics: [] }), getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }), getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => 'EXPLICIT RESOURCE PROMPT', getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [],
    extendResources() {}, async reload() {},
  }
}

test('real SDK owns prompts/history; no tools or persistence appear implicitly; host transform/finish/stream survive', async (t) => {
  let transforms = 0, finishes = 0, settled = 0
  const h = harness({ agentOptions: {
    transformContext: async (messages) => { transforms++; return messages },
    finishTurn: async () => { finishes++; return undefined },
  } })
  const manager = SessionManager.inMemory(cwd)
  manager.appendMessage({ role: 'user', content: 'EXISTING MANAGER HISTORY', timestamp: 1 })
  h.agent.state.messages = [{ role: 'user', content: 'UNTRUSTED AGENT MIRROR', timestamp: 1 }]
  const high = await h.create({ sessionManager: manager, sessionId: 'never-persist', onSettled: () => { settled++ } })
  t.after(() => high.dispose())
  assert.ok(high instanceof HighLevelSession)
  assert.ok(high.sdk instanceof AgentSession)
  assert.ok(high.settingsManager instanceof SettingsManager)
  assert.equal(high.manager, manager)
  assert.equal(high.agent.streamFunction, h.streamFn)
  assert.deepEqual(high.sdk.getAllTools(), [])
  assert.equal(manager.isPersisted(), false)
  assert.equal(manager.getSessionFile(), undefined)
  h.faux.setResponses([response('hello')])
  await high.prompt('new question')
  assert.ok(transforms > 0)
  assert.equal(finishes, 1)
  assert.equal(settled, 1)
  assert.ok(JSON.stringify(h.requests[0].context).includes('EXISTING MANAGER HISTORY'))
  assert.ok(!JSON.stringify(h.requests[0].context).includes('UNTRUSTED AGENT MIRROR'))
  assert.ok(manager.getBranch().some((entry) => entry.type === 'message' && entry.message.role === 'assistant'))
  assert.deepEqual(h.agent.state.messages, manager.buildSessionContext().messages)
  assert.ok(JSON.stringify(h.requests[0].context).includes('EXACT HOST PROMPT'))
})

test('trusted tool_call/tool_result bridge preserves SDK hooks, mutates validated args, blocks calls, and rewrites results', async (t) => {
  const executions = [], before = [], after = []
  const hostTool = tool('host_tool', async (_id, args) => {
    executions.push(structuredClone(args))
    return { content: [{ type: 'text', text: 'original' }], details: { policy: 'original' } }
  })
  const h = harness({ tools: [hostTool] })
  const high = await h.create({
    hostBeforeTool: async (context, signal) => {
      before.push({ context, signal })
      if (context.args.value === 'deny') return { block: true, reason: 'DENIED BY HOST', terminate: true }
      context.args.value = 'host-approved'
    },
    hostAfterTool: async (context) => {
      after.push(context)
      return { content: [{ type: 'text', text: 'HOST SANITIZED' }], details: { policy: 'approved' }, isError: false }
    },
  })
  t.after(() => high.dispose())
  const sdkBefore = h.agent.beforeToolCall
  h.faux.setResponses([
    response([fauxToolCall('host_tool', { value: 'allow' }, { id: 'allow-1' })], { stopReason: 'toolUse' }),
    response('done'),
  ])
  await high.prompt('use host tool')
  assert.equal(before.length, 1)
  assert.ok(before[0].signal instanceof AbortSignal)
  assert.equal(after.length, 1)
  assert.deepEqual(executions, [{ value: 'host-approved' }])
  assert.equal(h.agent.beforeToolCall, sdkBefore, 'host never overwrites the SDK pipeline')
  const result = high.messages.find((message) => message.role === 'toolResult')
  assert.equal(result.content[0].text, 'HOST SANITIZED')
  assert.deepEqual(result.details, { policy: 'approved' })

  h.faux.setResponses([response([fauxToolCall('host_tool', { value: 'deny' }, { id: 'deny-1' })], { stopReason: 'toolUse' })])
  await high.prompt('denied call')
  assert.equal(executions.length, 1)
  assert.equal(before.length, 2)
  const denied = high.messages.find((message) => message.role === 'toolResult' && message.toolCallId === 'deny-1')
  assert.equal(denied.isError, true)
  assert.match(denied.content[0].text, /DENIED BY HOST/)
})

test('SDK automatic retry stays inside one settled callback and waitForIdle includes async host settlement', async (t) => {
  const h = harness()
  const events = [], settled = []
  const high = await h.create({
    settings: { compaction: { enabled: false }, retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
    onEvent: (event) => events.push(event.type),
    onSettled: async () => { await new Promise((resolve) => setTimeout(resolve, 5)); settled.push('finished') },
  })
  t.after(() => high.dispose())
  h.faux.setResponses([
    response('', { stopReason: 'error', errorMessage: '503 service unavailable, overloaded' }),
    response('retry succeeded'),
  ])
  await high.prompt('retry test')
  await high.waitForIdle()
  assert.equal(h.requests.length, 2)
  assert.ok(events.includes('auto_retry_start'))
  assert.ok(events.includes('auto_retry_end'))
  assert.equal(events.filter((type) => type === 'agent_settled').length, 1)
  assert.deepEqual(settled, ['finished'])
  assert.equal(high.sdk.getLastAssistantText(), 'retry succeeded')
  assert.equal(high.isIdle, true)
})

test('manual compaction and its retry use the same host stream; canonical summaries persist and are lowered for later prompts', async (t) => {
  const h = harness(), usages = [], events = []
  const high = await h.create({
    settings: { compaction: { enabled: false, reserveTokens: 4096, keepRecentTokens: 100 }, retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
    onUsage: (item) => usages.push(item), onEvent: (event) => events.push(event.type),
  })
  t.after(() => high.dispose())
  for (let index = 0; index < 4; index++) {
    h.faux.setResponses([response(`answer-${index} ${'old detail '.repeat(50)}`)])
    await high.prompt(`question-${index} ${'old question '.repeat(50)}`)
  }
  const originalStream = h.agent.streamFunction
  h.faux.setResponses([
    response('', { stopReason: 'error', errorMessage: '503 service unavailable' }),
    ...Array.from({ length: 4 }, () => response('SDK COMPACTION SUMMARY')),
  ])
  const compacted = await high.compact('retain host policy')
  assert.match(compacted.summary, /SDK COMPACTION SUMMARY/)
  assert.ok(high.manager.getEntries().some((entry) => entry.type === 'compaction'))
  assert.ok(high.messages.some((message) => message.role === 'compactionSummary'))
  assert.equal(h.agent.streamFunction, originalStream)
  assert.ok(events.includes('summarization_retry_scheduled'))
  assert.ok(events.includes('compaction_end'))
  assert.ok(usages.some((item) => item.source === 'compaction'))
  h.faux.setResponses([response('after summary')])
  await high.prompt('what next')
  const finalContext = h.requests.at(-1).context
  assert.ok(JSON.stringify(finalContext).includes('SDK COMPACTION SUMMARY'))
  assert.ok(finalContext.messages.every((message) => ['system', 'user', 'assistant', 'toolResult'].includes(message.role)))
})

test('SDK tree navigation summarizes abandoned branches and fork selects a genuine independent SessionManager tree', async (t) => {
  const h = harness(), usages = []
  const high = await h.create({ onUsage: (item) => usages.push(item) })
  t.after(() => high.dispose())
  h.faux.setResponses([response('first branch answer')])
  await high.prompt('first branch question')
  const firstAnswer = high.manager.getBranch().find((entry) => entry.type === 'message' && entry.message.role === 'assistant').id
  h.faux.setResponses([response('discarded branch answer')])
  await high.prompt('discarded branch question')
  const originalEntries = high.manager.getEntries().length
  h.faux.setResponses([response('ABANDONED BRANCH SUMMARY')])
  const navigated = await high.navigateTree(firstAnswer, { summarize: true })
  assert.equal(navigated.cancelled, false)
  assert.ok(navigated.summaryEntry)
  assert.equal(navigated.summaryEntry.type, 'branch_summary')
  assert.match(navigated.summaryEntry.summary, /ABANDONED BRANCH SUMMARY/)
  assert.ok(high.manager.getEntries().length > originalEntries)
  assert.ok(high.messages.some((message) => message.role === 'branchSummary'))
  assert.ok(usages.some((item) => item.source === 'branchSummary'))
  const originalId = high.manager.getSessionId()
  const forked = await high.fork(firstAnswer)
  assert.notEqual(forked.sessionId, originalId)
  assert.equal(forked.sessionFile, undefined)
  assert.ok(!JSON.stringify(high.messages).includes('discarded branch answer'))
  assert.equal(h.agent.sessionId, forked.sessionId)
  h.faux.setResponses([response('fork continuation')])
  await high.continue()
  assert.equal(high.sdk.getLastAssistantText(), 'fork continuation')
  assert.ok(!JSON.stringify(h.requests.at(-1).context).includes('host.continue'))
})

test('explicit resource loader retains its runtime and extension policies without implicit builtins', async (t) => {
  let externalPolicy = 0
  const resources = loaderWithHandlers(new Map([['tool_call', [async () => { externalPolicy++ }]]]))
  const h = harness({ tools: [tool()] })
  const high = await h.create({ resourceLoader: resources })
  t.after(() => high.dispose())
  assert.equal(high.sdk.resourceLoader.getExtensions().runtime, resources.runtime)
  assert.equal(high.sdk.resourceLoader.getExtensions().extensions[0], resources.extension)
  assert.deepEqual(high.sdk.getAllTools().map((item) => item.name), ['host_tool'])
  h.faux.setResponses([
    response([fauxToolCall('host_tool', { value: 'ok' })], { stopReason: 'toolUse' }), response('done'),
  ])
  await high.prompt('tool test')
  assert.equal(externalPolicy, 1)
})

test('model/thinking/loadout mutations use public SDK controls and runtime models follow the host', async (t) => {
  const h = harness({ tools: [tool()] })
  const high = await h.create()
  t.after(() => high.dispose())
  const model = { ...h.faux.getModel(), id: 'host-model-b', name: 'Host model B' }
  await high.setModel(model)
  high.setThinkingLevel('high')
  high.setActiveTools([])
  assert.equal(high.sdk.model.id, 'host-model-b')
  assert.equal(high.sdk.thinkingLevel, 'high')
  assert.deepEqual(high.sdk.getActiveToolNames(), [])
  assert.ok(high.manager.getEntries().some((entry) => entry.type === 'model_change' && entry.modelId === 'host-model-b'))
  assert.ok(high.manager.getEntries().some((entry) => entry.type === 'thinking_level_change' && entry.thinkingLevel === 'high'))
  await high.setTools([tool('replacement')])
  assert.deepEqual(high.sdk.getAllTools().map((item) => item.name), ['replacement'])
  assert.deepEqual(high.sdk.getActiveToolNames(), ['replacement'])
  h.faux.setResponses([response('new settings')])
  await high.prompt('new model')
  assert.equal(h.requests.at(-1).model.id, 'host-model-b')
})

test('SDK custom notices and legacy notice roles survive canonical context projection', async (t) => {
  const h = harness({ agentOptions: {
    convertToLlm: (messages) => messages.flatMap((message) => message.role === 'notice'
      ? [{ role: 'user', content: `[系统通知] ${message.content}`, timestamp: message.timestamp }]
      : [message]),
  } })
  const high = await h.create()
  t.after(() => high.dispose())
  high.appendMessage({ role: 'notice', content: 'LEGACY NOTICE', timestamp: Date.now() })
  await high.appendNotice('SDK CUSTOM NOTICE', 'warn')
  h.faux.setResponses([response('noticed')])
  await high.prompt('continue with notices')
  const serialized = JSON.stringify(h.requests.at(-1).context)
  assert.match(serialized, /LEGACY NOTICE/)
  assert.match(serialized, /SDK CUSTOM NOTICE/)
  assert.ok(high.manager.getEntries().some((entry) => entry.type === 'custom_message' && entry.customType === 'notice'))
})

test('abort cancels the real SDK stream and reaches a single final settlement', { timeout: 10000 }, async (t) => {
  const h = harness()
  let startedResolve
  const started = new Promise((resolve) => { startedResolve = resolve })
  const events = []
  const streamFn = (model, _context, options) => {
    const output = createAssistantMessageEventStream()
    startedResolve()
    const finish = () => {
      const message = { ...response('', { stopReason: 'aborted', errorMessage: 'aborted' }), api: model.api, provider: model.provider, model: model.id }
      output.push({ type: 'error', reason: 'aborted', error: message })
      output.end(message)
    }
    if (options.signal.aborted) finish()
    else options.signal.addEventListener('abort', finish, { once: true })
    return output
  }
  const high = await h.create({ streamFn, onEvent: (event) => events.push(event) })
  t.after(() => high.dispose())
  const pending = high.prompt('long request')
  await started
  await high.abort()
  await pending
  assert.equal(high.isIdle, true)
  assert.equal(events.filter((event) => event.type === 'agent_settled').length, 1)
  assert.equal(events.find((event) => event.type === 'agent_settled').aborted, true)
})

test('SDK automatically compacts after a high-usage response before the sole settled event', async (t) => {
  const h = harness(), events = []
  h.agent.state.model = { ...h.agent.state.model, contextWindow: 4096 }
  const high = await h.create({
    settings: { compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 128 }, retry: { enabled: false } },
    onEvent: (event) => events.push(event),
  })
  t.after(() => high.dispose())
  // Faux deliberately recomputes realistic usage; a long response crosses the threshold after the request.
  const largeResponse = response('important completed response '.repeat(480))
  h.faux.setResponses([largeResponse, ...Array.from({ length: 4 }, () => response('AUTOMATIC SDK SUMMARY'))])
  await high.prompt(`retain these instructions ${'previous context '.repeat(50)}`)
  assert.ok(events.some((event) => event.type === 'compaction_start' && event.reason === 'threshold'))
  assert.ok(events.some((event) => event.type === 'compaction_end' && event.result))
  assert.equal(events.filter((event) => event.type === 'agent_settled').length, 1)
  assert.ok(events.findIndex((event) => event.type === 'compaction_end') < events.findIndex((event) => event.type === 'agent_settled'))
  assert.ok(high.manager.getEntries().some((entry) => entry.type === 'compaction'))
})

test('SDK overflow recovery compacts canonical history and retries through the shared host stream', async (t) => {
  const h = harness(), events = []
  const high = await h.create({
    settings: { compaction: { enabled: true, reserveTokens: 4096, keepRecentTokens: 100 }, retry: { enabled: false } },
    onEvent: (event) => events.push(event),
  })
  t.after(() => high.dispose())
  for (let index = 0; index < 2; index++) {
    h.faux.setResponses([response(`historical answer ${'detail '.repeat(100)}`)])
    await high.prompt(`historical request ${'context '.repeat(100)}`)
  }
  const requestsBefore = h.requests.length
  h.faux.setResponses([
    response('', { stopReason: 'error', errorMessage: 'maximum context length exceeded: context window is 200000 tokens' }),
    ...Array.from({ length: 5 }, () => response('RECOVERED VIA SDK')),
  ])
  await high.prompt('overflowing request')
  assert.ok(events.some((event) => event.type === 'compaction_start' && event.reason === 'overflow'))
  assert.ok(events.some((event) => event.type === 'compaction_end' && event.willRetry))
  assert.ok(h.requests.length >= requestsBefore + 3)
  assert.equal(high.sdk.getLastAssistantText(), 'RECOVERED VIA SDK')
  assert.equal(events.filter((event) => event.type === 'agent_settled').length, 3)
})

test('public extension tool execution applies the same host policy to nested SDK calls', async (t) => {
  const seen = [], executed = []
  const resources = loaderWithHandlers()
  const inner = tool('host_tool', async (_id, args) => {
    executed.push(args.value)
    return { content: [{ type: 'text', text: 'inner executed' }], details: {} }
  })
  resources.extension.tools.set('outer_tool', {
    sourceInfo: resources.extension.sourceInfo,
    definition: {
      ...tool('outer_tool'), reachesTools: () => ['host_tool'],
      execute: async (_id, args, _signal, _update, context) => {
        const result = await context.executeTool('host_tool', args)
        return { ...result.result, details: { nestedError: result.isError } }
      },
    },
  })
  const h = harness({ tools: [inner] })
  const high = await h.create({
    resourceLoader: resources,
    hostBeforeTool: async (context) => {
      seen.push(context.toolCall.name)
      if (context.toolCall.name === 'host_tool') return { block: true, reason: 'NESTED POLICY DENIAL' }
    },
  })
  t.after(() => high.dispose())
  h.faux.setResponses([
    response([fauxToolCall('outer_tool', { value: 'nested' }, { id: 'outer-call' })], { stopReason: 'toolUse' }),
    response('nested denial respected'),
  ])
  await high.prompt('nested call')
  assert.deepEqual(seen, ['outer_tool', 'host_tool'])
  assert.deepEqual(executed, [])
  const result = high.messages.find((message) => message.role === 'toolResult' && message.toolCallId === 'outer-call')
  assert.match(result.content[0].text, /NESTED POLICY DENIAL/)
})

test('host policy exceptions fail closed through the SDK hook and never execute the tool', async (t) => {
  let executions = 0
  const h = harness({ tools: [tool('host_tool', async () => { executions++; return { content: [], details: {} } })] })
  const high = await h.create({ hostBeforeTool: async () => { throw new Error('HOST POLICY UNAVAILABLE') } })
  t.after(() => high.dispose())
  h.faux.setResponses([
    response([fauxToolCall('host_tool', { value: 'fail' })], { stopReason: 'toolUse' }),
    response('failure respected'),
  ])
  await high.prompt('guarded operation')
  assert.equal(executions, 0)
  assert.ok(JSON.stringify(high.messages).includes('HOST POLICY UNAVAILABLE'))
})

test('prepared genuine ModelRuntime permits synchronous construction plus async ready binding', async (t) => {
  const h = harness()
  const modelRuntime = await createHighLevelModelRuntime()
  const high = new HighLevelSession({ agent: h.agent, cwd, modelRuntime, tools: [], settings: { compaction: { enabled: false } } })
  high.registerHostModels([h.agent.state.model])
  t.after(() => high.dispose())
  assert.ok(high.sdk instanceof AgentSession)
  assert.ok(high.ready instanceof Promise)
  await high.ready
  h.faux.setResponses([response('sync construction works')])
  await high.prompt('hello')
  assert.equal(high.sdk.getLastAssistantText(), 'sync construction works')
})
