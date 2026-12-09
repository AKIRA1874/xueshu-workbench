import { Agent, streamProxy, type AgentTool, type AgentToolResult, type BeforeToolCallContext, type BeforeToolCallResult, type AfterToolCallContext } from '@earendil-works/pi-agent-core'
import { streamSimple as streamOpenAI } from '@earendil-works/pi-ai/api/openai-completions'
import { streamSimple as streamAnthropic } from '@earendil-works/pi-ai/api/anthropic-messages'
import { InMemoryTelemetryContext, type TelemetrySpan } from '@earendil-works/pi-telemetry'
import type { Api, AssistantMessage, Message, Model, SystemMessage, ThinkingLevel, Usage } from '@earendil-works/pi-ai'
import { validateToolArguments } from '@earendil-works/pi-ai'
import { getCurrentSystemPrompt } from '@earendil-works/pi-ai/utils/transcript'
import { resultText } from '../pi/tooling'
import { isContextOverflow } from '@earendil-works/pi-ai/utils/overflow'
import { cleanupSessionResources } from '@earendil-works/pi-ai/session-resources'
import path from 'path'
import { promises as fs } from 'fs'
import { AppConfig, PermissionMode, dataDir } from '../main/config'
import { finishReasonOf as judgeFinishReason, type FinishReason } from '../shared/turn'
import { buildModel } from './model'
import { modelForLlm, runtimeFor } from '../pi/runtime'
import { agentStream } from '../pi/stream'
import { createRequestRedactor } from '../pi/diagnostics'
import { recordUsage } from '../pi/ledger'
import { createContextSourceTool } from '../pi/contextSource'
import { deriveContext, estimateTokens, messageText, type DerivedContext } from '../pi/context'
import { addBudgetMessage, budgetTokens, emptyTaskBudget, restoreBudget, type TaskBudget } from '../pi/taskBudget'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'
import { createHighLevelSession, type HighLevelSession, type PromptRequest, type SessionTreeSnapshot, type SessionTreeNavigationResult } from '../pi/highLevelSession'
import { SessionManager, type ResourceLoader } from '@earendil-works/pi-coding-agent'
import { beginRequest, settleRequest, recoverPendingRequests, listRequestReceipts } from '../pi/requestReceipts'
import { persistPiBranch, piTranscriptForUi, persistPiUserAbort } from '../main/piSessionStore'
import type { AcademicExecutionContext } from '../shared/academicTypes'
import { normalizeContext } from '@earendil-works/pi-ai'
import type { SessionCompaction } from '../shared/sessionCompaction'
import { randomUUID } from 'crypto'
import { auditToolCall } from '../pi/audit'
import { flushTrace } from '../pi/trace'
import { recordTool, recordTurn, setMetricsEnabled } from '../pi/metrics'
import { recordCheckpoint } from '../main/checkpoints'
import { taskStore, eventOf, latestOpenTask } from '../main/taskRuns'
import {
  beginRunStep,
  createTaskRun,
  endRunStep,
  transitionTaskRun,
  type RunEvent,
  type TaskRun
} from '../shared/taskRun'
import type { ChangeSet } from '../shared/changeSet'
import { createRunCodeTool } from '../pi/codemode'
import { applyPolicyToolContract } from './toolExecutor.ts'
import { danglingToolCalls } from '../shared/transcriptUi.ts'
import { stepCheckText, verifyInterruptedStep } from '../main/stepVerify.ts'
import {
  createEditFileTool,
  createFinishTaskTool,
  createGenerateImageTool,
  createClassifyTool,
  createListDirTool,
  createMoveFileTool,
  createProjectMetaTool,
  createReadFileTool,
  createReadImageTool,
  createSearchTool,
  createTodoTool,
  createWriteFileTool,
  resolveInRoots
} from './tools'

/** 只读工具：任何权限模式下都不必二次确认 */
const READONLY_TOOLS = new Set(['read_file', 'read_image', 'list_dir', 'search_text', 'search', 'read_context_source', 'load_skill'])
/** 无论哪种非全权模式都要问一声的操作：能跑代码、能挪文件的 */
const HIGH_RISK_TOOLS = new Set(['run_code', 'move_file'])

function systemPrompt(mode: PermissionMode, projectRules = ''): string {
  const base = `你是「黑猫」里的助理，运行在用户本机的桌面应用里。用户的母语是中文，默认用中文回答，除非用户要求其他语言。

你可以调用这些本机工具（可访问本机任意目录，不再限制白名单）：
- read_file：读文本文件全文（超过 200KB 截断）
- read_image：直接查看 png/jpg/webp 等图片（配了视觉模型时可用），用于核对截图、图表、扫描页
- list_dir：列目录，定位文件
- search_text：按正则递归搜文本，返回 文件:行号: 内容
- read_context_source：按摘要 source/fullSource 索引分页回读本会话原始消息；约束或已完成操作被截短时先核对原文，不要猜测或重复执行
- write_file：覆盖写文件，已存在的文件会先备份到 data/backups
- edit_file：精确文本替换（old_string 必须唯一，否则补充上下文或 replace_all）
- move_file：移动/重命名文件
- finish_task：所有要求都已落实、不需要再调工具时，用它明确收尾
- run_code：在沙箱里写一小段 JS，批量调用上面的只读工具（read_file/search_text/read_image/MCP 只读工具），适合一次核对多个文件

规则：
- 需要看文件内容时先 read_file，路径不确定先 list_dir 或 search_text，不要凭猜测描述文件。
- 文件工具可以写本机任意目录，唯一例外是黑猫自己的数据目录（应用存配置、会话、论文、译文和密钥的内部目录）：往里面写、改、移文件都会被拒绝，被拒后不要换个文件名再试。论文、译文、术语和证据使用 academic_* 领域工具按 type/id/rev 读取或修改；写入须遵循审批、修订与幂等凭据，导出须回读核验后才算交付。草稿、笔记、导出结果写到用户的工作目录。用户给出绝对路径时直接使用，不要擅自改到工作区内。
- 改文件前先 read_file 确认原文；edit_file 的 old_string 要带足上下文以保证唯一。
- 工具报错就把原因如实转达，不要编造结果。
- 只有确实全部完成才调用 finish_task；还有未完成事项就继续做。
- 回答直接给结论，不用客套开场。`

  const withRules = projectRules.trim()
    ? `${base}

项目规则（来自这个工作目录的规则文件，和用户当前要求冲突时以用户要求为准）：
${projectRules.trim().slice(0, 6000)}`
    : base

  if (mode === 'plan') {
    return `${withRules}

当前处于「计划模式」：工具调用会被系统拦截。请只输出可执行的方案与步骤（要动哪些文件、怎么改、风险点），不要声称已经读取或修改了任何文件。`
  }
  return withRules
}

function sampleParams(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(String(raw || '{}'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function modelForSession(model: Model<Api>, samplingByThinking?: Record<string, unknown>): Model<Api> {
  const copy = { ...model } as Model<Api> & { samplingParamsByThinkingLevel?: unknown }
  if (samplingByThinking) copy.samplingParamsByThinkingLevel = samplingByThinking
  else delete copy.samplingParamsByThinkingLevel
  return copy
}

function headerParams(raw: string): Record<string, string> | undefined {
  try {
    const parsed = JSON.parse(String(raw || '{}')) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed)) if (typeof value === 'string') out[key] = value
    return Object.keys(out).length > 0 ? out : undefined
  } catch {
    return undefined
  }
}

export interface TurnUsage {
  input: number
  output: number
  cacheWrite: number
  cacheRead: number
  /** 本轮最后一次模型请求的用量：上下文占用按它算，累加值只用于计费（v11 D-01） */
  lastRequest?: { input: number; output: number; cacheRead: number; cacheWrite: number }
  cacheWrite1h?: number
  reasoning?: number
  imageOutput?: number
  costFromProvider?: number
}

export interface SessionCallbacks {
  /** `seq` = 本轮序号：渲染端据此丢弃迟到/重排的增量 */
  onDelta: (text: string, meta: { seq: number }) => void
  onToolStart: (info: { id: string; name: string; args: unknown } & AcademicExecutionContext) => void
  onToolEnd: (info: {
    id: string
    name: string
    isError: boolean
    preview: string
    durationMs?: number
    /** 写/改/移的结构化变更；界面用它展开 diff / 撤销 */
    change?: ChangeSet
  } & AcademicExecutionContext) => void
  onToolUpdate?: (info: { id: string; name: string; preview: string }) => void
  /** 结束事件带全文、序号与结束原因（stop/length/abort/error） */
  onDone: (info: {
    usage: TurnUsage
    error?: string
    seq: number
    finishReason: 'stop' | 'length' | 'abort' | 'error'
    text: string
  }) => void
  /** 变更前确认 / 自主模式下的风险操作询问，返回是否放行 */
  onConfirm: (info: { name: string; args: unknown; runId?: string }) => Promise<boolean>
  /** 上下文压缩说明（v9 §6 P0-6）：压掉了多少条、多少字，界面据此说明「压掉了什么」 */
  onCompact?: (info: { before: number; after: number; chars: number; lifecycle?: SessionCompaction }) => void
  /** 待办清单更新（6-12）：界面据此显示进度 */
  onTodo?: (items: { text: string; done: boolean }[]) => void
  /** TaskRun 状态/步骤/事件更新：任务控制台与运行 trace 只读这一份 */
  onRun?: (info: { run: TaskRun; event?: RunEvent; legacyTurnId?: string }) => void
  /**
   * 模型历史每多一条消息就回调一次（v11 A-06）：主进程据此在运行期间同步落盘，
   * 应用被强杀后重启，本轮的请求与工具结果都还在，续跑才接得上。
   */
  onTranscript?: (messages: unknown[]) => void | Promise<void>
  /** Once after onDone and the owning writer/transcript callbacks have committed; never during deltas. */
  onUiMessages?: (messages: unknown[]) => void | Promise<void>
}

export interface SessionQueueItem {
  id: string
  kind: 'steer' | 'followUp'
  text: string
  at: number
  status: 'queued' | 'consumed' | 'removed'
}
export interface SessionIntegration {
  sessionManager?: SessionManager
  resourceLoader?: ResourceLoader
  withWriter?: <T>(operation: () => Promise<T>) => Promise<T>
  rewind?: (userCount: number) => Promise<unknown>
  close?: () => void
  flush?: () => Promise<void>
  restoreSettings?: boolean
  /** Independent forks inherit history, but only new requests count as their own usage. */
  inheritedUsageThrough?: string | null
  fork?: (input: { sid: string; entryId?: string | null; cwd?: string }) => Promise<unknown>
}

export interface SessionRuntimeState {
  backend?: 'pi-session-manager' | 'legacy'
  disabledTools: string[]
  queueItems?: SessionQueueItem[]
  budget?: TaskBudget
  context?: DerivedContext
  codemodeStore?: Record<string, unknown>
}
type BudgetRun = TaskRun & { budget?: TaskBudget }
function immutableArgs(args: unknown): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(args ?? {}))
  if (!copy || typeof copy !== 'object' || Array.isArray(copy)) throw new Error('工具参数必须是JSON对象')
  const freeze = (value: any): any => { if (value && typeof value === 'object') { for (const child of Object.values(value)) freeze(child); Object.freeze(value) } return value }
  return freeze(copy)
}

