// Optional real SDK probe. Ordinary suites explicitly skip it; use scripts/f01-pi-adapter-probe.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { syncBuiltinESMExports } from 'node:module'
import net from 'node:net'
import tls from 'node:tls'
import http from 'node:http'
import https from 'node:https'
import childProcess from 'node:child_process'
import { installFakeModel, until, seenText, FAKE_MODEL } from './helpers/fakeModel.mjs'

const sdkDir = process.env.F01_SDK_DIR
const toolName = 'f01_write'
const marker = 'F01-APPROVED-ONCE-7391'
const switched = { ...FAKE_MODEL, id: 'f01-switched-model' }
const parameters = { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false }
const step = (value) => ({ ...value, usage: { input: 120, output: 40, totalTokens: 160, cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 } } })
const text = (messages) => JSON.stringify(messages)

function denyExternalIO() {
  const originals = []
  const blocked = []
  const replace = (object, key) => {
    originals.push([object, key, object[key]])
    object[key] = () => { blocked.push(key); throw new Error(`F01 prohibits network/subprocess: ${key}`) }
  }
  replace(globalThis, 'fetch')
  replace(net.Socket.prototype, 'connect')
  for (const [object, keys] of [[net, ['connect', 'createConnection']], [tls, ['connect']], [http, ['request', 'get']], [https, ['request', 'get']], [childProcess, ['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync', 'fork']]]) for (const key of keys) replace(object, key)
  syncBuiltinESMExports()
  return { blocked, restore() { for (const [object, key, original] of originals.reverse()) object[key] = original; syncBuiltinESMExports() } }
}

async function runSameTask(harness, fake) {
  fake.queue = [step({ text: 'ready for isolated task' })]
  await harness.prompt('Prepare isolated F01 task')
  fake.queue = [step({ toolCalls: [{ name: toolName, args: { path: 'approved.txt', content: marker } }] }), step({ text: 'approved write complete' })]
  await harness.prompt('Write approved file')
  assert.equal(await fs.readFile(path.join(harness.workspace, 'approved.txt'), 'utf8'), marker)
  assert.equal(harness.approvals[0].args.content, marker)
  harness.allow = false
  fake.queue = [step({ toolCalls: [{ name: toolName, args: { path: 'denied.txt', content: 'MUST-NOT-WRITE' } }] }), step({ text: 'denied write handled' })]
  await harness.prompt('Reject this write')
  await assert.rejects(fs.stat(path.join(harness.workspace, 'denied.txt')), { code: 'ENOENT' })
  assert.ok(harness.messages().some((m) => m.role === 'toolResult' && m.isError), 'denial must be visible to the next model request')
  harness.allow = true
  fake.queue = [step({ chunks: ['before-stop', '-late-should-not-complete'], delayMs: 100 })]
  const running = harness.prompt('Stop and resume the same task')
  await until(() => harness.deltas.some((delta) => delta.includes('before-stop')), { label: `${harness.kind} streaming delta` })
  await harness.abort()
  await running
  assert.equal(harness.messages().findLast((m) => m.role === 'assistant').stopReason, 'aborted')
  assert.ok(!harness.deltas.join('').includes('late-should-not-complete'))
  const saved = await harness.restore()
  assert.match(text(harness.messages()), new RegExp(marker))
  await harness.setModel(switched)
  fake.queue = [step({ text: 'resumed without repeating approved write' })]
  await harness.resume()
  assert.equal(harness.modelIds.at(-1), switched.id)
  assert.match(seenText(fake.requests.at(-1)), new RegExp(marker))
  assert.equal(harness.executions.length, 1, 'restore must not replay an approved side effect')
  assert.equal(harness.approvals.length, 2)
  assert.deepEqual(harness.approvals.map((a) => a.allowed), [true, false])
  assert.equal(fake.requests.length, 7, 'one send, two tool pairs, one stopped request, one continuation')
  assert.equal(fake.queue.length, 0)
  assert.ok(harness.toolStarts.length >= 2)
  assert.ok(harness.toolEnds.length >= 2)
  assert.equal(harness.terminals.length, 5, 'each accepted prompt/continuation has one terminal UI callback')
  assert.equal(harness.terminals.filter((event) => event.aborted).length, 1)
  const usage = await harness.usage()
  assert.equal(usage.input, 840)
  assert.equal(usage.output, 280)
  // fakeModel's abort event reports token usage but zero provider cost: six priced responses, one aborted response.
  assert.equal(Math.round(usage.providerCost * 100), 12)
  return { requests: fake.requests.length, approvalDecisions: harness.approvals.map((a) => a.allowed), sideEffects: harness.executions.length, model: harness.modelIds.at(-1), stopReason: 'aborted', usage, restored: saved, ui: { deltas: harness.deltas.length, toolStarts: harness.toolStarts.length, toolEnds: harness.toolEnds.length, terminals: harness.terminals.length, aborted: harness.terminals.filter((event) => event.aborted).length } }
}

