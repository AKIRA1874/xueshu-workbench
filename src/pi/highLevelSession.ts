import {
  AgentSession, SessionManager, SettingsManager, ModelRuntime,
  convertToLlm, createExtensionRuntime, createSyntheticSourceInfo,
  type AgentSessionEvent, type ResourceLoader, type Extension,
  type ToolCallEvent, type ToolResultEvent, type SessionEntry, type BeforeAgentStartEvent, type SessionBeforeCompactEvent, type SessionBeforeTreeEvent,
} from '@earendil-works/pi-coding-agent'
import {
  createProvider, createAssistantMessageEventStream, getCurrentSystemPrompt, InMemoryCredentialStore, InMemoryModelsStore,
  type Api, type Model, type Usage, type AssistantMessage,
} from '@earendil-works/pi-ai'
import {
  type Agent, type AgentTool, type AgentMessage, type StreamFn,
  type BeforeToolCallContext, type BeforeToolCallResult,
  type AfterToolCallContext, type AfterToolCallResult, type ThinkingLevel,
} from '@earendil-works/pi-agent-core'

import { prepareAcademicSummary, prepareAcademicTreeSummary, validateAcademicSummary, type AcademicSummary } from './academicSummary.ts'
import { estimateTokens } from './context.ts'
import type { SessionCompaction } from '../shared/sessionCompaction.ts'
import type { TaskResourceMessageBinding } from '../shared/taskResources.ts'

export interface SessionTreeNodeSnapshot {
  id: string
  parentId: string | null
  type: SessionEntry['type']
  timestamp: string
  label: string
  role?: string
  preview: string
  childrenIds: string[]
  isActive: boolean
  isCurrent: boolean
}
export interface SessionTreeSnapshot {
  sessionId: string
  leafId: string | null
  nodes: SessionTreeNodeSnapshot[]
}
export interface SessionTreeNavigationResult {
  cancelled: boolean
  aborted?: boolean
  editorText?: string
  summaryEntryId?: string
  leafId: string | null
  snapshot: SessionTreeSnapshot
}

/** Host-validated replay references; persisted on the SDK user entry, never model input. */
export interface PromptRequest {
  text: string
  images: string[]
  context?: string
}

export interface HighLevelUsage {
  source: 'assistant' | 'compaction' | 'branchSummary' | 'usage'
  usage: Usage
  provider: string
  model: string
  entryId?: string
}
export interface HighLevelSessionOptions {
  agent: Agent
  cwd: string
  sessionId?: string
  /** Reserved for explicit host storage integration. Never enables persistence implicitly. */
  dataDir?: string
  sessionManager?: SessionManager
  /** Alias for callers already holding a store handle. */
  manager?: SessionManager
  resourceLoader?: ResourceLoader
  systemPrompt?: string
  /** Append host-owned dynamic sections to the SDK's current resource-aware prompt for each run. */
  getSystemPrompt?: (base: string) => string
  tools?: AgentTool<any>[]
  streamFn?: StreamFn
  /** Enforce the host's extractive academic evidence contract for every SDK compaction path. */
  academicSummary?: boolean
  /** Inject an already prepared SDK runtime to allow synchronous construction. */
  modelRuntime?: ModelRuntime
  /** Extra host models exposed through the same host-owned stream transport. */
  getModels?: () => readonly Model<Api>[]
  settings?: Parameters<typeof SettingsManager.inMemory>[0]
  hostBeforeTool?: (context: BeforeToolCallContext, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined>
  hostAfterTool?: (context: AfterToolCallContext, signal?: AbortSignal) => Promise<AfterToolCallResult | undefined>
  onEvent?: (event: AgentSessionEvent) => void
  onCompaction?: (event: SessionCompaction) => void
  /** Fires only after SDK retries, auto compaction and before-settle extensions finish. */
  onSettled?: (event: Extract<AgentSessionEvent, { type: 'agent_settled' }>) => void | Promise<void>
  /** Finalized SDK history usage; request-level charging belongs in streamFn, including failed summary attempts. */
  onUsage?: (event: HighLevelUsage) => void | Promise<void>
  onError?: (error: Error) => void
}

/** Creates no credential/model files, scans no project resources, and contacts no catalog. */
export async function createHighLevelModelRuntime(): Promise<ModelRuntime> {
  return ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
    modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
  })
}

/** SDK resources with no discovery. Only a caller-supplied loader may add resources. */
function emptyResources(systemPrompt: string): ResourceLoader {
  const extensions = { extensions: [] as Extension[], errors: [], runtime: createExtensionRuntime() }
  return {
    getExtensions: () => extensions,
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [],
    extendResources: () => {}, reload: async () => {},
  }
}