export class ChatSession {
  /** Includes switched-out and idle runtimes until every disposal stage succeeds. */
  private static readonly liveInstances = new Set<ChatSession>()
  static getLiveInstances(): readonly ChatSession[] { return [...ChatSession.liveInstances] }
  private static readonly shutdownFinalizers = new Set<Promise<unknown>>()
  private static readonly shutdownFailures = new Set<unknown>()
  static getShutdownFinalizers(): readonly Promise<unknown>[] { return [...ChatSession.shutdownFinalizers] }
  static getShutdownFailures(): readonly unknown[] { return [...ChatSession.shutdownFailures] }
  get isDisposing(): boolean { return Boolean(this.disposePromise) }

  /** Host work can outlive SDK agent_settled, including the final UI projection. */
  trackShutdownFinalizer<T>(job: Promise<T>): Promise<T> {
    ChatSession.shutdownFinalizers.add(job)
    void job.then(() => ChatSession.shutdownFinalizers.delete(job), (error) => {
      ChatSession.shutdownFinalizers.delete(job)
      ChatSession.shutdownFailures.add(error)
    })
    return job
  }

  private agent: Agent
  private high?: HighLevelSession
  private historyManager: SessionManager
  private highReady: Promise<HighLevelSession>
  private recoveryReady: Promise<void>
  private readonly executionContexts = new Map<string, Readonly<AcademicExecutionContext>>()
  private readonly requestByMessage = new WeakMap<object, string>()
  private readonly executionIds: string[] = []
  private readonly transcriptTasks = new Set<Promise<void>>()
  private turnFinished = true
  private requestPurpose = 'conversation'
  private compaction?: SessionCompaction
  private manualCompaction = false
  private manualCompactionCancelled = false
  private emitCompaction(info: SessionCompaction): void {
    if (info.status === 'running') this.compaction = structuredClone(info)
    else this.compaction = { ...info, requests: this.compaction?.id === info.id ? this.compaction.requests : [] }
    if (this.manualCompaction && info.status !== 'running') return // Publish only after the writer has committed.
    this.publishCompaction()
  }
  private publishCompaction(): void {
    if (!this.compaction) return
    this.cb.onCompact?.({ before: 0, after: 0, chars: 0, lifecycle: structuredClone(this.compaction) })
  }
  private compactionReceipt(receipt: Awaited<ReturnType<typeof settleRequest>>, providerReported = false): void {
    if (this.compaction?.status !== 'running' || receipt.purpose !== 'compaction' || !receipt.usage) return
    const row = receipt.usage
    if (this.compaction.requests.some((item) => item.requestId === receipt.requestId)) return
    this.compaction.requests.push({ requestId: receipt.requestId, provider: receipt.provider, model: receipt.model,
      input: row.input, output: row.output, estimated: row.estimated === true, incomplete: row.incomplete === true,
      estimatedCost: row.cost, currency: row.currency,
      ...(row.costFromProvider !== undefined ? providerReported ? { reportedCost: row.costFromProvider } : { runtimeCost: row.costFromProvider } : {}) })
  }
  private model: Model<Api>
  private samplingByThinking?: Record<string, unknown>
  private roots: string[]
  private permission: PermissionMode
  private totals: TurnUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  /** 最后一次模型请求的用量；没有请求时为空 */
  private lastRequest: TurnUsage['lastRequest']
  private turnUsage: TurnUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  private turns = 0
  private sessionId?: string
  private telemetry = new InMemoryTelemetryContext()
  private turnSpan: TelemetrySpan | null = null
  private traceCount = 0
  private telemetryOn: boolean
  private draftPath?: string
  private draftText = ''
  private draftTimer?: NodeJS.Timeout
  /** 本轮序号：每次 prompt/continue +1，增量与 done 都带它 */
  private seq = 0
  /** 本轮输出的全文（done 事件用，避免渲染端自己拼） */
  private turnText = ''
  /** 本轮是否被用户主动停止：用来区分 abort 与自然结束 */
  private turnAborted = false
  private allTools: AgentTool<any>[] = []
  private disabledTools = new Set<string>()
  /** 当前 TaskRun：一次 prompt/continue 对应一条任务账 */
  private run: TaskRun | null = null
  /** toolCallId → stepId：工具结束时把耗时/失败/变更归到同一步 */
  private stepByTool = new Map<string, string>()
  private runPersistChain: Promise<void> = Promise.resolve()
  private taskBudget?: TaskBudget
  private settledMessages = new WeakSet<object>()
  private settledRequestCount = 0
  private requestTokens = 0
  private contextLocalBlocked = false
  private contextState?: DerivedContext
  private codemodeStore: Record<string, unknown> = {}
  private queueItems: SessionQueueItem[] = []
  private approvedArgs = new Map<string, { name: string; args: Record<string, unknown> }>()
  private externalTools = new Set<string>()
  private executionStack: string[] = []
  private budgetStop?: string
  private readonly systemSections = new Map<string, string>()
  private unsubscribeAgent?: () => void
  private disposePromise?: Promise<void>