test('F-01 real core/ChatSession versus real coding-agent 1.7.0 vertical adapter', { timeout: 60000, skip: !sdkDir && 'No isolated SDK supplied; run node scripts/f01-pi-adapter-probe.mjs (high-level NOT tested by this skip)' }, async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'f01-vertical-'))
  const oldEnv = { ...process.env }
  for (const key of Object.keys(process.env)) if (/API_KEY|TOKEN|SECRET|PASSWORD|^PI_|^ANTHROPIC_|^OPENAI_|^AZURE_|^GOOGLE_|^AWS_/i.test(key)) delete process.env[key]
  Object.assign(process.env, { HOME: path.join(base, 'home'), USERPROFILE: path.join(base, 'home'), APPDATA: path.join(base, 'appdata'), LOCALAPPDATA: path.join(base, 'localappdata'), PI_CODING_AGENT_DIR: path.join(base, 'pi'), XUESHU_DATA_ROOT: path.join(base, 'host-data'), XUESHU_DATA_DIR: path.join(base, 'host-data') })
  const io = denyExternalIO()
  const sessions = new Set()
  t.after(async () => {
    for (const session of sessions) { await session.abort(); await session.waitForIdle(); if (session.runPersistChain) await session.runPersistChain; session.dispose?.() }
    io.restore()
    for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key]
    Object.assign(process.env, oldEnv)
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const fake = await installFakeModel()
  const originalStream = fake.stream
  const { ChatSession } = await import('../src/engine/session.ts')
  const { DEFAULT_CONFIG, dataDir } = await import('../src/main/config.ts')
  const store = await import('../src/main/store.ts')
  const { readUsageSummary } = await import('../src/pi/ledger.ts')
  const sdkRoot = path.join(sdkDir, 'node_modules', '@earendil-works', 'pi-coding-agent')
  const sdkPackage = JSON.parse(await fs.readFile(path.join(sdkRoot, 'package.json'), 'utf8'))
  assert.equal(sdkPackage.version, '1.7.0')
  const sdkImport = (file) => import(pathToFileURL(path.join(sdkRoot, 'dist', file)).href)
  // These modules are the real downloaded SDK, not a local imitation of AgentSession/SessionManager.
  const { createAgentSession } = await sdkImport('core/sdk.js')
  const { AgentSession } = await sdkImport('core/agent-session.js')
  const { Agent: SdkAgent } = await import(pathToFileURL(path.join(sdkDir, 'node_modules', '@earendil-works', 'pi-agent-core', 'dist', 'index.js')).href)
  const { SessionManager } = await sdkImport('core/session-manager.js')
  const { SettingsManager } = await sdkImport('core/settings-manager.js')
  const { createExtensionRuntime, loadExtensionFromFactory } = await sdkImport('core/extensions/loader.js')
  const { createEventBus } = await sdkImport('core/event-bus.js')
  const facts = {}
  const versions = {}
  for (const name of ['pi-agent-core', 'pi-ai', 'pi-coding-agent']) {
    const metadata = JSON.parse(await fs.readFile(path.join(sdkDir, 'node_modules', '@earendil-works', name, 'package.json'), 'utf8'))
    assert.equal(metadata.version, '1.7.0')
    versions[name] = metadata.version
  }
  const projectCore = JSON.parse(await fs.readFile(new URL('../node_modules/@earendil-works/pi-agent-core/package.json', import.meta.url), 'utf8'))
  assert.equal(projectCore.version, '1.7.0')
  versions.projectCore = projectCore.version

  function common(kind) {
    const h = { kind, workspace: path.join(base, kind), approvals: [], executions: [], deltas: [], toolStarts: [], toolEnds: [], terminals: [], modelIds: [], allow: true }
    h.stream = (model, context, options) => { h.modelIds.push(model.id); return originalStream(model, context, options) }
    h.tool = { name: toolName, label: 'F01 isolated write', description: 'Write only an approved file in the F01 temporary workspace', parameters, replay: 'unsafe', execute: async (_id, args, signal) => {
      assert.equal(signal?.aborted ?? false, false)
      assert.ok(['approved.txt', 'denied.txt'].includes(args.path))
      h.executions.push(structuredClone(args))
      await fs.writeFile(path.join(h.workspace, args.path), args.content)
      return { content: [{ type: 'text', text: args.content }], details: { path: args.path } }
    } }
    return h
  }

  await t.test('retained core executes the same task through production ChatSession + host Store/TaskRun/usage', async () => {
    const h = common('core')
    await fs.mkdir(h.workspace)
    fake.requests = []
    fake.stream = h.stream
    const cfg = { ...DEFAULT_CONFIG, permission: 'confirm', workspace: { roots: [h.workspace], defaultRoot: h.workspace }, runtime: { ...DEFAULT_CONFIG.runtime, telemetry: false, tokenBudget: 100000, maxTurns: 100 } }
    const sid = 'f01-core-authority'
    let session
    const callbacks = {
      onDelta: (delta) => h.deltas.push(delta),
      onToolStart: (event) => h.toolStarts.push(structuredClone(event)),
      onToolEnd: (event) => h.toolEnds.push(structuredClone(event)),
      onDone: (event) => h.terminals.push({ aborted: event.finishReason === 'abort' }),
      onConfirm: async (event) => { h.approvals.push({ ...structuredClone(event), allowed: h.allow }); return h.allow },
      onTranscript: async (messages) => store.writeSession({ id: sid, title: 'F01', project: '', projectId: '', workspaceDir: h.workspace, pinned: false, archived: false, createdAt: 1, updatedAt: Date.now(), lastMessageAt: Date.now(), messageCount: messages.length, messages, ui: [], runtimeState: session.captureRuntimeState() })
    }
    const make = (messages = []) => { const s = new ChatSession(cfg, callbacks, () => {}, messages, [h.workspace], sid, [h.tool]); sessions.add(s); return s }
    session = make()
    Object.assign(h, {
      prompt: (message) => session.prompt(message), abort: () => session.abort(), messages: () => session.messages,
      setModel: (model) => session.setModel(model), resume: () => session.continueRun(),
      restore: async () => {
        await session.waitForIdle(); await session.runPersistChain
        const saved = await store.readSession(sid)
        assert.match(text(saved.messages), new RegExp(marker))
        const taskId = session.currentRun.id
        session = make(saved.messages)
        session.adoptRuntimeState(saved.runtimeState)
        await session.restoreTaskRun()
        assert.equal(session.currentRun.id, taskId)
        return { authority: 'host Store transcript + host TaskRun', taskRunPreserved: true }
      },
      usage: async () => {
        await session.runPersistChain
        await until(async () => (await readUsageSummary()).total.calls === 7, { label: 'host ledger writes' })
        const summary = await readUsageSummary()
        const rows = (await fs.readFile(path.join(dataDir(), 'pi', 'costs.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
        assert.equal(new Set(rows.map((row) => row.requestId)).size, 7)
        assert.equal(rows.filter((row) => row.model === switched.id).length, 1)
        return { input: summary.total.input, output: summary.total.output, calls: summary.total.calls, providerCost: rows.reduce((n, row) => n + (row.costFromProvider ?? 0), 0), authority: 'host request ledger; local estimated cost remains separate' }
      }
    })
    facts.core = await runSameTask(h, fake)
    assert.equal((await fs.readdir(h.workspace)).join(','), 'approved.txt')
    await assert.rejects(fs.stat(path.join(base, 'sdk-sessions')), { code: 'ENOENT' })
    facts.core.noSdkTranscriptStore = true
  })

  await t.test('coding-agent executes through createAgentSession + real SessionManager and inline approval extension', async () => {
    const h = common('coding-agent')
    await fs.mkdir(h.workspace)
    fake.requests = []
    // Only the provider runtime is a substitute: no ModelRuntime.create(), no auth.json/models.json reads.
    const modelRuntime = {
      streamSimple: h.stream,
      hasConfiguredAuth: () => true, checkAuth: async () => ({ type: 'api_key' }),
      isUsingOAuth: () => false, isUsingSubscription: () => false,
      getModel: (_provider, id) => [FAKE_MODEL, switched].find((model) => model.id === id),
      getPhysicalModel: (_provider, id) => [FAKE_MODEL, switched].find((model) => model.id === id),
      getModels: () => [FAKE_MODEL, switched], getAvailableSnapshot: () => [FAKE_MODEL, switched],
      getError: () => undefined
    }
    const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: 'off' })
    let session, manager
    const eventErrors = []
    const sessionDir = path.join(base, 'sdk-sessions')
    async function make(existing) {
      const runtime = createExtensionRuntime()
      const eventBus = createEventBus()
      const approval = await loadExtensionFromFactory((api) => {
        api.on('tool_call', async (event) => {
          h.approvals.push({ name: event.toolName, args: structuredClone(event.input), allowed: h.allow })
          if (!h.allow) return { block: true, reason: 'F01 host approval denied' }
        })
      }, h.workspace, eventBus, runtime, '<f01-trusted-inline-approval>')
      // Explicit loader: never discover workspace/user extensions, skills, prompts, packages or configuration.
      const loader = {
        getExtensions: () => ({ extensions: [approval], errors: [], warnings: [], runtime }),
        getSkills: () => ({ skills: [], diagnostics: [] }), getPrompts: () => ({ prompts: [], diagnostics: [] }),
        getThemes: () => ({ themes: [], diagnostics: [] }), getAgentsFiles: () => ({ agentsFiles: [] }),
        getSystemPrompt: () => 'F01 isolated task. Follow host approval decisions.', getSystemPromptSource: () => undefined,
        getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [], extendResources() {}, async reload() {}
      }
      if (!existing) {
        // Execute the constructor ownership contrast, rather than infer it from .d.ts/docs.
        const retainedHostHook = async () => ({ block: true, reason: 'host hook' })
        const candidate = new SdkAgent({ initialState: { model: FAKE_MODEL }, streamFn: h.stream, beforeToolCall: retainedHostHook })
        assert.equal(candidate.beforeToolCall, retainedHostHook)
        const ownershipProbe = new AgentSession({ agent: candidate, sessionManager: SessionManager.inMemory(h.workspace), settingsManager: settings, cwd: h.workspace, resourceLoader: loader, modelRuntime, baseToolsOverride: {}, initialActiveToolNames: [] })
        assert.notEqual(candidate.beforeToolCall, retainedHostHook, 'AgentSession replaces a preinstalled host approval hook')
        ownershipProbe.dispose()
      }
      manager = existing ?? SessionManager.create(h.workspace, sessionDir)
      const result = await createAgentSession({ cwd: h.workspace, agentDir: path.join(base, 'pi'), modelRuntime, model: existing ? undefined : FAKE_MODEL, thinkingLevel: 'off', sessionManager: manager, settingsManager: settings, resourceLoader: loader, noTools: 'builtin', tools: [toolName], customTools: [h.tool] })
      session = result.session
      assert.equal(session.constructor.name, 'AgentSession')
      assert.equal(session.sessionManager, manager)
      assert.deepEqual(session.getActiveToolNames(), [toolName])
      session.subscribe((event) => {
        if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') h.deltas.push(event.assistantMessageEvent.delta)
        if (event.type === 'tool_execution_start') h.toolStarts.push({ name: event.toolName, args: structuredClone(event.args) })
        if (event.type === 'tool_execution_end') h.toolEnds.push({ name: event.toolName, isError: event.isError })
        if (event.type === 'agent_settled') h.terminals.push({ aborted: event.aborted })
      })
      await session.bindExtensions({ onError: (event) => eventErrors.push(event) })
      sessions.add(session)
      assert.equal(result.modelFallbackMessage, undefined)
    }
    await make()
    // Actual constructor ownership check: wrapping core's hook is not a supported retained-host hook boundary.
    // The production SDK already owns agent.beforeToolCall; host permission must be the tool_call extension above.
    const sdkHook = session.agent.beforeToolCall
    assert.equal(typeof sdkHook, 'function')
    Object.assign(h, {
      prompt: (message) => session.prompt(message), abort: () => session.abort(), messages: () => session.messages,
      setModel: (model) => session.setModel(model), resume: () => session.prompt('Continue the stopped F01 task; do not repeat completed writes'),
      restore: async () => {
        const file = manager.getSessionFile()
        const raw = await fs.readFile(file, 'utf8')
        assert.match(raw, new RegExp(marker))
        const count = manager.getEntries().length
        session.agent.state.messages.push({ role: 'user', content: 'STATE-ONLY-NOT-DURABLE-7391', timestamp: Date.now() })
        assert.equal(manager.getEntries().length, count)
        assert.equal(await fs.readFile(file, 'utf8'), raw)
        const reopened = SessionManager.open(file, sessionDir)
        assert.doesNotMatch(text(reopened.buildSessionContext().messages), /STATE-ONLY-NOT-DURABLE-7391/)
        session.dispose()
        await make(reopened)
        assert.doesNotMatch(text(session.messages), /STATE-ONLY-NOT-DURABLE-7391/)
        return { authority: 'SessionManager JSONL tree/projection, not agent.state.messages', reopenedFromDisk: true, directStateMutationNotDurable: true, resume: 'explicit session.prompt continuation (not host continueRun)' }
      },
      usage: async () => {
        const stats = session.getSessionStats()
        assert.equal(manager.buildSessionContext().model.modelId, switched.id)
        const reopened = SessionManager.open(manager.getSessionFile(), sessionDir)
        assert.equal(reopened.buildSessionContext().model.modelId, switched.id)
        assert.equal(reopened.getEntries().filter((entry) => entry.type === 'message' && entry.message.role === 'assistant').length, 7)
        assert.equal(eventErrors.length, 0, JSON.stringify(eventErrors))
        return { input: stats.tokens.input, output: stats.tokens.output, calls: stats.assistantMessages, providerCost: stats.cost, authority: 'SessionManager entries/getSessionStats; must not add again to host ledger' }
      }
    })
    facts.codingAgent = await runSameTask(h, fake)
    assert.equal((await fs.readdir(h.workspace)).join(','), 'approved.txt')
    assert.equal(settings.getDefaultModel(), undefined, 'session-only model switch must not rewrite global defaults')
    facts.codingAgent.hostBeforeToolCallReplacedBySdkConstructor = true
    facts.codingAgent.approvalBoundary = 'trusted tool_call extension; SDK installs/owns core beforeToolCall'
    facts.codingAgent.taskRunBoundary = 'no host TaskRun integration in SDK probe; requires explicit custom entries or host projection, not a second transcript writer'
  })

  assert.ok(facts.core && facts.codingAgent, 'both actual vertical paths must complete')
  assert.deepEqual(io.blocked, [], 'no network or subprocess should even be attempted')
  assert.equal((await readUsageSummary()).total.calls, 7, 'SDK statistics must not create duplicate host ledger charges')
  const result = {
    highLevelExecuted: true, decision: 'not-adopted', scope: 'coding-agent AgentSession/SessionManager not adopted in production; real isolated 1.7.0 execution succeeded',
    decisionReasons: ['AgentSession replaces the existing core approval hook; a trusted SDK extension must bridge host policy instead of retaining the hook unchanged.', 'SDK requests/restore are projected from SessionManager; direct agent.state history changes are not durable, so dual host/SDK transcript writers are invalid.', 'SDK session stats and lifecycle do not replace host request-ID usage ledger, TaskRun recovery, budget and domain services; replacing them needs a separate authority migration.'],
    versions, facts,
    mapping: {
      send: 'ChatSession.prompt versus AgentSession.prompt', tools: 'host AgentTool + real core execution versus SDK customTools',
      stop: 'ChatSession.abort/waitForIdle versus awaited AgentSession.abort',
      restore: 'host Store/runtimeState/TaskRun/continueRun versus SessionManager.open/createAgentSession/explicit prompt',
      model: 'ChatSession.setModel versus awaited SDK setModel with transcript model_change and auth substitute',
      approval: 'production immutable host beforeToolCall/onConfirm versus trusted inline tool_call extension',
      ui: 'onDelta/onToolStart/onToolEnd/onDone versus subscribe message_update/tool_execution_*/agent_settled',
      usage: 'host request-ID ledger + separate estimated/provider costs versus SDK all-entry stats; choose one billing writer',
      persistence: 'retain host Store transcript authority; a future SDK migration must make SessionManager sole tree/context authority and convert host stores to projections'
    },
    alternativeBoundary: { retain: ['pi-agent-core 1.7.0', 'ChatSession host permission/tool execution', 'host Store/TaskRun/usage authorities'], B: 'Host owns summaries, source ranges, context recovery and branches until an explicit transactional tree migration; do not mutate agent.state.messages expecting SDK persistence.', C: 'Additive metadata-first skill/template loader; no automatic DefaultResourceLoader discovery, JS extension execution or package installation.' },
    isolation: { realModels: false, realAccounts: false, providerRuntime: 'substitute only', resources: 'explicit empty loader plus trusted inline approval', networkAndSubprocessAttempts: io.blocked, mainDependencyChanges: false },
    limitations: ['No full SDK replacement or UI deployment performed.', 'No real provider/auth/network compatibility claim.', 'No SDK compaction/fork/DefaultResourceLoader execution claim; B/C boundaries are decisions, not tested feature completion.', 'Existing v11/end-to-end regressions are outside this isolated probe; run existing targeted tests separately.']
  }
  if (process.env.F01_PROBE_RESULT) await fs.writeFile(process.env.F01_PROBE_RESULT, `${JSON.stringify(result, null, 2)}\n`)
  t.diagnostic(`F01 decision=${result.decision}; core requests=${facts.core.requests}; real SDK requests=${facts.codingAgent.requests}; single transcript authority required`)
})