/**
 * AgentSession owns running/settlement; SessionManager alone owns the history tree.
 * The supplied Agent remains the provider/tool runtime, never an alternative history store.
 */
export class HighLevelSession {
  readonly agent: Agent
  readonly sdk: AgentSession
  readonly manager: SessionManager
  readonly sessionManager: SessionManager
  readonly settingsManager: SettingsManager
  readonly ready: Promise<void>
  private readonly options: HighLevelSessionOptions
  private readonly baseTools: Record<string, AgentTool<any>> = Object.create(null)
  private readonly callbackTasks = new Set<Promise<void>>()
  private readonly callbackErrors: Error[] = []
  private readonly usageSeen = new Set<string>()
  private readonly toolContexts = new Map<string, BeforeToolCallContext>()
  private readonly unsubscribe: () => void
  private disposed = false
  private hostManagedModels = false
  private academicCompaction?: AcademicSummary
  private academicTreeSummary?: AcademicSummary
  private compaction?: SessionCompaction
  private compactionSequence = 0
  private manualCompactPending = false
  private manualCompactCancelled = false
  private summaryRetryAttempt = 0
  private requestPromptPending = false

  /** Public SDK lifecycle metadata only; retry scheduling remains entirely inside AgentSession. */
  get requestMetadata(): { purpose: 'conversation' | 'compaction' | 'branch-summary'; attempt: number } {
    if (this.academicTreeSummary) return { purpose: 'branch-summary', attempt: this.summaryRetryAttempt }
    if (this.sdk.isCompacting) return { purpose: 'compaction', attempt: this.summaryRetryAttempt }
    return { purpose: 'conversation', attempt: this.sdk.retryAttempt }
  }

  constructor(options: HighLevelSessionOptions & { modelRuntime: ModelRuntime }) {
    this.options = options
    this.agent = options.agent
    if (this.agent.state.isStreaming) throw new Error('Cannot attach AgentSession to an active Agent')
    this.manager = options.sessionManager ?? options.manager ?? SessionManager.inMemory(options.cwd, { id: options.sessionId })
    this.sessionManager = this.manager
    this.settingsManager = SettingsManager.inMemory(options.settings)
    // Pin production retries through the SDK's public configuration, preserving its finite defaults.
    this.settingsManager.applyOverrides({ retry: this.settingsManager.getRetrySettings() })
    const tools = options.tools ?? this.agent.state.tools
    for (const tool of tools) this.baseTools[tool.name] = tool
    const before = options.hostBeforeTool ?? this.agent.beforeToolCall
    const after = options.hostAfterTool ?? this.agent.afterToolCall
    if (options.streamFn) this.agent.streamFunction = options.streamFn
    if (options.academicSummary) this.installAcademicSummaryStream()
    this.agent.sessionId = this.manager.getSessionId()

    // SDK projection/summary messages must be lowered before the application's custom message converter.
    const hostConvert = this.agent.convertToLlm
    this.agent.convertToLlm = async (messages) => {
      const lowered = messages.flatMap((message): AgentMessage[] => {
        if (message.role === 'custom' && message.customType === 'host.continue') return []
        if (message.role === 'custom' || message.role === 'compactionSummary' || message.role === 'branchSummary' || message.role === 'bashExecution') {
          return convertToLlm([message])
        }
        if (message.role === 'user') {
          // UI provenance is JSONL metadata. Neither local paths nor duplicated context
          // may leak through host transports (including the remote proxy) on replay.
          const { request: _request, images: _images, ...input } = message as typeof message & { request?: unknown; images?: unknown }
          return [input]
        }
        return [message]
      })
      return hostConvert(lowered)
    }

    const bridge = this.createPolicyExtension(before, after)
    const baseLoader = options.resourceLoader ?? emptyResources(options.systemPrompt ?? this.currentSystemPrompt())
    // Preserve the resource owner's single extension runtime. No implicit loaders or default extensions.
    const loader: ResourceLoader = {
      getExtensions: () => { const base = baseLoader.getExtensions(); return { ...base, extensions: [...base.extensions.map((extension) => this.guardAcademicCompactionExtension(extension)), bridge] } },
      getSkills: () => baseLoader.getSkills(), getPrompts: () => baseLoader.getPrompts(),
      getThemes: () => baseLoader.getThemes(), getAgentsFiles: () => baseLoader.getAgentsFiles(),
      getSystemPrompt: () => options.systemPrompt ?? baseLoader.getSystemPrompt(),
      getSystemPromptSource: () => baseLoader.getSystemPromptSource(),
      getAppendSystemPrompt: () => baseLoader.getAppendSystemPrompt(),
      getAppendSystemPromptSources: () => baseLoader.getAppendSystemPromptSources(),
      extendResources: (paths) => baseLoader.extendResources(paths),
      reload: (reloadOptions) => baseLoader.reload(reloadOptions),
    }
    this.sdk = new AgentSession({
      agent: this.agent, cwd: options.cwd, sessionManager: this.manager,
      settingsManager: this.settingsManager, resourceLoader: loader, modelRuntime: options.modelRuntime,
      baseToolsOverride: this.baseTools, initialActiveToolNames: tools.map((tool) => tool.name),
    })
    this.rebuildContext()
    this.unsubscribe = this.sdk.subscribe((event) => this.handleEvent(event))
    this.ready = this.sdk.bindExtensions({
      mode: 'rpc',
      onError: (error) => this.reportError(new Error(`${error.event}: ${error.error}`)),
    })
  }

