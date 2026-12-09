import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { Agent, type AgentTool, type StreamFn } from '@earendil-works/pi-agent-core'
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai'
import { AgentSession, VERSION } from '@earendil-works/pi-coding-agent'
import { createHighLevelSession, type HighLevelSession } from './highLevelSession'
import { createPiSessionStore, persistPiBranch, PI_SESSION_BACKEND, type PiSessionHandle } from '../main/piSessionStore'

export interface HighLevelSelfTestResult {
  ok: boolean
  backend: typeof PI_SESSION_BACKEND
  sdkVersion: string
  requests: number
  toolExecutions: number
  realModelRequests: 0
  error?: string
}

/** Offline installed-asset smoke. Only a newly created temporary child of dataRoot is written or removed. */
export async function runHighLevelSelfTest(dataRoot: string): Promise<HighLevelSelfTestResult> {
  const result: HighLevelSelfTestResult = {
    ok: false, backend: PI_SESSION_BACKEND, sdkVersion: VERSION,
    requests: 0, toolExecutions: 0, realModelRequests: 0,
  }
  let temporary: string | undefined
  const sessions = new Set<HighLevelSession>()
  const handles = new Set<PiSessionHandle>()
  const errors: string[] = []
  const describe = (error: unknown) => error instanceof Error ? error.message : String(error)
  try {
    assert.ok(typeof dataRoot === 'string' && path.isAbsolute(dataRoot), 'An explicit absolute data root is required')
    assert.ok((await fs.stat(dataRoot)).isDirectory(), 'Data root must be an existing directory')
    temporary = await fs.mkdtemp(path.join(dataRoot, '.pi-high-level-self-test-'))
    const cwd = path.join(temporary, 'workspace')
    await fs.mkdir(cwd)
    const store = createPiSessionStore({ dataDir: temporary })
    const faux = createFauxCore({
      provider: 'pi-high-level-self-test', api: 'pi-high-level-self-test',
      models: [{ id: 'local-smoke', contextWindow: 200000, maxTokens: 4096 }],
      tokensPerSecond: 1_000_000, tokenSize: { min: 256, max: 256 },
    })
    const contexts: string[] = []
    const streamFn: StreamFn = (model, context, options) => {
      assert.equal(model.provider, faux.getModel().provider)
      assert.equal(model.id, faux.getModel().id)
      assert.ok(faux.getPendingResponseCount() > 0, 'Unexpected model request beyond the local script')
      result.requests++
      contexts.push(JSON.stringify(context.messages))
      return faux.streamSimple(model, context, options)
    }
    const decisions: string[] = []
    const decision = (args: unknown): 'approve' | 'deny' => {
      assert.ok(args !== null && typeof args === 'object' && 'decision' in args)
      assert.ok(args.decision === 'approve' || args.decision === 'deny')
      return args.decision
    }
    const tool: AgentTool = {
      name: 'self_test_controlled', label: 'Self-test controlled tool', description: 'Local self-test receipt only',
      parameters: { type: 'object', properties: { decision: { type: 'string' } }, required: ['decision'], additionalProperties: false },
      execute: async (_id, args) => {
        assert.equal(decision(args), 'approve', 'Denied calls must never execute')
        result.toolExecutions++
        return { content: [{ type: 'text', text: 'SELF_TEST_APPROVED_RECEIPT' }], details: { local: true } }
      },
    }
    const attach = async (handle: PiSessionHandle): Promise<HighLevelSession> => handle.withWriter(async (manager) => {
      const high = await createHighLevelSession({
        agent: new Agent({ initialState: { model: faux.getModel(), tools: [tool], systemPrompt: 'Offline high-level smoke only' }, streamFn }),
        sessionManager: manager, cwd, tools: [tool], systemPrompt: 'Offline high-level smoke only',
        settings: { compaction: { enabled: false }, retry: { enabled: false } },
        hostBeforeTool: async ({ toolCall, args }) => {
          assert.equal(toolCall.name, tool.name)
          const requested = decision(args)
          decisions.push(requested)
          if (requested === 'deny') return { block: true, terminate: true, reason: 'SELF_TEST_DENIED' }
          return undefined
        },
      })
      sessions.add(high)
      assert.ok(high.sdk instanceof AgentSession)
      assert.equal(high.manager, manager)
      assert.equal(manager.getSessionFile(), handle.sessionFile)
      return high
    })
    const remember = (handle: PiSessionHandle | null): PiSessionHandle => {
      assert.ok(handle, 'Persisted self-test session is missing')
      handles.add(handle)
      return handle
    }
    const retire = (high: HighLevelSession, handle: PiSessionHandle) => {
      high.dispose(); sessions.delete(high)
      handle.close(); handles.delete(handle)
    }
    const prompt = async (handle: PiSessionHandle, high: HighLevelSession, text: string) => {
      await handle.withWriter(() => high.prompt(text))
      assert.equal(high.isIdle, true)
      assert.equal(faux.getPendingResponseCount(), 0, 'Local scripted responses were not consumed')
    }
    const source = remember(await store.create('source', cwd))
    const high = await attach(source)
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall(tool.name, { decision: 'approve' }, { id: 'self-test-allow' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('SELF_TEST_FIRST_ANSWER'),
    ])
    await prompt(source, high, 'SELF_TEST_APPROVE_QUESTION')
    const approved = high.messages.find((message) => message.role === 'toolResult' && message.toolCallId === 'self-test-allow')
    assert.ok(approved?.role === 'toolResult' && !approved.isError)
    assert.match(JSON.stringify(approved.content), /SELF_TEST_APPROVED_RECEIPT/)
    const firstAnswer = [...source.manager.getBranch()].reverse().find((entry) => entry.type === 'message' && entry.message.role === 'assistant')
    assert.ok(firstAnswer)
    faux.setResponses([fauxAssistantMessage(fauxToolCall(tool.name, { decision: 'deny' }, { id: 'self-test-deny' }), { stopReason: 'toolUse' })])
    await prompt(source, high, 'SELF_TEST_DENY_QUESTION')
    const denied = high.messages.find((message) => message.role === 'toolResult' && message.toolCallId === 'self-test-deny')
    assert.ok(denied?.role === 'toolResult' && denied.isError)
    assert.match(JSON.stringify(denied.content), /SELF_TEST_DENIED/)
    assert.deepEqual(decisions, ['approve', 'deny'])
    assert.equal(result.toolExecutions, 1)
    // Compare the persisted JSON shape: SDK memory may contain optional undefined fields.
    const history = source.readActiveMessages()
    const disk = await fs.readFile(source.sessionFile, 'utf8')
    retire(high, source)

    const reopened = remember(await store.open('source'))
    assert.deepEqual(reopened.readActiveMessages(), history)
    const resumed = await attach(reopened)
    assert.deepEqual(resumed.messages, history)
    assert.equal(await fs.readFile(reopened.sessionFile, 'utf8'), disk)
    faux.setResponses([fauxAssistantMessage('SELF_TEST_RESUMED_ANSWER')])
    await prompt(reopened, resumed, 'SELF_TEST_RESUME_QUESTION')
    assert.match(contexts.at(-1)!, /SELF_TEST_FIRST_ANSWER/)
    assert.match(contexts.at(-1)!, /SELF_TEST_DENIED/)
    await reopened.withWriter(async (manager) => {
      const branch = await resumed.branch(firstAnswer.id, { summarize: false })
      assert.equal(branch.cancelled, false)
      persistPiBranch(manager, manager.getLeafId())
      resumed.rebuildContext()
    })
    assert.ok(reopened.manager.getEntry(firstAnswer.id))
    assert.ok(!JSON.stringify(resumed.messages).includes('SELF_TEST_DENY_QUESTION'))
    faux.setResponses([fauxAssistantMessage('SELF_TEST_BRANCH_ANSWER')])
    await prompt(reopened, resumed, 'SELF_TEST_BRANCH_QUESTION')
    assert.match(contexts.at(-1)!, /SELF_TEST_FIRST_ANSWER/)
    assert.doesNotMatch(contexts.at(-1)!, /SELF_TEST_DENY_QUESTION|SELF_TEST_RESUME_QUESTION/)
    assert.ok((await fs.readFile(reopened.sessionFile, 'utf8')).startsWith(disk), 'Branch must retain abandoned disk history')
    const branchHistory = reopened.readActiveMessages()
    const sourceBytes = await fs.readFile(reopened.sessionFile, 'utf8')
    const fork = remember(await reopened.fork({ sid: 'fork' }))
    assert.notEqual(fork.manager.getSessionId(), reopened.manager.getSessionId())
    assert.notEqual(fork.sessionFile, reopened.sessionFile)
    assert.deepEqual(fork.readActiveMessages(), branchHistory)
    const forkHigh = await attach(fork)
    faux.setResponses([fauxAssistantMessage('SELF_TEST_FORK_ANSWER')])
    await prompt(fork, forkHigh, 'SELF_TEST_FORK_QUESTION')
    assert.match(contexts.at(-1)!, /SELF_TEST_BRANCH_ANSWER/)
    assert.doesNotMatch(contexts.at(-1)!, /SELF_TEST_DENY_QUESTION|SELF_TEST_RESUME_QUESTION/)
    assert.equal(await fs.readFile(reopened.sessionFile, 'utf8'), sourceBytes)
    const forkHistory = fork.readActiveMessages()
    retire(forkHigh, fork)
    retire(resumed, reopened)
    assert.deepEqual(remember(await store.open('source')).readActiveMessages(), branchHistory)
    assert.deepEqual(remember(await store.open('fork')).readActiveMessages(), forkHistory)
    assert.equal(result.requests, 6)
    assert.equal(result.requests, faux.state.callCount)
    assert.equal(result.toolExecutions, 1)
  } catch (error) { errors.push(describe(error)) }
  finally {
    for (const high of sessions) {
      try { high.dispose() } catch (error) { errors.push(`dispose: ${describe(error)}`) }
    }
    for (const handle of handles) {
      try { handle.close() } catch (error) { errors.push(`close: ${describe(error)}`) }
    }
    if (temporary) {
      try { await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }) }
      catch (error) { errors.push(`cleanup: ${describe(error)}`) }
    }
  }
  result.ok = errors.length === 0
  if (errors.length) result.error = errors.join('; ')
  return result
}