  constructor(
    private cfg: AppConfig,
    private cb: SessionCallbacks,
    private log: (line: string) => void,
    history?: unknown[],
    /** 会话级默认工作目录：挂在项目下时优先用它解析相对路径；绝对路径不受限制 */
    rootsOverride?: string[],
    /** 任务 id，透传给 pi 做缓存亲和 */
    sessionId?: string,
    /** 外部 MCP 工具，由主进程按配置注入 */
    extraTools: AgentTool<any>[] = [],
    /** 工作目录里的项目规则（6-16），由主进程读取后注入系统提示 */
    private projectRules = '',
    /** Skill advertisements have their own bounded loader contract and must not share the rules truncation. */
    resourceAdvertisement = '',
    private integration?: SessionIntegration
  ) {
    const allowed = cfg.workspace.roots
    this.roots = rootsOverride && rootsOverride.length > 0 ? rootsOverride : allowed
    this.permission = cfg.permission
    this.sessionId = sessionId
    this.draftPath = sessionId ? path.join(dataDir(), 'sessions', `${sessionId}.draft.md`) : undefined
    this.telemetryOn = cfg.runtime.telemetry !== false
    setMetricsEnabled(this.telemetryOn)
    const runtime = runtimeFor(cfg)
    const runtimeModel = (modelForLlm(runtime, cfg, cfg.llm) ?? buildModel(cfg.llm)) as Model<Api>
    const byThinking = sampleParams(cfg.runtime.samplingByThinking)
    this.samplingByThinking = byThinking && Object.keys(byThinking).length > 0 ? byThinking : undefined
    const savedContext = this.integration?.sessionManager?.buildSessionContext()
    const restoreSettings = this.integration?.restoreSettings !== false
    let selectedModel = runtimeModel
    if (restoreSettings && savedContext?.model) {
      const saved = savedContext.model
      const resolved = saved.provider === runtimeModel.provider && saved.modelId === runtimeModel.id
        ? runtimeModel : runtime.getModel(saved.provider, saved.modelId)
      if (!resolved) throw new Error(`会话保存的模型不可用：${saved.provider}/${saved.modelId}，未切换到其他账户`)
      selectedModel = resolved as Model<Api>
    }
    const model = modelForSession(selectedModel, this.samplingByThinking)
    const selectedThinking = restoreSettings && savedContext?.thinkingLevel
      ? savedContext.thinkingLevel : (cfg.llm.thinking ?? cfg.runtime.thinkingLevel)
    this.model = model
    const toolCtx = {
      roots: this.roots,
      backupDir: path.join(dataDir(), 'backups'),
      log: this.log,
      onTodo: (items: { text: string; done: boolean }[]) => this.cb.onTodo?.(items)
    }
    const tools = [
      createReadFileTool(toolCtx),
      createContextSourceTool(() => this.messages, () => this.historyManager.getEntries().flatMap((entry) => entry.type === 'message' ? [{ id: entry.id, message: entry.message }] : [])),
      ...(cfg.llm.vision ? [createReadImageTool(toolCtx)] : []),
      createListDirTool(toolCtx),
      createSearchTool(toolCtx),
      createWriteFileTool(toolCtx),
      createEditFileTool(toolCtx),
      createMoveFileTool(toolCtx),
      createProjectMetaTool(toolCtx),
      createGenerateImageTool(cfg, cfg.media.imageModel?.modelId),
      createClassifyTool(toolCtx, cfg.media.classifierModel?.modelId),
      createTodoTool(toolCtx),
      createFinishTaskTool(),
      ...extraTools
    ]
    this.externalTools = new Set(extraTools.map((tool) => tool.name))
    tools.push(createRunCodeTool(tools, true, {
      execute: (name, args, signal, id) => this.executeApprovedTool(name, args, signal, id),
      getStore: () => this.codemodeStore,
      commitStore: async (store) => {
        const previous = this.codemodeStore
        this.codemodeStore = store
        try { await this.cb.onTranscript?.(this.messages) }
        catch (error) { this.codemodeStore = previous; throw error }
      }
    }))
    // 所有工具统一声明 JSON Schema 受限采样偏好；不支持该能力的 provider 会按 prefer 自动回退。
    const constrainedTools: AgentTool<any>[] = tools.map((tool) => ({
      ...tool,
      constrainedSampling:
        (tool as AgentTool<any>).constrainedSampling ??
        ({ type: 'json_schema', strict: 'prefer' } as const)
    }))
    this.allTools = constrainedTools.map((tool) => {
      const contracted = applyPolicyToolContract(tool)
      return { ...contracted, execute: async (id, args, signal, onUpdate) => {
        const approved = this.approvedArgs.get(id)
        this.approvedArgs.delete(id)
        if (!approved || approved.name !== tool.name) return this.toolFailure('执行缺少统一策略批准')
        if (signal?.aborted || this.turnAborted) return this.toolFailure('工具调用已取消')
        if (this.disabledTools.has(tool.name) || this.permission === 'plan') return this.toolFailure('工具执行前已停用或切入计划模式')
        // Execute exactly the deeply frozen argument snapshot shown by the approval hook.
        this.executionStack.push(tool.name)
        this.executionIds.push(id)
        this.getExecutionContext(id)
        try { return await contracted.execute(id, approved.args as never, signal, onUpdate) }
        finally {
          this.executionStack.splice(this.executionStack.lastIndexOf(tool.name), 1)
          this.executionIds.splice(this.executionIds.lastIndexOf(id), 1)
        }
      } }
    })
    const apiKey = cfg.llm.apiKey
    // 老会话里存的是当时那份 system prompt；丢掉它，让 Agent 用当前品牌/权限/工具说明重建，
    // 否则恢复旧任务后模型会继续按旧规则（例如旧的目录白名单）工作。
    const historyMessages = (history ?? []).filter(
      (m) => (m as { role?: string })?.role !== 'system'
    )

    this.agent = new Agent({
      initialState: {
        systemPrompt: [systemPrompt(this.permission, this.projectRules), resourceAdvertisement.trim()].filter(Boolean).join('\n\n'),
        model,
        tools: this.allTools,
        thinkingLevel: model.reasoning ? selectedThinking as ThinkingLevel : 'off',
        messages: historyMessages as never
      },
      sessionId,
      thinkingBudgets: { low: 2048, medium: 8192, high: 16384 },
      maxRetryDelayMs: 30_000,
      steeringMode: cfg.runtime.steeringMode,
      followUpMode: cfg.runtime.followUpMode,
      getApiKey: () => cfg.llm.apiKey || undefined,
      convertToLlm: (messages) =>
        messages.flatMap((message) => {
          const role = (message as { role?: string }).role
          if (role === 'notice') {
            const notice = message as { content?: string; timestamp?: number }
            return [
              {
                role: 'user' as const,
                content: `[系统通知] ${notice.content ?? ''}`,
                timestamp: notice.timestamp ?? Date.now()
              }
            ]
          }
          if (role === 'citation' || role === 'annotation' || role === 'retrieval' || role === 'diff') return []
          return [message as Message]
        }),
      streamFn: (m, initialContext, options) => this.withRequestBudget(m, initialContext, options, (context) => {
        if (cfg.runtime.remoteMode && cfg.runtime.remoteUrl.trim()) {
          return streamProxy(m as never, context as never, {
            ...(options ?? {}),
            proxyUrl: cfg.runtime.remoteUrl.trim(),
            authToken: cfg.runtime.remoteToken,
            temperature: cfg.llm.temperature,
            maxTokens: cfg.llm.maxTokens
          } as never)
        }
        const provider = String((m as { provider?: string }).provider ?? '')
        if (provider.startsWith('app:') || provider !== 'custom') {
          // 走 Models：应用供应商是 app:*，内置供应商是 pi 目录里的原始 provider;
          // 只有 buildModel 的兼容模型 provider 是 custom，才需要下面的裸流兜底。
          // agentStream 在 Models 外面消费 deferred，Agent 不会把长任务当结束。
          return agentStream(runtime, m as Model<Api>, context as never, {
            ...(options ?? {}),
            temperature: cfg.llm.temperature,
            maxTokens: cfg.llm.maxTokens,
            cacheRetention: cfg.runtime.cacheRetention,
            transport: cfg.runtime.transport,
            samplingParams: sampleParams(cfg.runtime.sampling),
            sampling: cfg.runtime.sampling,
            cacheWarming: cfg.runtime.cacheWarming,
            headers: headerParams(cfg.runtime.headers),
            task: 'chat'
          })
        }
        const stream = (m as { api?: string })?.api === 'anthropic-messages' ? streamAnthropic : streamOpenAI
        return stream(m as never, context as never, {
          ...(options ?? {}),
          apiKey,
          temperature: cfg.llm.temperature,
          maxTokens: cfg.llm.maxTokens
        })
      }),
      beforeToolCall: (context, signal) => this.beforeTool(context, signal),
      transformContext: async (messages) => {
        const window = this.model.contextWindow || cfg.llm.contextWindow || 128_000
        if (this.integration?.sessionManager) {
          const reservedTokens = Math.max(0, cfg.llm.maxTokens || 4096)
          const inputTokens = estimateTokens(messages)
          if (inputTokens + reservedTokens > window) {
            this.contextLocalBlocked = true
            throw new Error('上下文超过模型请求容量，请先使用会话压缩再继续；未发起模型请求')
          }
          this.requestTokens = inputTokens
          return messages
        }
        const derived = deriveContext(messages, window, {
          outputTokens: cfg.llm.maxTokens, previous: this.contextState
        })
        // Pi materializes system sections and tool schemas in messages; estimate those once.
        if (derived.error || ('overflow' in derived && derived.overflow) || estimateTokens(derived.messages) + derived.state.reservedTokens > window) {
          this.contextLocalBlocked = true
          throw new Error(`上下文无法在当前窗口内安全压缩，未发起模型请求${derived.error ? `：${derived.error}` : ''}`)
        }
        this.contextState = derived.state
        this.requestTokens = derived.state.afterTokens
        if (derived.state.summary || derived.state.afterTokens < derived.state.beforeTokens) {
          this.cb.onCompact?.({ before: messages.length, after: derived.messages.length, chars: Math.max(0, derived.state.beforeTokens - derived.state.afterTokens) })
          this.emitRunEvent('note', { kind: 'context', beforeTokens: derived.state.beforeTokens, afterTokens: derived.state.afterTokens, summaryCost: 0, source: derived.state.summary?.source })
          await this.cb.onTranscript?.(this.messages)
        }
        return derived.messages
      },
      afterToolCall: (context) => this.afterTool(context),
      prepareNextTurnWithContext: async (ctx) => {
        const failed = (ctx.toolResults ?? []).some((r) => Boolean((r as { isError?: boolean }).isError))
        if (failed && this.model.reasoning && this.agent.state.thinkingLevel !== 'high') {
          this.log('工具失败，下一轮升到 high 思考档')
          return { thinkingLevel: 'high' }
        }
        return undefined
      },
      finishTurn: async (ctx) => {
        // SDK finishTurn runs BEFORE turn_end. Settle this exact message, not stale turnUsage.
        this.settleUsage(ctx.message)
        this.turns += 1
        if (this.budgetExceeded()) {
          this.budgetStop = '当前任务预算已到，停止下一次模型请求；提高预算后可继续'
          this.log(this.budgetStop)
          this.emitRunEvent('note', { kind: 'budget_stop', budget: this.taskBudget })
          return { action: 'end' as const }
        }
        return undefined
      }
    })

    const manager = this.integration?.sessionManager ?? SessionManager.inMemory(this.roots[0] || process.cwd())
    if (!this.integration?.sessionManager) for (const message of historyMessages) {
      const item = message as { role?: string; content?: unknown; level?: string; timestamp?: number }
      if (item.role === 'notice') manager.appendCustomMessageEntry('host.notice', String(item.content ?? ''), true, { level: item.level })
      else if (['user', 'assistant', 'toolResult', 'custom', 'bashExecution'].includes(item.role ?? '')) manager.appendMessage(message as never)
      else manager.appendCustomEntry('host.legacy-message', message)
    }
    this.historyManager = manager
    for (const entry of manager.getBranch()) {
      if (entry.type !== 'custom' || entry.customType !== 'host.system-section') continue
      const section = entry.data as { name?: string; content?: string | null }
      if (!section?.name) continue
      if (section.content === null) this.systemSections.delete(section.name)
      else if (typeof section.content === 'string') this.systemSections.set(section.name, section.content)
    }
    this.highReady = this.writeSessionState(async () => {
      const stored = manager.buildSessionContext()
      if (!stored.model || !restoreSettings) manager.appendModelChange(model.provider, model.id)
      if (!stored.thinkingLevel || !restoreSettings) manager.appendThinkingLevelChange(this.agent.state.thinkingLevel)
      return createHighLevelSession({
      agent: this.agent,
      cwd: this.roots[0] || process.cwd(),
      sessionId,
      sessionManager: manager,
      resourceLoader: this.integration?.resourceLoader,
      systemPrompt: [systemPrompt(this.permission, this.projectRules), resourceAdvertisement.trim()].filter(Boolean).join('\n\n'),
      getSystemPrompt: (base) => [base, ...[...this.systemSections].map(([name, content]) => `[${name}]\n${content}`)].join('\n\n'),
      tools: this.allTools,
      streamFn: this.agent.streamFunction,
      academicSummary: true,
      onCompaction: (info) => this.emitCompaction(info),
      hostBeforeTool: (context, signal) => this.beforeTool(context, signal),
      hostAfterTool: (context) => this.afterTool(context),
      onSettled: (event) => this.completeTurn(undefined, event.aborted)
      })
    }).then((high) => { this.high = high; return high })
    // Initialization errors are surfaced by ready/prompt, including sessions opened without a prompt.
    void this.highReady.catch((error) => this.log(`高层会话初始化失败：${String(error?.message ?? error)}`))
    this.recoveryReady = this.highReady.then(() => this.restoreTaskRunState()).then(() => undefined)
    void this.recoveryReady.catch((error) => this.log(`请求恢复失败，禁止新请求：${String(error?.message ?? error)}`))

    this.unsubscribeAgent = this.agent.subscribe((event) => {
      return this.trackShutdownFinalizer((async () => {
      switch (event.type) {
        case 'message_end': {
          if (event.message.role === 'assistant') this.settleUsage(event.message as AssistantMessage)
          const queueId = (event.message as unknown as { queueId?: string }).queueId
          const item = queueId ? this.queueItems.find((q) => q.id === queueId) : undefined
          if (item) item.status = 'consumed'
          // Runtime state is settled BEFORE the persistence callback.
          // 每条消息落地就通知宿主落盘（用户提问、助手回复、每条工具结果各一次）。
          // 只在整轮结束后才存的话，运行中被强杀就只剩界面草稿，模型历史停在上一轮。
          if (this.cb.onTranscript) {
            try {
              const pending = Promise.resolve(this.cb.onTranscript(this.agent.state.messages))
              this.transcriptTasks.add(pending)
              try { await pending } finally { this.transcriptTasks.delete(pending) }
            } catch (err) {
              this.log(`模型历史落盘失败：${String((err as Error)?.message ?? err)}`)
            }
          }
          break
        }
        case 'message_update': {
          const e = event.assistantMessageEvent
          if (e.type === 'text_delta' && e.delta) {
            this.turnText += e.delta
            this.cb.onDelta(e.delta, { seq: this.seq })
            this.appendDraft(e.delta)
          }
          break
        }
        case 'tool_execution_start': {
          this.turnSpan?.addEvent('tool.start', { tool: event.toolName, id: event.toolCallId })
          this.cb.onToolStart({ id: event.toolCallId, name: event.toolName, args: event.args, ...this.getExecutionContext(event.toolCallId) })
          if (this.run) {
            const started = beginRunStep(this.run, {
              title: event.toolName,
              tool: event.toolName,
              toolCallId: event.toolCallId
            })
            this.run = started.run
            this.stepByTool.set(event.toolCallId, started.step.id)
            this.emitRunEvent(
              'step_start',
              { tool: event.toolName, toolCallId: event.toolCallId },
              started.step.id
            )
          }
          break
        }
        case 'tool_execution_update': {
          const partial = event.partialResult as { content?: { type?: string; text?: string }[] } | undefined
          const preview = (partial?.content ?? [])
            .filter((b) => b?.type === 'text')
            .map((b) => b.text ?? '')
            .join('')
            .slice(0, 200)
          this.cb.onToolUpdate?.({ id: event.toolCallId, name: event.toolName, preview })
          break
        }
        case 'tool_execution_end': {
          this.turnSpan?.addEvent('tool.end', {
            tool: event.toolName,
            id: event.toolCallId,
            isError: event.isError,
            ms: event.durationMs ?? 0
          })
          const result = event.result as { content?: { type: string; text?: string }[]; structuredContent?: Record<string, unknown> } | undefined
          const text = resultText((result ?? {}) as never)
          const change = result?.structuredContent?.change as ChangeSet | undefined
          this.cb.onToolEnd({
            ...this.getExecutionContext(event.toolCallId),
            id: event.toolCallId,
            name: event.toolName,
            isError: event.isError,
            preview: text.slice(0, 400),
            durationMs: event.durationMs,
            ...(change ? { change } : {})
          })
          if (this.run) {
            const stepId = this.stepByTool.get(event.toolCallId)
            if (stepId) {
              try {
                this.run = endRunStep(this.run, stepId, event.isError ? 'failed' : 'done', {
                  detail: text.slice(0, 300),
                  result: { text, structuredContent: result?.structuredContent },
                  changeId: change?.id
                })
                this.emitRunEvent(
                  'step_end',
                  {
                    tool: event.toolName,
                    isError: event.isError,
                    durationMs: event.durationMs ?? 0,
                    ...(change ? { changeId: change.id, path: change.path } : {})
                  },
                  stepId
                )
                if (change) this.emitRunEvent('change', { changeId: change.id, path: change.path }, stepId)
              } catch (err) {
                this.log(`任务步骤结算失败：${String((err as Error)?.message ?? err)}`)
              }
            }
          }
          if (!event.isError && change) {
            const stepId = this.stepByTool.get(event.toolCallId)
            void this.trackShutdownFinalizer(recordCheckpoint({
              sessionId: this.sessionId ?? 'ephemeral',
              seq: this.seq,
              toolCallId: event.toolCallId,
              tool: event.toolName,
              change
            })
              .then(() => this.emitRunEvent('checkpoint', { changeId: change.id, path: change.path }, stepId)))
              .catch(() => undefined)
          }
          recordTool({ tool: event.toolName, durationMs: event.durationMs, isError: event.isError })
          break
        }
        case 'turn_end': {
          this.settleUsage(event.message as AssistantMessage)
          break
        }
        case 'agent_end':
          // SDK may compact or retry after a core agent_end; only agent_settled finalizes the task.
          break
        default:
          break
      }
      })())
    })
    ChatSession.liveInstances.add(this)
  }