  get session(): AgentSession { return this.sdk }
  get modelRuntime(): ModelRuntime { return this.sdk.modelRuntime }
  get isIdle(): boolean { return this.sdk.isIdle }
  get messages(): readonly AgentMessage[] { return this.manager.buildSessionContext().messages }

  private currentSystemPrompt(): string {
    return getCurrentSystemPrompt(this.agent.state.messages.filter((message) => message.role === 'system'))
  }

  private guardAcademicCompactionExtension(extension: Extension): Extension {
    const before = extension.handlers.get('session_before_compact')
    const tree = extension.handlers.get('session_before_tree')
    if (!this.options.academicSummary || (!before?.length && !tree?.length)) return extension
    const handlers = new Map(extension.handlers)
    if (tree?.length) handlers.set('session_before_tree', tree.map((handler) => async (...args: unknown[]) => {
      const event = args[0] as SessionBeforeTreeEvent
      try {
        const expected = event.preparation.userWantsSummary ? prepareAcademicTreeSummary(event, this.manager) : undefined
        const boundary = JSON.stringify(event.preparation)
        const result = await handler(...args)
        if (JSON.stringify(event.preparation) !== boundary) throw new Error('Academic summary contract: custom tree hook changed SDK navigation boundary')
        if (expected && result && typeof result === 'object' && 'summary' in result && result.summary) {
          validateAcademicSummary((result.summary as { summary: string }).summary, expected)
        }
        return result
      } catch (error) {
        this.reportError(error instanceof Error ? error : new Error(String(error)))
        return { cancel: true }
      }
    }))
    if (before?.length) handlers.set('session_before_compact', before.map((handler) => async (...args: unknown[]) => {
      const event = args[0] as SessionBeforeCompactEvent
      const firstKeptEntryId = event.preparation.firstKeptEntryId
      const tokensBefore = event.preparation.tokensBefore
      const result = await handler(...args)
      if (result && typeof result === 'object' && 'compaction' in result && result.compaction) {
        try {
          const compaction = result.compaction as { summary: string; firstKeptEntryId: string; tokensBefore: number }
          if (compaction.firstKeptEntryId !== firstKeptEntryId || compaction.tokensBefore !== tokensBefore ||
            event.preparation.firstKeptEntryId !== firstKeptEntryId || event.preparation.tokensBefore !== tokensBefore) {
            throw new Error('Academic summary contract: custom compaction changed SDK retention boundary or token metadata')
          }
          validateAcademicSummary(compaction.summary, prepareAcademicSummary(event))
        } catch (error) {
          this.reportError(error instanceof Error ? error : new Error(String(error)))
          return { cancel: true }
        }
      }
      return result
    }))
    return { ...extension, handlers }
  }

  /** A transport guard, not a summarization loop: SDK routing, retries and lifecycle remain intact. */
  private installAcademicSummaryStream(): void {
    const stream = this.agent.streamFunction
    this.agent.streamFunction = (model, context, options) => {
      const expected = this.academicTreeSummary ?? this.academicCompaction
      if (!expected || !this.sdk.isCompacting) return stream(model, context, options)
      const output = createAssistantMessageEventStream()
      void (async () => {
        // The original host transport accounts for every attempt before we inspect its terminal reply.
        const source = await stream(model, { ...context, messages: [...context.messages,
          { role: 'user', content: expected.instructions, timestamp: Date.now() }] }, options)
        for await (const event of source) {
          if (event.type === 'done') {
            let message = event.message
            if (options?.signal?.aborted) {
              message = { ...message, content: [], stopReason: 'aborted', errorMessage: 'Academic summary cancelled' }
              output.push({ type: 'error', reason: 'aborted', error: message }); output.end(message)
              return
            }
            try {
              if (message.content.some((part) => part.type === 'toolCall')) throw new Error('Academic summary contract: tool calls are not summaries')
              validateAcademicSummary(message.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n'), expected)
            } catch (error) {
              message = { ...message, content: [], stopReason: 'error', errorMessage: String((error as Error).message ?? error) }
              output.push({ type: 'error', reason: 'error', error: message }); output.end(message)
              return
            }
            output.push(event); output.end(message)
            return
          }
          output.push(event)
          if (event.type === 'error') { output.end(event.error); return }
        }
        throw new Error('Academic summary contract: summary stream ended without a terminal reply')
      })().catch((error: unknown) => {
        const message: AssistantMessage = {
          role: 'assistant', api: model.api, provider: model.provider, model: model.id, content: [],
          timestamp: Date.now(), stopReason: 'error', errorMessage: String(error),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        }
        output.push({ type: 'error', reason: 'error', error: message }); output.end(message)
      })
      return output
    }
  }

  private createPolicyExtension(before: HighLevelSessionOptions['hostBeforeTool'], after: HighLevelSessionOptions['hostAfterTool']): Extension {
    const extensionPath = '<inline:host-tool-policy>'
    const handlers: Extension['handlers'] = new Map()
    if (this.options.academicSummary) handlers.set('session_before_compact', [async (...args: unknown[]) => {
      const event = args[0] as SessionBeforeCompactEvent
      if (event.signal.aborted || (event.reason === 'manual' && this.manualCompactCancelled)) return { cancel: true }
      try {
        this.academicCompaction = prepareAcademicSummary(event)
      } catch (error) {
        this.academicCompaction = undefined
        this.reportError(error instanceof Error ? error : new Error(String(error)))
        // SDK extension exceptions are swallowed. Explicit cancellation prevents unsafe default fallback.
        return { cancel: true }
      }
      return undefined
    }])
    if (this.options.academicSummary) handlers.set('session_before_tree', [async (...args: unknown[]) => {
      const event = args[0] as SessionBeforeTreeEvent
      if (event.signal.aborted) return { cancel: true }
      try {
        this.academicTreeSummary = event.preparation.userWantsSummary
          ? prepareAcademicTreeSummary(event, this.manager) : undefined
        // SDK's empty-content shortcut skips its stream. Keep that path extractive as well.
        if (this.academicTreeSummary && event.preparation.entriesToSummarize.length &&
          event.preparation.entriesToSummarize.every((entry) => !['message', 'custom_message', 'compaction', 'branch_summary'].includes(entry.type))) {
          return { summary: { summary: JSON.stringify({ contract: this.academicTreeSummary.contract, narrative: [] }) } }
        }
      } catch (error) {
        this.academicTreeSummary = undefined
        this.reportError(error instanceof Error ? error : new Error(String(error)))
        return { cancel: true }
      }
      return undefined
    }])
    if (this.options.getSystemPrompt) handlers.set('before_agent_start', [async (...args: unknown[]) => {
      const event = args[0] as BeforeAgentStartEvent
      return { systemPrompt: this.options.getSystemPrompt!(event.systemPrompt) }
    }])
    if (before) handlers.set('tool_call', [async (...args: unknown[]) => {
      const event = args[0] as ToolCallEvent
      const context = this.toolContext(event)
      return before(context, this.agent.signal)
    }])
    if (after) handlers.set('tool_result', [async (...args: unknown[]) => {
      const event = args[0] as ToolResultEvent
      const result = await after({
        ...this.toolContext(event),
        result: { content: event.content, details: event.details, structuredContent: event.structuredContent, usage: event.usage },
        isError: event.isError,
      }, this.agent.signal)
      // 1.7.0's public tool_result extension contract cannot carry the core-only terminate override.
      if (result?.terminate !== undefined) throw new Error('SDK tool_result does not support terminate; return termination from hostBeforeTool or finishTurn')
      return result
    }])
    return {
      path: extensionPath, resolvedPath: extensionPath,
      sourceInfo: createSyntheticSourceInfo(extensionPath, { source: 'host', scope: 'temporary', baseDir: this.options.cwd }),
      handlers, tools: new Map(), commands: new Map(), flags: new Map(), shortcuts: new Map(), messageRenderers: new Map(),
    }
  }

  private toolContext(event: ToolCallEvent | ToolResultEvent): BeforeToolCallContext {
    const messages = this.agent.state.messages
    const matches = (message: AgentMessage, id: string): message is AssistantMessage => message.role === 'assistant' && message.content.some((part) => part.type === 'toolCall' && part.id === id)
    const assistantMessage = [...messages].reverse().find((message): message is AssistantMessage =>
      matches(message, event.toolCallId) || (!!event.parentToolCallId && matches(message, event.parentToolCallId)))
      ?? (event.parentToolCallId ? this.toolContexts.get(event.parentToolCallId)?.assistantMessage : undefined)
    if (!assistantMessage) throw new Error(`No assistant message for tool call ${event.toolCallId}`)
    const originalCall = assistantMessage.content.find((part) => part.type === 'toolCall' && part.id === event.toolCallId)
    // SDK ctx.executeTool creates nested calls that have no top-level assistant content block.
    const toolCall = originalCall?.type === 'toolCall' ? originalCall : event.parentToolCallId ? {
      type: 'toolCall' as const, id: event.toolCallId, name: event.toolName, arguments: JSON.parse(JSON.stringify(event.input)),
    } : undefined
    if (!toolCall) throw new Error(`Missing tool call ${event.toolCallId}`)
    const context = { assistantMessage, toolCall, args: event.input, context: { messages, tools: this.agent.state.tools } }
    this.toolContexts.set(event.toolCallId, context)
    return context
  }

  private reportError(error: Error): void {
    if (!this.options.onError) { this.callbackErrors.push(error); return }
    try { this.options.onError(error) } catch (callbackError) {
      this.callbackErrors.push(callbackError instanceof Error ? callbackError : new Error(String(callbackError)))
    }
  }
  private callback(run: () => void | Promise<void>): void {
    try {
      const task = Promise.resolve(run()).catch((error: unknown) => this.reportError(error instanceof Error ? error : new Error(String(error))))
      this.callbackTasks.add(task)
      void task.finally(() => this.callbackTasks.delete(task))
    } catch (error) { this.reportError(error instanceof Error ? error : new Error(String(error))) }
  }
  private handleEvent(event: AgentSessionEvent): void {
    if (event.type === 'summarization_retry_scheduled') this.summaryRetryAttempt = event.attempt
    if (event.type === 'summarization_retry_finished' || event.type === 'compaction_start' || event.type === 'compaction_end') this.summaryRetryAttempt = 0
    if (event.type === 'compaction_start') {
      const branch = this.manager.getBranch()
      this.compaction = {
        id: `${this.manager.getSessionId()}:compact:${Date.now()}:${++this.compactionSequence}`,
        reason: event.reason, status: 'running', provider: this.agent.state.model.provider, model: this.agent.state.model.id,
        source: { leafId: this.manager.getLeafId(), firstEntryId: branch[0]?.id ?? null,
          lastEntryId: branch.at(-1)?.id ?? null, entryCount: branch.length },
        beforeTokens: estimateTokens(this.messages), tokensEstimated: true, requests: [],
      }
      const snapshot = structuredClone(this.compaction)
      this.callback(() => this.options.onCompaction?.(snapshot))
    }
    if (event.type === 'compaction_end') {
      if (this.compaction) {
        const entry = event.result ? [...this.manager.getBranch()].reverse().find((item) => item.type === 'compaction') : undefined
        const failure = event.errorMessage ?? this.callbackErrors.at(-1)?.message
        const snapshot: SessionCompaction = { ...this.compaction,
          status: failure ? 'failed' : event.aborted ? 'cancelled' : event.result ? 'succeeded' : 'failed',
          beforeTokens: event.result?.tokensBefore ?? this.compaction.beforeTokens,
          afterTokens: event.result?.estimatedTokensAfter ?? estimateTokens(this.messages),
          source: { ...this.compaction.source, ...(event.result ? { firstKeptEntryId: event.result.firstKeptEntryId } : {}) },
          ...(entry ? { summaryEntryId: entry.id } : {}), ...(failure ? { error: failure } : {}),
        }
        this.compaction = undefined
        this.callback(() => this.options.onCompaction?.(structuredClone(snapshot)))
      }
      this.academicCompaction = undefined
    }
    this.callback(() => this.options.onEvent?.(event))
    if (event.type === 'agent_settled') {
      this.toolContexts.clear()
      this.callback(() => this.options.onSettled?.(event))
    }
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      const message = event.message
      const entry = [...this.manager.getBranch()].reverse().find((item) => item.type === 'message' && item.message === message)
      this.emitUsage({ source: 'assistant', usage: message.usage, provider: message.provider, model: message.model, entryId: entry?.id }, entry?.id)
    }
    if (event.type === 'compaction_end' && event.result?.usage) {
      const entry = [...this.manager.getBranch()].reverse().find((item) => item.type === 'compaction')
      this.emitUsage({ source: 'compaction', usage: event.result.usage, provider: this.agent.state.model.provider, model: this.agent.state.model.id, entryId: entry?.id }, entry?.id)
    }
    if (event.type === 'entry_appended') this.entryUsage(event.entry)
  }
  private entryUsage(entry: SessionEntry): void {
    if (entry.type === 'branch_summary' && entry.usage) this.emitUsage({ source: 'branchSummary', usage: entry.usage, provider: this.agent.state.model.provider, model: this.agent.state.model.id, entryId: entry.id }, entry.id)
    if (entry.type === 'usage') this.emitUsage({ source: 'usage', usage: entry.usage, provider: entry.provider, model: entry.model, entryId: entry.id }, entry.id)
  }
  private emitUsage(event: HighLevelUsage, key?: string): void {
    if (key && this.usageSeen.has(key)) return
    if (key) this.usageSeen.add(key)
    this.callback(() => this.options.onUsage?.(event))
  }
  private async checkReady(): Promise<void> {
    await this.ready
    if (this.disposed) throw new Error('HighLevelSession is disposed')
  }
  /** Refresh only the execution projection, after explicit manager append/tree operations. */
  rebuildContext(): void {
    if (!this.sdk.isIdle) throw new Error('Cannot rebuild context while the SDK is active')
    this.sdk.refreshContext()
    this.agent.sessionId = this.manager.getSessionId()
  }
  subscribe(listener: (event: AgentSessionEvent) => void): () => void { return this.sdk.subscribe(listener) }
  async prompt(text: string, options?: Parameters<AgentSession['prompt']>[1], request?: PromptRequest): Promise<void> {
    if (this.requestPromptPending) throw new Error('A host request prompt is already pending')
    const resourceLoader = this.options.resourceLoader as (ResourceLoader & {
      captureCommandBinding?: (command: string) => TaskResourceMessageBinding | undefined
      bindCommandMessage?: (message: AgentMessage, candidate: TaskResourceMessageBinding) => TaskResourceMessageBinding | undefined
    }) | undefined
    const candidate = resourceLoader?.captureCommandBinding?.(text)
    if (!request && !candidate) {
      await this.checkReady()
      await this.sdk.prompt(text, options)
      await this.waitForIdle()
      return
    }
    // Reserve before awaiting readiness: a competing prompt must not take this
    // call's preflight/message pair. Queued inputs have their own SDK identities.
    this.requestPromptPending = true
    const references = request ? { images: [...request.images], context: request.context } : undefined
    let unsubscribe = () => {}
    try {
      await this.checkReady()
      if (!this.sdk.isIdle || options?.streamingBehavior) throw new Error('Host request metadata requires an idle, non-queued prompt')
      let armed = false
      let current: AgentMessage | undefined
      unsubscribe = this.sdk.subscribe((event) => {
        // SDK 1.7 emits started after input hooks/compaction, immediately before
        // agent.prompt. Capture the actual message object, never match its text.
        if (event.type === 'message_start' && armed && event.message.role === 'user') {
          armed = false
          current = event.message
        }
        if (event.type !== 'message_end' || event.message !== current || event.message.role !== 'user') return
        current = undefined
        // Keep the main-validated expanded request, not SDK-generated image
        // resize/omission hints. Those remain solely in the actual message content.
        // Public listeners run synchronously before appendMessage(event.message).
        if (candidate) {
          const binding = resourceLoader?.bindCommandMessage?.(event.message, candidate)
          if (binding) (event.message as typeof event.message & { taskResourceBinding: TaskResourceMessageBinding }).taskResourceBinding = binding
        }
        if (references) {
          ;(event.message as typeof event.message & { request: PromptRequest }).request = {
            text, images: [...references.images],
            ...(references.context !== undefined && text.endsWith(references.context) ? { context: references.context } : {}),
          }
        }
      })
      await this.sdk.prompt(text, { ...options, preflightResult: (result) => {
        armed = result === 'started'
        options?.preflightResult?.(result)
      } })
      await this.waitForIdle()
    } finally {
      unsubscribe()
      this.requestPromptPending = false
    }
  }
  /** SDK has no public continue in 1.7.0; an invisible, context-free custom trigger runs its full lifecycle. */
  async continue(): Promise<void> {
    await this.checkReady()
    await this.sdk.sendCustomMessage({ customType: 'host.continue', content: [], display: false }, { triggerTurn: true })
    await this.waitForIdle()
  }
  async abort(): Promise<void> {
    await this.checkReady()
    this.sdk.abortCompaction(); this.sdk.abortBranchSummary(); this.sdk.abortRetry()
    await this.sdk.abort()
    await this.waitForIdle()
  }
  async waitForIdle(): Promise<void> {
    await this.checkReady()
    await this.sdk.waitForIdle()
    while (this.callbackTasks.size) await Promise.all([...this.callbackTasks])
    if (this.callbackErrors.length) throw this.callbackErrors.shift()!
  }
  async setModel(model: Model<Api>): Promise<void> {
    await this.checkReady()
    if (this.hostManagedModels) this.registerHostModels([model])
    await this.sdk.setModel(model)
  }
  setThinkingLevel(level: ThinkingLevel): void { this.sdk.setThinkingLevel(level) }
  setActiveTools(names: string[]): void { this.sdk.setActiveToolsByName(names) }
  setActiveToolsByName(names: string[]): void { this.setActiveTools(names) }
  async setTools(tools: AgentTool<any>[], activeNames = tools.map((tool) => tool.name)): Promise<void> {
    await this.checkReady()
    await this.waitForIdle()
    for (const name of Object.keys(this.baseTools)) delete this.baseTools[name]
    for (const tool of tools) this.baseTools[tool.name] = tool
    await this.sdk.reload()
    this.sdk.setActiveToolsByName(activeNames)
  }
  async compact(instructions?: string): Promise<Awaited<ReturnType<AgentSession['compact']>>> {
    if (this.manualCompactPending) throw new Error('Compaction already pending')
    this.manualCompactPending = true
    this.manualCompactCancelled = false
    try {
      await this.checkReady()
      let result: Awaited<ReturnType<AgentSession['compact']>>
      try { result = await this.sdk.compact(instructions) }
      catch (error) {
        // Surface a hook's explicit cancellation reason in this call, not on a later prompt.
        await this.waitForIdle()
        throw error
      }
      await this.waitForIdle()
      return result
    } finally { this.manualCompactPending = false; this.manualCompactCancelled = false }
  }
  setAutoCompactionEnabled(enabled: boolean): void { this.sdk.setAutoCompactionEnabled(enabled) }
  setAutoRetryEnabled(enabled: boolean): void { this.sdk.setAutoRetryEnabled(enabled) }
  abortCompaction(): void { if (this.manualCompactPending) this.manualCompactCancelled = true; this.sdk.abortCompaction() }
  abortRetry(): void { this.sdk.abortRetry() }
  abortBranchSummary(): void { this.sdk.abortBranchSummary() }
  async navigateTree(targetId: string, options?: Parameters<AgentSession['navigateTree']>[1]): Promise<Awaited<ReturnType<AgentSession['navigateTree']>>> {
    await this.checkReady()
    await this.waitForIdle()
    try {
      const result = await this.sdk.navigateTree(targetId, options)
      if (result.summaryEntry) this.entryUsage(result.summaryEntry)
      await this.waitForIdle()
      return result
    } finally { this.academicTreeSummary = undefined }
  }
  /** Plain detached DTO; no SDK objects or mutable history references cross the host boundary. */
  treeSnapshot(): SessionTreeSnapshot {
    const leafId = this.manager.getLeafId()
    const active = new Set(this.manager.getBranch().map((entry) => entry.id))
    const entries = this.manager.getEntries()
    const children = new Map<string, string[]>()
    for (const entry of entries) if (entry.parentId) {
      const ids = children.get(entry.parentId) ?? []
      ids.push(entry.id); children.set(entry.parentId, ids)
    }
    return { sessionId: this.manager.getSessionId(), leafId, nodes: entries.map((entry) => {
      const role = entry.type === 'message' ? entry.message.role : undefined
      const content = entry.type === 'message' ? ('content' in entry.message ? entry.message.content : '')
        : entry.type === 'compaction' || entry.type === 'branch_summary' ? entry.summary
        : entry.type === 'custom_message' ? entry.content : ''
      const text = typeof content === 'string' ? content : Array.isArray(content)
        ? content.map((part) => part.type === 'text' ? part.text : part.type === 'toolCall' ? `[${part.name}]` : '').join('\n') : ''
      return { id: entry.id, parentId: entry.parentId, type: entry.type, timestamp: entry.timestamp,
        label: this.manager.getLabel(entry.id) ?? role ?? entry.type, ...(role ? { role } : {}), preview: text.slice(0, 240),
        childrenIds: children.get(entry.id) ?? [], isActive: active.has(entry.id), isCurrent: entry.id === leafId }
    }) }
  }
  branch(targetId: string, options?: Parameters<AgentSession['navigateTree']>[1]) { return this.navigateTree(targetId, options) }
  rewind(targetId: string) { return this.navigateTree(targetId, { summarize: false }) }
  /** SessionManager's public fork operation preserves the source file and selects the fork in this runtime. */
  async fork(targetId: string): Promise<{ sessionId: string; sessionFile: string | undefined }> {
    await this.checkReady()
    await this.waitForIdle()
    const sessionFile = this.manager.createBranchedSession(targetId)
    this.rebuildContext()
    return { sessionId: this.manager.getSessionId(), sessionFile }
  }
  async appendNotice(content: string, level: 'info' | 'warn' | 'error' = 'info'): Promise<void> {
    await this.checkReady()
    await this.sdk.sendCustomMessage({ customType: 'notice', content: `[系统通知] ${content}`, display: true, details: { level } }, { triggerTurn: false })
  }
  /** Explicit manager import for legacy histories; callers choose when to persist and rebuild. */
  appendMessage(message: AgentMessage): string {
    if (!this.sdk.isIdle) throw new Error('Append history only while the SDK is idle')
    if (message.role === 'compactionSummary' || message.role === 'branchSummary') throw new Error('Summary messages must be appended as SDK history entries')
    // SDK 1.7 types omit host-augmented roles, while SessionManager stores AgentMessage JSON unchanged.
    const id = this.manager.appendMessage(message as Parameters<SessionManager['appendMessage']>[0])
    this.rebuildContext()
    return id
  }
  getStats() { return this.sdk.getSessionStats() }
  /** All SDK history usage, including inactive branches; never repairs or rewrites imported entries. */
  getUsageTotals(): { input: number; output: number; cacheRead: number; cacheWrite: number } {
    const keys = ['input', 'output', 'cacheRead', 'cacheWrite'] as const
    const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
    const counter = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
    const usages: unknown[] = []
    // Match AgentSession.getSessionStats' entry selection, not the current context/branch.
    for (const entry of this.manager.getEntries()) {
      if (entry.type === 'usage') usages.push(entry.usage)
      else if ((entry.type === 'compaction' || entry.type === 'branch_summary') && entry.usage) usages.push(entry.usage)
      else if (entry.type === 'message') {
        if (entry.message.role === 'assistant') usages.push(entry.message.usage)
        else if (entry.message.role === 'toolResult' && entry.message.usage) usages.push(entry.message.usage)
      }
    }
    // Valid legacy imports may omit usage/cost. SDK 1.7 dereferences both and adds
    // counters without validation. Select compatibility explicitly, never by catching SDK errors.
    const partial = usages.some((usage) => !record(usage) || keys.some((key) => !counter(usage[key])) ||
      !record(usage.cost) || !counter(usage.cost.total))
    if (!partial) {
      const { input, output, cacheRead, cacheWrite } = this.getStats().tokens
      return { input, output, cacheRead, cacheWrite }
    }
    const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    for (const usage of usages) {
      if (!record(usage)) continue
      for (const key of keys) {
        const value = usage[key]
        if (counter(value)) totals[key] += value
      }
    }
    return totals
  }
  dispose(): void { this.disposed = true; this.unsubscribe(); this.sdk.dispose() }