  private completeTurn(errorOverride?: string, sdkAborted = false): void {
    if (this.turnFinished) return
    let err = errorOverride || this.agent.state.errorMessage || this.budgetStop
    const last = this.agent.state.messages[this.agent.state.messages.length - 1] as AssistantMessage | undefined
    if (!err && last && isContextOverflow(last, this.cfg.llm.contextWindow)) err = '上下文已超出模型窗口，压缩恢复未成功，请核对任务现场后继续'
    // SDK settlement also says aborted when a real provider error races a local stop.
    const reason = errorOverride ? 'error' : this.turnAborted && sdkAborted && last?.stopReason !== 'error' ? 'abort' : this.finishReasonOf(err, last)
    // Keep intent on the exact SDK entry, under the turn's existing writer lease.
    // If this append fails, the prompt catch must still deliver one error terminal.
    if (reason === 'abort') persistPiUserAbort(this.historyManager)
    this.turnFinished = true
    const error = reason === 'abort' ? undefined : err
    this.turnSpan?.addEvent('agent.end', { error: err ?? '' })
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) this.totals[key] += this.turnUsage[key]
    if (this.run) this.finishRun(this.budgetStop || reason === 'abort' ? 'paused' : reason === 'error' ? 'failed' : 'done', error)
    this.cb.onDone({ usage: { ...this.turnUsage, ...(this.lastRequest ? { lastRequest: this.lastRequest } : {}) }, error,
      seq: this.seq, finishReason: reason, text: this.turnText })
    recordTurn({ task: 'chat', model: this.model.id, usage: this.turnUsage as never, error })
    this.clearDraft()
    this.turnUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  }

  async ready(): Promise<void> { await this.recoveryReady }

  private async publishSettledUi(): Promise<void> {
    if (!this.cb.onUiMessages || this.backend !== 'pi-session-manager') return
    while (this.transcriptTasks.size) await Promise.allSettled([...this.transcriptTasks])
    await this.integration?.flush?.()
    await this.cb.onUiMessages(this.uiMessages)
  }

  private async writeSessionState<T>(operation: () => Promise<T>): Promise<T> {
    return this.integration?.withWriter ? this.integration.withWriter(operation) : operation()
  }

  private toolFailure(reason: string): AgentToolResult<any> {
    return { content: [{ type: 'text', text: reason }], details: { ok: false }, isError: true }
  }

  private budgetExceeded(): boolean {
    return Boolean(this.budgetStop || (this.taskBudget && (this.taskBudget.requests >= this.cfg.runtime.maxTurns || budgetTokens(this.taskBudget) >= this.cfg.runtime.tokenBudget)))
  }

  private syncBudget(): void {
    if (!this.run || !this.taskBudget || this.taskBudget.runId !== this.run.id) return
    this.run = { ...this.run, budget: { ...this.taskBudget }, usage: {
      input: this.taskBudget.input, output: this.taskBudget.output,
      cacheRead: this.taskBudget.cacheRead, cacheWrite: this.taskBudget.cacheWrite,
      cost: (this.run.usage?.cost ?? 0)
    } } as BudgetRun
    this.persistRun()
  }

  /** A request is settled once, at message_end (and defensively at finishTurn), never after agent_end. */
  private settleUsage(msg: AssistantMessage): void {
    // The SDK converts transformContext exceptions into a fresh assistant error message.
    // Mark that local failure before message_end persistence; it never reached the provider.
    if (this.contextLocalBlocked && msg?.role === 'assistant') {
      this.contextLocalBlocked = false
      ;(msg as any).localRequestBlocked = true
    }
    if (!msg || msg.role !== 'assistant' || this.settledMessages.has(msg) || (msg as any).localRequestBlocked) return
    this.settledMessages.add(msg)
    if (this.run) {
      this.taskBudget = addBudgetMessage(this.taskBudget?.runId === this.run.id ? this.taskBudget : emptyTaskBudget(this.run.id), msg, this.requestTokens)
      this.syncBudget()
    }
    const usage = msg.usage
    if (!usage) return
    const step = { input: usage.input ?? 0, output: usage.output ?? 0, cacheRead: usage.cacheRead ?? 0, cacheWrite: usage.cacheWrite ?? 0 }
    const counted = Object.values(step).some((n) => n > 0) || msg.stopReason !== 'error'
    if (counted) this.lastRequest = step
    // Billing is settled strictly once in the shared request stream, including SDK summary attempts.
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) this.turnUsage[key] += step[key]
    for (const key of ['cacheWrite1h', 'reasoning', 'imageOutput'] as const) this.turnUsage[key] = (this.turnUsage[key] ?? 0) + (usage[key] ?? 0)
    this.turnUsage.costFromProvider = (this.turnUsage.costFromProvider ?? 0) + (usage.cost?.total ?? 0)
    if (this.run && usage.cost?.total) { this.run = { ...this.run, usage: { ...this.run.usage!, cost: (this.run.usage?.cost ?? 0) + usage.cost.total } }; this.persistRun() }
  }

  private async beforeTool(ctx: BeforeToolCallContext, signal?: AbortSignal): Promise<BeforeToolCallResult | undefined> {
    const { toolCall } = ctx
    let reason = ''
    let terminate = false
    const tool = this.allTools.find((t) => t.name === toolCall.name)
    if (signal?.aborted || this.turnAborted) reason = '工具调用已取消'
    else if (this.permission === 'plan') reason = '计划模式：本轮只出方案，工具调用被拦截'
    else if (!tool || this.disabledTools.has(toolCall.name)) reason = '工具不存在或已被停用'
    else if (this.approvedArgs.has(toolCall.id)) reason = '重复工具调用ID，拒绝覆盖待执行批准'
    else if (this.budgetExceeded()) { reason = '当前任务预算已到，停止继续调用工具'; terminate = true }
    let snapshot: Record<string, unknown> = {}
    if (!reason && tool) {
      try {
        snapshot = immutableArgs(ctx.args ?? toolCall.arguments)
        validateToolArguments(tool, { ...toolCall, arguments: snapshot } as never)
        for (const key of ['path', 'source', 'target']) if (typeof snapshot[key] === 'string') {
          const resolved = resolveInRoots(snapshot[key] as string, this.roots)
          if (!resolved.ok) { reason = resolved.reason; break }
        }
      } catch (error) { reason = `工具参数校验失败：${String((error as Error)?.message ?? error)}` }
    }
    if (!reason) this.getExecutionContext(toolCall.id)
    if (!reason && tool) {
      const readonly = READONLY_TOOLS.has(tool.name) || (this.externalTools.has(tool.name) && tool.replay === 'safe')
      const externalWrite = this.externalTools.has(tool.name) && tool.replay !== 'safe'
      const confirm = externalWrite || (this.permission === 'confirm' ? !readonly : this.permission === 'auto' ? HIGH_RISK_TOOLS.has(tool.name) : false)
      if (confirm) {
        const ok = await this.cb.onConfirm({ name: tool.name, args: snapshot, ...(this.run ? { runId: this.run.id } : {}) })
        this.emitRunEvent('approval', { tool: tool.name, ok })
        if (!ok) reason = '用户拒绝执行该操作'
      }
      // Revocation and cancellation while the approval dialog was open are effective too.
      if (!reason && (signal?.aborted || this.turnAborted)) reason = '工具调用已取消'
      if (!reason && this.disabledTools.has(tool.name)) reason = '工具已被停用'
      if (!reason && this.permission === 'plan') reason = '计划模式：工具调用被拦截'
      if (!reason && this.budgetExceeded()) { reason = '当前任务预算已到'; terminate = true }
    }
    if (reason) {
      this.log(`${toolCall.name} 被阻断：${reason}`)
      this.emitRunEvent('tool_end', { tool: toolCall.name, toolCallId: toolCall.id, blocked: true, isError: true, reason })
      void auditToolCall({ at: Date.now(), tool: toolCall.name, args: JSON.stringify(snapshot).slice(0, 400), isError: true, contentChars: reason.length, truncated: false })
      return { block: true, reason, ...(terminate ? { terminate } : {}) }
    }
    this.approvedArgs.set(toolCall.id, { name: toolCall.name, args: snapshot })
    return undefined
  }

  private async afterTool(ctx: AfterToolCallContext): Promise<undefined> {
    const chars = resultText(ctx.result).length
    void auditToolCall({ at: Date.now(), tool: ctx.toolCall.name, args: JSON.stringify(ctx.args ?? {}).slice(0, 400), isError: ctx.isError || Boolean(ctx.result.isError), contentChars: chars, truncated: false })
    // Raw tool results remain complete. Only the derived request context is trimmed.
    return undefined
  }

  /** Resolve only host-owned provenance; arguments and caller-supplied owner IDs are never authoritative. */
  getExecutionContext(toolCallId?: string): Readonly<AcademicExecutionContext> {
    const id = toolCallId ?? this.executionIds.at(-1)
    if (id && this.executionContexts.has(id)) return this.executionContexts.get(id)!
    const entry = id ? [...this.historyManager.getBranch()].reverse().find((item) => item.type === 'message' &&
      item.message.role === 'assistant' && item.message.content.some((part) => part.type === 'toolCall' && part.id === id)) : undefined
    const message = entry?.type === 'message' ? entry.message : undefined
    const requestId = message ? this.requestByMessage.get(message) : undefined
    const context = Object.freeze({ ...(id ? { toolCallId: id } : {}),
      ...(this.sessionId ? { sessionId: this.sessionId } : {}), ...(this.run ? { taskRunId: this.run.id } : {}),
      ...(entry ? { sdkEntryId: entry.id } : {}), ...(requestId ? { requestId } : {}) })
    if (id) this.executionContexts.set(id, context)
    return context
  }

  /** External orchestration and codemode must use this entry, never tool.execute directly. */
  async executeApprovedTool(name: string, args: Record<string, unknown>, signal?: AbortSignal, identity: string | AcademicExecutionContext = `nested-${randomUUID()}`): Promise<AgentToolResult<any>> {
    const id = typeof identity === 'string' ? identity : identity.toolCallId ?? `nested-${randomUUID()}`
    const parentId = typeof identity === 'string' ? this.executionIds.at(-1) : identity.parentToolCallId ?? this.executionIds.at(-1)
    const parent = parentId ? this.getExecutionContext(parentId) : this.getExecutionContext()
    if (!this.executionContexts.has(id)) this.executionContexts.set(id, Object.freeze({ ...parent, toolCallId: id,
      ...(parentId ? { parentToolCallId: parentId } : {}) }))
    const tool = this.allTools.find((t) => t.name === name)
    if (name === 'run_code' || /workflow/i.test(name) || (this.executionStack.includes(name) && tool?.replay !== 'safe')) {
      const result = this.toolFailure('禁止编排工具递归或工作流与run_code互调')
      this.emitRunEvent('tool_end', { tool: name, toolCallId: id, isError: true, blocked: true, reason: 'recursive_orchestration' })
      return result
    }
    const toolCall = { type: 'toolCall' as const, id, name, arguments: args } as BeforeToolCallContext['toolCall']
    const context = { messages: this.agent.state.messages, tools: this.agent.state.tools }
    const assistantMessage = { role: 'assistant', content: [toolCall] } as AssistantMessage
    const started = Date.now()
    const blocked = await this.beforeTool({ assistantMessage, toolCall, args, context }, signal ?? this.agent.signal)
    if (blocked?.block || !tool) return this.toolFailure(blocked?.reason ?? '工具不存在')
    let result: AgentToolResult<any>
    try { result = await tool.execute(id, args as never, signal ?? this.agent.signal) }
    catch (error) { result = this.toolFailure(String((error as Error)?.message ?? error)) }
    if (signal?.aborted || this.agent.signal?.aborted) result = this.toolFailure('工具调用已取消')
    await this.afterTool({ assistantMessage, toolCall, args, context, result, isError: Boolean(result.isError) })
    const durationMs = Date.now() - started
    this.emitRunEvent('tool_end', { tool: name, toolCallId: id, nested: true, isError: Boolean(result.isError), durationMs, contentChars: resultText(result).length })
    recordTool({ tool: name, durationMs, isError: Boolean(result.isError) })
    return result
  }

  private withRequestBudget(model: Model<Api>, context: any, options: any, stream: (context: any) => any): ReturnType<typeof createAssistantMessageEventStream> {
    const out = createAssistantMessageEventStream()
    const redactor = createRequestRedactor(options, { apiKey: this.cfg.llm.apiKey,
      authToken: this.cfg.runtime.remoteToken, headers: headerParams(this.cfg.runtime.headers) })
    const fail = (reason: string): void => {
      reason = redactor.text(reason)
      const message = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, content: [], timestamp: Date.now(), stopReason: options?.signal?.aborted ? 'aborted' : 'error', errorMessage: reason,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, localRequestBlocked: true } as AssistantMessage
      out.push({ type: 'error', reason: message.stopReason as 'error' | 'aborted', error: message }); out.end(message)
    }
    void (async () => {
      let receipt: Awaited<ReturnType<typeof beginRequest>> | undefined
      let terminal = false
      try {
        await this.recoveryReady
        await this.runPersistChain
        if (this.isDisposing || options?.signal?.aborted || (this.turnAborted && this.requestPurpose !== 'branch-summary' && !this.manualCompaction)) { fail('请求已取消'); return }
        if (this.budgetExceeded()) { this.budgetStop = '当前任务预算已到，未发起新请求'; fail(this.budgetStop); return }
        this.requestTokens = estimateTokens(context?.messages ?? [])
        const metadata = this.high?.requestMetadata ?? { purpose: 'conversation', attempt: 0 }
        const purpose = this.requestPurpose === 'branch-summary' ? 'branch-summary' : metadata.purpose
        const loader = this.integration?.resourceLoader as ResourceLoader & {
          projectSystemPrompt?: (prompt: string) => string
          projectRequestContext?: (messages: readonly any[]) => Promise<any[]>
        } | undefined
        const projected = { ...context,
          ...(loader?.projectRequestContext ? { messages: await loader.projectRequestContext(context.messages ?? []) } : {}),
          ...(typeof context.systemPrompt === 'string' && loader?.projectSystemPrompt ? { systemPrompt: loader.projectSystemPrompt(context.systemPrompt) } : {}) }
        receipt = await beginRequest({ sessionId: this.sessionId, taskRunId: this.run?.id, provider: model.provider, model: model.id,
          purpose, attempt: metadata.attempt, inputEstimate: this.requestTokens })
        for await (const raw of await stream(projected)) {
          // Includes proxy/custom streams; clean errors before receipts, SDK persistence and UI callbacks.
          const event = raw.type === 'error' ? redactor.value(raw) : raw
          if (event.type === 'done' || event.type === 'error') {
            const message = event.type === 'done' ? event.message : event.error
            this.requestByMessage.set(message, receipt.requestId)
            const settled = await settleRequest(receipt, message, { costFromProvider: message.usage?.cost?.total })
            this.compactionReceipt(settled, (message.usage?.cost as { totalFromProvider?: boolean } | undefined)?.totalFromProvider === true)
            this.settleUsage(message)
            await this.runPersistChain
            terminal = true
            out.push(event)
            out.end(message)
            return
          }
          out.push(event)
        }
        throw new Error('模型流意外结束')
      } catch (error) {
        if (receipt && !terminal) {
          try {
            const settled = await settleRequest(receipt)
            this.compactionReceipt(settled)
            const usage = settled.usage
            this.settleUsage({ role: 'assistant', api: model.api, provider: model.provider, model: model.id, content: [], timestamp: Date.now(),
              stopReason: options?.signal?.aborted ? 'aborted' : 'error', usage: { input: usage?.input ?? 0, output: usage?.output ?? 0,
                cacheRead: usage?.cacheRead ?? 0, cacheWrite: usage?.cacheWrite ?? 0, totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: usage?.costFromProvider ?? 0 } } } as AssistantMessage)
            await this.runPersistChain
          } catch (settlementError) {
            this.budgetStop = `请求结算未完成，停止后续请求：${String((settlementError as Error)?.message ?? settlementError)}`
          }
        }
        fail(this.budgetStop || String((error as Error)?.message ?? error))
      }
    })()
    return out
  }

  /** 当前任务账（主进程可读，渲染端通过 onRun 事件同步） */
  get currentRun(): TaskRun | null {
    return this.run
  }

  /** 配置变更导致会话重建时，要跟着带走的运行状态：作者停用过的工具 */
  captureRuntimeState(): SessionRuntimeState {
    return { disabledTools: [...this.disabledTools],
      ...(this.queueItems.length ? { queueItems: this.queueItems.map((item) => ({ ...item })) } : {}),
      ...(this.taskBudget ? { budget: { ...this.taskBudget } } : {}),
      ...(this.contextState ? { context: structuredClone(this.contextState) } : {}),
      ...(Object.keys(this.codemodeStore).length ? { codemodeStore: structuredClone(this.codemodeStore) } : {}) }
  }

  /** Old callers with only disabledTools remain valid. Re-adoption never duplicates a queue item. */
  adoptRuntimeState(state: unknown): void {
    if (!state || typeof state !== 'object') return
    const saved = state as Partial<SessionRuntimeState>
    if (Array.isArray(saved.disabledTools)) for (const name of saved.disabledTools) if (typeof name === 'string') this.setToolEnabled(name, false)
    if (saved.context?.version === 1) this.contextState = structuredClone(saved.context)
    if (saved.codemodeStore && typeof saved.codemodeStore === 'object' && !Array.isArray(saved.codemodeStore)) {
      const serialized = JSON.stringify(saved.codemodeStore)
      if (serialized.length <= 1_048_576) this.codemodeStore = JSON.parse(serialized)
    }
    if (saved.budget?.runId && (!this.run || saved.budget.runId === this.run.id) &&
      (!this.taskBudget || saved.budget.runId === this.taskBudget.runId)) {
      const restored = restoreBudget({ id: saved.budget.runId, prompt: this.run?.prompt ?? '', createdAt: this.run?.createdAt ?? 0,
        budget: saved.budget, usage: this.run?.usage }, this.messages)
      // Activation may already have recovered requests missing from the transcript.
      // Carrying an older product snapshot must never lower those receipt high-water marks.
      if (this.taskBudget) for (const key of ['requests', 'input', 'output', 'cacheRead', 'cacheWrite', 'estimatedTokens'] as const) {
        restored[key] = Math.max(restored[key], this.taskBudget[key])
      }
      this.taskBudget = restored
      this.syncBudget()
    }
    const consumed = new Set(this.messages.map((m: any) => m?.queueId).filter(Boolean))
    if (Array.isArray(saved.queueItems)) for (const raw of saved.queueItems) {
      if (!raw || typeof raw.id !== 'string' || typeof raw.text !== 'string' || !['steer', 'followUp'].includes(raw.kind) || !['queued', 'consumed', 'removed'].includes(raw.status) || this.queueItems.some((item) => item.id === raw.id)) continue
      const item: SessionQueueItem = { id: raw.id, text: raw.text, kind: raw.kind, at: Number.isFinite(raw.at) ? raw.at : Date.now(), status: consumed.has(raw.id) ? 'consumed' : raw.status }
      this.queueItems.push(item)
      if (item.status === 'queued') this.enqueueItem(item)
    }
  }

  /**
   * 恢复会话时接回最后一条未完成任务；没有就保持空，下一次 prompt 新建。
   * 接回之前先核实上次被中断的步骤（v11 A-06）：把「已核实」的结果补进 transcript，
   * 模型续跑时知道原始请求，也知道哪些步骤不用重做。
   */
  async restoreTaskRun(): Promise<TaskRun | null> {
    await this.recoveryReady
    return this.run
  }

  private async restoreTaskRunState(): Promise<TaskRun | null> {
    if (!this.sessionId) return null
    // Recovery is an activation barrier, before prompt can replace the open run.
    await recoverPendingRequests({ sessionId: this.sessionId })
    const reconciled = await this.reconcileInterruptedTools()
    const run = await latestOpenTask(this.sessionId)
    if (!run) return null
    this.run = run
    this.taskBudget = restoreBudget(run as BudgetRun, this.messages)
    const receipts = await listRequestReceipts({ sessionId: this.sessionId, taskRunId: run.id })
    const recovered = emptyTaskBudget(run.id)
    for (const receipt of receipts) {
      if (receipt.status !== 'settled' || !receipt.usage) throw new Error('请求恢复未完成，禁止新请求')
      recovered.requests++
      const row = receipt.usage
      // Estimated ledger rows store inputEstimate in input for cost estimation, not provider usage.
      if (row.estimated) recovered.estimatedTokens += Math.max(1,
        row.input + row.output + row.cacheRead + row.cacheWrite || receipt.inputEstimate || 0)
      else for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) recovered[key] += row[key]
    }
    for (const key of ['requests', 'input', 'output', 'cacheRead', 'cacheWrite', 'estimatedTokens'] as const) {
      this.taskBudget[key] = Math.max(this.taskBudget[key], recovered[key])
    }
    // A repeated activation rebuilds from all receipts; a crash after receipt settlement cannot reset budget.
    const restored: BudgetRun = { ...run, budget: { ...this.taskBudget }, usage: { ...run.usage,
      input: this.taskBudget.input, output: this.taskBudget.output,
      cacheRead: this.taskBudget.cacheRead, cacheWrite: this.taskBudget.cacheWrite,
      cost: run.usage?.cost ?? 0 } }
    this.run = restored
    await taskStore().save(restored)
    // 任务账上停在「执行中」的那几步，按核实结论结算，控制台不再显示一条永远在跑的步骤
    let settled: TaskRun = restored
    for (const call of reconciled) {
      const step = settled.steps.find((s) => s.toolCallId === call.id && s.status === 'running')
      if (!step) continue
      try {
        settled = endRunStep(settled, step.id, 'failed', { detail: `运行中断；${call.summary}` })
      } catch {
        /* 已结算的步骤跳过 */
      }
    }
    if (settled !== run) {
      this.run = settled
      await taskStore().save(settled)
    }
    this.cb.onRun?.({ run: settled })
    this.log(`接回未完成任务 ${settled.id}（${settled.status}，${settled.steps.length} 步）`)
    return settled
  }

  /**
   * 上次运行在执行工具途中被关掉：transcript 末尾有「调用了、没有结果」的步骤。
   * 逐个按真实副作用核实，结论作为工具结果补进 transcript——
   * 模型据此跳过已完成的步骤、重做没做的步骤，而不是盲目重跑或凭空假设。
   * 返回这次补上的核实结果，调用方据此结算任务账。
   */
  private async reconcileInterruptedTools(): Promise<Array<{ id: string; summary: string }>> {
    const dangling = danglingToolCalls(this.messages)
    if (!dangling.length) return []
    const out: Array<{ id: string; summary: string }> = []
    for (const call of dangling) {
      const check = await verifyInterruptedStep(call.name, call.args).catch(() => ({
        state: 'unknown' as const,
        detail: '核实时出错'
      }))
      await this.writeSessionState(async () => this.high!.appendMessage({
        role: 'toolResult',
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: 'text', text: stepCheckText(check) }],
        isError: false,
        timestamp: Date.now()
      }))
      out.push({ id: call.id, summary: `已核实：${check.state === 'done' ? '这一步已完成' : check.state === 'not-done' ? '这一步未执行' : '结果不确定'}（${check.detail}）` })
      this.log(`上次运行中断，已核实步骤 ${call.name}（${call.id}）：${check.state}`)
    }
    await this.cb.onTranscript?.(this.messages)
    return out
  }

  /** 取消当前任务：终态，不能再续；同时停掉正在跑的 agent。 */
  cancelRun(): boolean {
    if (!this.run || this.run.status === 'done' || this.run.status === 'cancelled') return false
    try {
      const from = this.run.status
      this.run = transitionTaskRun(this.run, 'cancelled')
      this.emitRunEvent('status', { from, to: 'cancelled', reason: '用户取消' })
      this.persistRun()
      this.cb.onRun?.({ run: this.run })
      this.stopSdk()
      return true
    } catch (err) {
      this.log(`取消失败：${String((err as Error)?.message ?? err)}`)
      return false
    }
  }

  private persistRun(): void {
    const run = this.run
    if (!run) return
    this.runPersistChain = this.trackShutdownFinalizer(this.runPersistChain
      .then(() => taskStore().save(run)))
      .catch((err) => this.log(`任务账落盘失败：${String((err as Error)?.message ?? err)}`))
  }

  private emitRunEvent(
    type: RunEvent['type'],
    data?: Record<string, unknown>,
    stepId?: string
  ): void {
    const run = this.run
    if (!run) return
    const event = eventOf(run, type, data, stepId)
    this.run = { ...run, eventCount: event.seq, updatedAt: event.at }
    void this.trackShutdownFinalizer(taskStore()
      .appendEvent(event))
      .catch((err) => this.log(`任务事件落盘失败：${String((err as Error)?.message ?? err)}`))
    this.persistRun()
    this.cb.onRun?.({ run: this.run, event })
  }

  private setRunStatus(next: TaskRun['status'], error?: string): void {
    const run = this.run
    if (!run || run.status === next) return
    try {
      const from = run.status
      this.run = transitionTaskRun(run, next, error ? { error } : undefined)
      this.emitRunEvent('status', { from, to: next, ...(error ? { error } : {}) })
    } catch (err) {
      this.log(`任务状态拒绝：${String((err as Error)?.message ?? err)}`)
    }
  }

  /** 新任务：用户每次发问都开一条任务账，标题取首行，正文留全文 */
  private startRun(text: string): void {
    const now = Date.now()
    const title = String(text ?? '').trim().split('\n')[0].slice(0, 80) || '未命名任务'
    const created = createTaskRun({
      sessionId: this.sessionId ?? 'ephemeral',
      title,
      prompt: String(text ?? ''),
      now
    })
    this.run = transitionTaskRun(created, 'running', { now })
    this.taskBudget = emptyTaskBudget(this.run.id)
    this.budgetStop = undefined
    this.syncBudget()
    this.stepByTool.clear()
    this.emitRunEvent('created', { prompt: this.run.prompt })
    this.emitRunEvent('status', { from: 'plan', to: 'running' })
  }

  /** 续跑：暂停/失败的任务原地复活，不新建、不重跑已完成步骤 */
  private resumeRun(): void {
    if (!this.run) {
      this.startRun('继续上次任务')
      return
    }
    if (this.run.status === 'running') return
    try {
      const from = this.run.status
      this.run = transitionTaskRun(this.run, 'running')
      this.emitRunEvent('resume', { from })
    } catch (err) {
      this.log(`续跑被拒：${String((err as Error)?.message ?? err)}`)
    }
  }

  /** 结算任务：出错先 failed，用户停止记 paused（还能续），正常收尾 done */
  private finishRun(status: 'done' | 'failed' | 'paused', error?: string): void {
    if (!this.run) return
    this.syncBudget()
    if (this.run.status === status) {
      this.persistRun()
      this.cb.onRun?.({ run: this.run })
      return
    }
    this.setRunStatus(status, error)
    this.cb.onRun?.({ run: this.run })
  }

  async prompt(text: string, images?: { data: string; mimeType: string }[], request?: PromptRequest): Promise<void> {
    await this.ready()
    if (this.isDisposing) throw new Error('会话正在关闭，不能启动新回合')
    this.turns = 0
    this.startRun(text)
    this.beginTurn()
    const sid = this.sessionId ?? 'adhoc'
    let committed = false
    try {
      await this.telemetry.startSpan(
        { name: 'chat.turn', attributes: { session: sid, model: this.model.id, kind: 'prompt' } },
        async (span) => {
          this.turnSpan = span
          try {
            const high = await this.highReady
            await this.writeSessionState(() => high.prompt(text, images?.length ? { images: images.map((image) => ({ type: 'image' as const, ...image })) } : undefined, request))
            committed = true
          } finally {
            this.turnSpan = null
          }
        }
      )
    } catch (err: any) {
      this.log(`prompt 异常 ${err?.message ?? err}`)
      this.completeTurn(String(err?.message ?? err))
    }
    if (committed) await this.publishSettledUi()
    if (this.telemetryOn) {
      void this.trackShutdownFinalizer(flushTrace(this.telemetry, sid, this.traceCount).then((n) => {
        this.traceCount = n
      }))
    }
  }

  private enqueueItem(item: SessionQueueItem): void {
    const message = { role: 'user', content: item.text, timestamp: item.at, queueId: item.id } as never
    if (item.kind === 'steer') this.agent.steer(message)
    else this.agent.followUp(message)
  }

  /** Queue identity is attached to the actual SDK user message, not guessed from duplicate text. */
  private queueInstruction(kind: SessionQueueItem['kind'], text: string): boolean {
    const clean = text.trim()
    if (!clean) return false
    const item: SessionQueueItem = { id: randomUUID(), kind, text: clean, at: Date.now(), status: 'queued' }
    this.queueItems.push(item)
    this.enqueueItem(item)
    this.log(`${kind === 'steer' ? '插话' : '追加'}：${clean.slice(0, 80)}`)
    return true
  }

  steer(text: string): boolean { return this.queueInstruction('steer', text) }
  followUp(text: string): boolean { return this.queueInstruction('followUp', text) }

  /** Snapshot *actual* pending SDK queues using only synchronous public APIs. Drained messages are not requeued. */
  private pendingQueueMessages(): any[] {
    const steeringMode = this.agent.steeringMode, followUpMode = this.agent.followUpMode
    this.agent.steeringMode = 'all'; this.agent.followUpMode = 'all'
    const first = this.agent.peekQueuedMessages() as any[]
    const kind = this.queueItems.find((item) => item.id === first[0]?.queueId)?.kind
    let pending = first
    if (kind === 'steer') {
      this.agent.clearSteeringQueue()
      pending = [...first, ...this.agent.peekQueuedMessages()]
      for (const message of first) this.agent.steer(message)
    }
    this.agent.steeringMode = steeringMode; this.agent.followUpMode = followUpMode
    return pending
  }

  removeQueued(id: string): boolean {
    const item = this.queueItems.find((q) => q.id === id && q.status === 'queued')
    if (!item) return false
    const pending = this.pendingQueueMessages()
    if (!pending.some((m) => m.queueId === id)) return false
    this.agent.clearAllQueues()
    for (const message of pending) {
      if (message.queueId === id) continue
      const kind = this.queueItems.find((q) => q.id === message.queueId)?.kind
      if (kind === 'steer') this.agent.steer(message)
      else this.agent.followUp(message)
    }
    item.status = 'removed'
    return true
  }

  clearQueues(): void {
    const ids = new Set(this.pendingQueueMessages().map((m) => m.queueId))
    this.agent.clearAllQueues()
    for (const item of this.queueItems) if (ids.has(item.id)) item.status = 'removed'
    this.log('已清空插话/追加队列')
  }

  queueStatus(): { queued: number; preview: string; items: SessionQueueItem[] } {
    const pending = this.queueItems.filter((q) => q.status === 'queued')
    return { queued: pending.length, preview: pending.map((q) => q.text).join(' / ').slice(0, 120), items: this.queueItems.map((q) => ({ ...q })) }
  }

  /** 会话内热换模型：不重建 Agent，历史、工具、缓存都保留 */
  async setModel(model: Model<Api>): Promise<void> {
    const high = await this.highReady
    const next = modelForSession(model, this.samplingByThinking)
    await this.writeSessionState(() => high.setModel(next))
    this.model = next
    this.log(`会话内热换模型：${model.provider}/${model.id}`)
  }

  /** 会话内热换思考档，SDK负责持久化配置事件。 */
  async setThinking(level: ThinkingLevel | 'off'): Promise<void> {
    const high = await this.highReady
    await this.writeSessionState(async () => high.setThinkingLevel(level as never))
    this.log(`会话内思考档切换为 ${level}`)
  }

  /** 追加/替换一段命名系统提示词；null 表示移除该段 */
  async setSection(name: string, content: string | null): Promise<void> {
    const clean = String(name ?? '').trim()
    if (!clean) return
    const high = await this.highReady
    await this.writeSessionState(async () => {
      this.historyManager.appendCustomEntry('host.system-section', { name: clean, content })
      if (content === null) this.systemSections.delete(clean)
      else this.systemSections.set(clean, content)
    })
    high.rebuildContext()
    this.log(`系统提示词 section ${clean} ${content === null ? '已移除' : '已更新'}`)
  }

  /** 阶段化工具体：停用/启用单个工具，Agent 会把差异作为 system 消息告诉模型 */
  setToolEnabled(name: string, enabled: boolean): boolean {
    if (!this.allTools.some((tool) => tool.name === name)) return false
    if (enabled) this.disabledTools.delete(name)
    else this.disabledTools.add(name)
    this.agent.state.tools = this.allTools.filter((tool) => !this.disabledTools.has(tool.name))
    this.log(`工具 ${name} ${enabled ? '启用' : '停用'}`)
    return true
  }

  /**
   * 单条工具重试（6-11）：只允许只读工具——写操作重试会绕过确认流程，不能在这里悄悄执行。
   * 返回给渲染端的预览文本，UI 就地更新那一行，不再新起一轮对话。
   */
  async retryTool(
    name: string,
    args: Record<string, unknown>
  ): Promise<{ ok: boolean; text?: string; error?: string; isError?: boolean }> {
    const tool = this.allTools.find((t) => t.name === name && !this.disabledTools.has(name))
    if (!tool) return { ok: false, error: '工具不存在或已被停用' }
    if (!READONLY_TOOLS.has(name)) return { ok: false, error: '写操作不在这里重试：请直接重发那条请求，确认卡会重新出现' }
    try {
      const started = Date.now()
      const res = await this.executeApprovedTool(name, args, undefined, `retry-${started}`)
      const text = (res.content ?? [])
        .map((c) => (c && typeof c === 'object' && 'text' in c ? String((c as { text?: string }).text ?? '') : ''))
        .join('\n')
        .trim()
      const isError = Boolean((res as { isError?: boolean }).isError)
      return { ok: !isError, isError, text: text || (isError ? '工具返回失败，但没有给出原因' : '（无输出）') }
    } catch (e) {
      return { ok: false, isError: true, error: `重试失败：${String((e as Error)?.message ?? e)}` }
    }
  }

  /** 自定义通知消息：UI 可见，convertToLlm 会转成一条简短用户通知 */
  async addNotice(content: string, level: 'info' | 'warn' | 'error' = 'info'): Promise<void> {
    const text = String(content ?? '').trim()
    if (!text) return
    const high = await this.highReady
    await this.writeSessionState(() => high.appendNotice(text, level))
    await this.cb.onTranscript?.(this.messages)
  }

  async waitForIdle(): Promise<void> {
    const high = await this.highReady
    await high.waitForIdle()
    await this.runPersistChain
    await this.integration?.flush?.()
  }

  /** 从现有 transcript 续跑：abort 或报错后的半截回答可以接着写 */
  async continueRun(): Promise<void> {
    await this.ready()
    if (this.isDisposing) throw new Error('会话正在关闭，不能继续回合')
    if (this.agent.state.isStreaming) throw new Error('任务正在运行，不能重复继续')
    if (this.run && ['done', 'cancelled'].includes(this.run.status)) throw new Error('任务已结束，不能继续')
    this.turns = 0
    this.resumeRun()
    this.beginTurn()
    const sid = this.sessionId ?? 'adhoc'
    let committed = false
    try {
      this.log('从断点续写')
      await this.telemetry.startSpan(
        { name: 'chat.turn', attributes: { session: sid, model: this.model.id, kind: 'continue' } },
        async (span) => {
          this.turnSpan = span
          try {
            // pi 的 continue() 只接受 user / tool-result 结尾；暂停时 transcript
            // 常停在 assistant（工具已跑完、回答写到一半）。这时补一条明确的
            // 继续指令，既满足协议，也让模型知道不要重跑已完成的步骤。
            const last = this.agent.state.messages[this.agent.state.messages.length - 1] as { role?: string; stopReason?: string } | undefined
            if (last?.role === 'assistant' && last.stopReason === 'stop') {
              // 最后一条回复是完整的（应用在收尾前被关掉）：没有可续的内容，直接把这一轮结掉，
              // 再让模型「继续」只会多写一段没人要的话
              this.log('最后一条回复已完整，无需续写')
              this.finishRun('done')
              this.cb.onDone({ usage: { ...this.turnUsage }, seq: this.seq, finishReason: 'stop', text: '' })
              return
            }
            const high = await this.highReady
            if (last?.role === 'assistant') {
              await this.writeSessionState(() => high.prompt('继续（从暂停处接着写，不要重跑已经完成的工具步骤，只补完未完成的内容）'))
            } else {
              await this.writeSessionState(() => high.continue())
            }
            committed = true
          } finally {
            this.turnSpan = null
          }
        }
      )
    } catch (err: any) {
      this.log(`续写异常 ${err?.message ?? err}`)
      this.completeTurn(String(err?.message ?? err))
    }
    if (committed) await this.publishSettledUi()
    if (this.telemetryOn) {
      void this.trackShutdownFinalizer(flushTrace(this.telemetry, sid, this.traceCount).then((n) => {
        this.traceCount = n
      }))
    }
  }

  private appendDraft(delta: string): void {
    if (!this.draftPath) return
    this.draftText += delta
    if (this.draftTimer) return
    this.draftTimer = setTimeout(() => {
      this.draftTimer = undefined
      const file = this.draftPath
      const text = this.draftText
      if (!file) return
      void fs
        .mkdir(path.dirname(file), { recursive: true })
        .then(() => fs.writeFile(file, text, 'utf-8'))
        .catch(() => undefined)
    }, 500)
  }

  private clearDraft(): void {
    if (this.draftTimer) {
      clearTimeout(this.draftTimer)
      this.draftTimer = undefined
    }
    this.draftText = ''
    if (this.draftPath) void fs.unlink(this.draftPath).catch(() => undefined)
  }

  inspect(): {
    backend: 'pi-session-manager' | 'legacy'
    sdkSessionId: string
    leafId: string | null
    thinkingLevel: string
    systemPrompt: string
    model: string
    tools: string[]
    allTools: { name: string; label: string; enabled: boolean }[]
    messages: number
    pendingToolCalls: number
    isStreaming: boolean
    queue: { queued: number; preview: string }
  } {
    const state = this.agent.state as any
    return {
      backend: this.backend,
      sdkSessionId: this.historyManager.getSessionId(),
      leafId: this.historyManager.getLeafId(),
      thinkingLevel: state.thinkingLevel,
      systemPrompt: getCurrentSystemPrompt((state.messages ?? []) as never) || String(state.systemPrompt ?? ''),
      model: `${state.model?.provider ?? this.model.provider}/${state.model?.id ?? this.model.id}`,
      tools: (state.tools ?? []).map((t: any) => String(t.name)),
      allTools: this.allTools.map((tool) => ({
        name: tool.name,
        label: tool.label,
        enabled: !this.disabledTools.has(tool.name)
      })),
      messages: (state.messages ?? []).length,
      pendingToolCalls: (state.pendingToolCalls ?? []).length,
      isStreaming: Boolean(state.isStreaming),
      queue: this.queueStatus()
    }
  }

  setPermission(mode: PermissionMode): void {
    this.permission = mode
    this.log(`任务权限切换为 ${mode}`)
  }

  private stopSdk(): void {
    this.turnAborted = true
    this.high?.abortCompaction()
    this.high?.abortBranchSummary()
    this.high?.abortRetry()
    if (this.high) void this.high.sdk.abort().catch((error) => this.log(`停止高层会话失败：${String(error?.message ?? error)}`))
    else this.agent.abort()
  }

  abort(): void {
    // An active turn settles its status once the SDK reports whether stopping won
    // or a real error arrived; pre-emptive paused would reject a later failed state.
    if (this.turnFinished) this.setRunStatus('paused')
    this.stopSdk()
  }

  async dispose(): Promise<void> {
    if (!this.disposePromise) {
      this.disposePromise = (async () => {
        this.stopSdk()
        const high = await this.highReady
        await high.waitForIdle()
        await this.runPersistChain
        await this.integration?.flush?.()
        this.unsubscribeAgent?.()
        high.dispose()
        this.clearDraft()
        this.integration?.close?.()
        ChatSession.liveInstances.delete(this)
      })()
      // A transient flush/close failure must keep the runtime retained and retryable.
      void this.disposePromise.catch(() => { this.disposePromise = undefined })
    }
    return this.disposePromise
  }

  /** 新一轮开始：序号 +1、清空全文缓冲、重置停止标记 */
  private beginTurn(): void {
    // 用时间戳做基准：换模型会重建 ChatSession，实例内的计数器会归零，
    // 但渲染端记的是上一轮的大序号——只用自增会把新一轮的增量当成迟到全丢掉。
    this.seq = Math.max(this.seq + 1, Date.now())
    this.turnText = ''
    this.turnUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    this.turnFinished = false
    this.turnAborted = false
    this.contextLocalBlocked = false
    this.budgetStop = undefined
    this.lastRequest = undefined
  }

  /** 结束原因：确认的主动取消优先，其余报错 > 主动停止 > token 上限 > 正常收尾（见 shared/turn） */
  private finishReasonOf(error?: string, last?: AssistantMessage): FinishReason {
    const reason = String((last as { stopReason?: string } | undefined)?.stopReason ?? '')
    return judgeFinishReason(error, this.turnAborted, reason)
  }

  /**
   * 撤销最后一轮：删掉末尾的助手回复和它对应的那条用户消息。
   * 「重试」和「改了再发」都靠它，否则模型会看到两条一样的提问。
   */
  rewindLastTurn(): boolean {
    const users = this.messages.filter((m: any) => m?.role === 'user').length
    return users > 0 && this.rewindToUserCount(users - 1) > 0
  }

  /** 删中间某条：按用户轮次边界裁剪，工具调用和结果随整轮一起移除。 */
  rewindToUserCount(count: number): number {
    if (!Number.isFinite(count) || count < 0 || !Number.isInteger(count)) throw new Error('历史轮次无效')
    if (this.agent.state.isStreaming) throw new Error('任务运行中，不能修改历史')
    const msgs = this.agent.state.messages as Array<{ role?: string }>
    let users = 0
    const cut = msgs.findIndex((message) => message?.role === 'user' && users++ === count)
    if (cut < 0) return 0
    const removed = msgs.length - cut
    const branch = this.historyManager.getBranch()
    let userIndex = 0
    const target = branch.find((entry) => entry.type === 'message' && entry.message.role === 'user' && userIndex++ === count)
    if (!target) throw new Error('权威历史中找不到目标轮次')
    persistPiBranch(this.historyManager, target.parentId)
    if (this.high) this.high.rebuildContext()
    else this.agent.state.messages = this.historyManager.buildSessionContext().messages
    // A summary, VM store or queued instruction from the discarded future cannot survive a rewind.
    this.clearQueues()
    this.queueItems = []
    this.contextState = undefined
    this.systemSections.clear()
    for (const entry of this.historyManager.getBranch()) {
      if (entry.type !== 'custom' || entry.customType !== 'host.system-section') continue
      const section = entry.data as { name?: string; content?: string | null }
      if (section?.name && typeof section.content === 'string') this.systemSections.set(section.name, section.content)
      else if (section?.name && section.content === null) this.systemSections.delete(section.name)
    }
    this.codemodeStore = {}
    this.taskBudget = undefined
    this.budgetStop = undefined
    this.lastRequest = undefined
    this.approvedArgs.clear()
    this.stepByTool.clear()
    if (this.run && ['running', 'paused', 'failed', 'plan'].includes(this.run.status)) this.cancelRun()
    this.run = null
    return removed
  }

  /** Run only inside the caller's existing writer lease, without nesting ownership. */
  private async withHistoryRollback<T>(high: HighLevelSession, operation: () => Promise<T>): Promise<T> {
    if (!high.isIdle) throw new Error('任务运行中，不能修改历史')
    const oldLeafId = this.historyManager.getLeafId()
    const sessionFile = this.historyManager.getSessionFile()
    const originalBytes = sessionFile ? await fs.readFile(sessionFile) : undefined
    try { return await operation() }
    catch (error) {
      // SDK appends update memory before synchronous JSONL I/O. Restore only this
      // transaction's append-only suffix, then reload the same manager identity.
      if (sessionFile && originalBytes) {
        const current = await fs.readFile(sessionFile)
        if (current.length < originalBytes.length || !current.subarray(0, originalBytes.length).equals(originalBytes)) {
          throw new AggregateError([error], '历史修改失败且权威历史前缀发生变化，未覆盖原始历史')
        }
        if (current.length !== originalBytes.length) await fs.truncate(sessionFile, originalBytes.length)
        this.historyManager.setSessionFile(sessionFile)
      } else if (oldLeafId === null) this.historyManager.resetLeaf()
      else this.historyManager.branch(oldLeafId)
      high.rebuildContext()
      throw error
    }
  }

  async rewindHistory(count: number): Promise<number> {
    const high = await this.highReady
    return this.writeSessionState(() => this.withHistoryRollback(high, async () => this.rewindToUserCount(count)))
  }

  async compact(instructions?: string, expectedLeafId?: string | null): Promise<unknown> {
    const high = await this.highReady
    if (this.manualCompaction || !high.isIdle || this.isDisposing) throw new Error('会话正在运行或关闭，不能压缩')
    if (this.budgetExceeded()) throw new Error('当前任务预算已到，未发起压缩请求')
    if (expectedLeafId !== undefined && expectedLeafId !== this.historyManager.getLeafId()) throw new Error('历史节点已变化，请刷新后压缩')
    this.manualCompaction = true
    this.compaction = undefined
    try {
      return await this.writeSessionState(() => this.withHistoryRollback(high, async () => {
        if (this.isDisposing || this.budgetExceeded()) throw new Error('所有权或预算已变化，未压缩历史')
        if (expectedLeafId !== undefined && expectedLeafId !== this.historyManager.getLeafId()) throw new Error('历史节点已变化，请刷新后压缩')
        return high.compact(instructions)
      }))
    } catch (error) {
      if (this.compaction) {
        const info = this.compaction as SessionCompaction
        this.compaction = { ...info, status: info.status === 'cancelled' ? 'cancelled' : 'failed',
          afterTokens: estimateTokens(high.messages), summaryEntryId: undefined,
          ...(info.status === 'cancelled' ? {} : { error: String((error as Error)?.message ?? error) }) }
      }
      throw error
    } finally {
      this.manualCompaction = false
      this.publishCompaction()
    }
  }

  get compactionSnapshot(): SessionCompaction | undefined { return this.compaction ? structuredClone(this.compaction) : undefined }
  cancelCompaction(): void { if (this.manualCompaction) this.high?.abortCompaction() }


  async navigateTree(entryId: string, summarize = true, expectedLeafId?: string | null): Promise<SessionTreeNavigationResult> {
    const high = await this.highReady
    return this.writeSessionState(() => this.withHistoryRollback(high, async () => {
      if (expectedLeafId !== undefined && expectedLeafId !== this.historyManager.getLeafId()) throw new Error('历史节点已变化，请刷新树后重试')
      const oldLeafId = this.historyManager.getLeafId()
      this.requestPurpose = 'branch-summary'
      try {
        const result = await high.navigateTree(entryId, { summarize })
        if (!result.cancelled && this.historyManager.getLeafId() !== oldLeafId) {
          const leaf = this.historyManager.getLeafId()
          const stored = this.historyManager.buildSessionContext()
          // Navigation selects history, while the explicit current model/thinking settings stay selected.
          // Persist them on the selected path so reopening cannot silently switch the billing model.
          if (stored.model?.provider !== this.model.provider || stored.model.modelId !== this.model.id) {
            this.historyManager.appendModelChange(this.model.provider, this.model.id)
          }
          if (stored.thinkingLevel !== this.agent.state.thinkingLevel) this.historyManager.appendThinkingLevelChange(this.agent.state.thinkingLevel)
          if (this.historyManager.getLeafId() === leaf) persistPiBranch(this.historyManager, leaf)
          high.rebuildContext()
          this.clearQueues()
          this.queueItems = []
          this.contextState = undefined
          this.codemodeStore = {}
          this.approvedArgs.clear()
          this.systemSections.clear()
          for (const entry of this.historyManager.getBranch()) {
            if (entry.type !== 'custom' || entry.customType !== 'host.system-section') continue
            const section = entry.data as { name?: string; content?: string | null }
            if (section?.name && typeof section.content === 'string') this.systemSections.set(section.name, section.content)
            else if (section?.name && section.content === null) this.systemSections.delete(section.name)
          }
        }
        const snapshot = this.treeSnapshot()
        return { cancelled: result.cancelled, ...(result.aborted ? { aborted: true } : {}),
          ...(result.editorText !== undefined ? { editorText: result.editorText } : {}),
          ...(result.summaryEntry ? { summaryEntryId: result.summaryEntry.id } : {}), leafId: snapshot.leafId, snapshot }
      } finally { this.requestPurpose = 'conversation' }
    }))
  }

  cancelTreeNavigation(): void { this.high?.abortBranchSummary() }

  treeSnapshot(): SessionTreeSnapshot {
    if (!this.high) throw new Error('会话尚未初始化')
    const snapshot = this.high.treeSnapshot()
    return { ...snapshot, sessionId: this.sessionId ?? snapshot.sessionId }
  }

  async forkHistory(input: { sid: string; entryId?: string | null; cwd?: string }): Promise<unknown> {
    await this.waitForIdle()
    if (!this.integration?.fork) throw new Error('当前会话后端不支持持久 fork')
    return this.integration.fork(input)
  }

  tree(): unknown[] { return this.historyManager.getEntries() }

  get backend(): 'pi-session-manager' | 'legacy' { return this.integration?.sessionManager ? 'pi-session-manager' : 'legacy' }

  async reset(): Promise<void> {
    const high = await this.highReady
    await this.writeSessionState(async () => {
      persistPiBranch(this.historyManager, null)
      high.rebuildContext()
    })
    this.systemSections.clear()
    if (this.sessionId) cleanupSessionResources(this.sessionId)
    this.totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    this.taskBudget = undefined
    this.contextState = undefined
    this.codemodeStore = {}
    this.queueItems = []
    this.run = null
    this.approvedArgs.clear()
    this.log('会话已清空')
  }

  /** SDK totals include inactive branches and compaction; this projection never settles requests. */
  get sessionUsage(): TurnUsage | undefined {
    if (this.backend !== 'pi-session-manager' || !this.high) return undefined
    const { input, output, cacheRead, cacheWrite } = this.high.getUsageTotals()
    const usage: TurnUsage = { input, output, cacheRead, cacheWrite }
    const inheritedThrough = this.integration?.inheritedUsageThrough
    if (inheritedThrough) {
      if (!this.historyManager.getEntry(inheritedThrough)) throw new Error('分支继承用量的历史节点不存在')
      for (const entry of this.historyManager.getBranch(inheritedThrough)) {
        const inherited = entry.type === 'usage' || entry.type === 'compaction' || entry.type === 'branch_summary'
          ? entry.usage
          : entry.type === 'message' && (entry.message.role === 'assistant' || entry.message.role === 'toolResult')
            ? entry.message.usage : undefined
        if (!inherited) continue
        for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
          const value = inherited[key]
          if (typeof value === 'number' && Number.isFinite(value) && value >= 0) usage[key] -= value
        }
      }
    }
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) usage[key] = Math.max(0, usage[key])
    return usage
  }

  get uiMessages(): unknown[] {
    return this.backend === 'pi-session-manager' ? piTranscriptForUi(this.historyManager) : this.messages
  }

  get messages(): unknown[] {
    return this.agent.state.messages as unknown[]
  }

  get messageCount(): number {
    return this.agent.state.messages.length
  }

  get config(): AppConfig {
    return this.cfg
  }
}