  /** Register a keyless SDK provider: authentication/networking are owned exclusively by the host stream. */
  registerHostModels(models: readonly Model<Api>[]): void {
    this.hostManagedModels = true
    const streamHost = (...args: Parameters<StreamFn>) => {
      const output = createAssistantMessageEventStream()
      void (async () => {
        const source = await this.agent.streamFunction(...args)
        for await (const event of source) output.push(event)
        output.end(await source.result())
      })().catch((error: unknown) => {
        const model = args[0]
        const message: AssistantMessage = {
          role: 'assistant', api: model.api, provider: model.provider, model: model.id,
          content: [], stopReason: 'error', timestamp: Date.now(), errorMessage: String(error),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        }
        output.push({ type: 'error', reason: 'error', error: message })
        output.end(message)
      })
      return output
    }
    const providers = new Map<string, Model<Api>[]>()
    for (const model of [...(this.options.getModels?.() ?? []), ...models]) {
      const group = providers.get(model.provider) ?? []
      if (!group.some((item) => item.id === model.id)) group.push(model)
      providers.set(model.provider, group)
    }
    for (const [id, group] of providers) {
      const existing = this.modelRuntime.getModels(id)
      const merged = [...group, ...existing.filter((model) => !group.some((item) => item.id === model.id))]
      this.modelRuntime.registerNativeProvider(createProvider({
        id, models: merged,
        auth: { apiKey: { name: 'Host-managed transport', resolve: async () => ({ auth: {} }) } },
        api: { stream: streamHost, streamSimple: streamHost },
      }))
    }
  }
}

export async function createHighLevelSession(options: HighLevelSessionOptions): Promise<HighLevelSession> {
  const runtime = options.modelRuntime ?? await createHighLevelModelRuntime()
  const session = new HighLevelSession({ ...options, modelRuntime: runtime })
  try {
    if (!options.modelRuntime) session.registerHostModels([options.agent.state.model])
    await session.ready
    return session
  } catch (error) { session.dispose(); throw error }
}
