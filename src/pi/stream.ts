import type { AssistantMessageEventStream, CacheRetention, ThinkingLevel, Usage } from '@earendil-works/pi-ai'
import { uuidv7 } from '@earendil-works/pi-ai'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import type { AppConfig, LlmConfig } from '../main/config'
import { recordUsageOnce } from './ledger'
import { modelForLlm, runtimeFor, runtimeForLlm, tuneModel } from './runtime'
import { createJob, finishJob } from './jobs'
import { createRequestRedactor, logDiagnostic, redactStreamEvent, type RequestRedactor } from './diagnostics'
import { acquireDocumentRequest } from '../main/documentJobs'

export type PiEvent = { type: string; [key: string]: any }

/** Host budget/accounting failures must bypass ordinary provider retry loops. */
export class StreamRequestBlockedError extends Error {
  readonly retryable = false
  constructor(message: string, cause: unknown) {
    super(message, { cause })
    this.name = 'StreamRequestBlockedError'
  }
}

export interface StreamMessage {
  role: 'system' | 'user' | 'assistant' | 'toolResult'
  content: string | unknown[]
  timestamp?: number
}

export interface StreamRequest {
  cfg: LlmConfig
  /** 连通性验证使用与会话相同的模型解析和供应商鉴权。 */
  appConfig?: AppConfig
  messages: StreamMessage[]
  systemPrompt?: string
  maxTokens?: number
  temperature?: number
  signal?: AbortSignal
  /** 翻译/机械任务：让支持的端点关闭思考 */
  disableThinking?: boolean
  sessionId?: string
  cacheRetention?: CacheRetention
  transport?: 'auto' | 'sse' | 'websocket' | 'websocket-cached'
  reasoning?: ThinkingLevel
  /** JSON 采样参数，直接合并进请求 */
  sampling?: string
  /** 兼容旧配置；后台预热暂不可用，开启也不会派发额外请求。 */
  cacheWarming?: boolean
  /** 附加请求头（企业网关 / 追踪） */
  headers?: Record<string, string>
  task: string
}

export interface StreamResult {
  text: string
  thinking: string
  usage?: Usage
  stopReason?: string
  error?: string
}

function samplingFrom(raw?: string): Record<string, unknown> | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Legacy cacheWarming=true is deliberately inert. A replay has no live task owner
 * after completion, so it cannot reserve a budget or settle a request receipt.
 * Normal cacheRetention remains supported; settings explain this limitation.
 */

async function captureCredentials(
  models: { getAuth?: Function }, model: unknown, options: Record<string, any>, redactor: RequestRedactor
): Promise<void> {
  if (models.getAuth) {
    const resolved = await models.getAuth(model, { apiKey: options.apiKey, env: options.env, signal: options.signal })
    redactor.add(resolved?.auth)
  }
}

function failureMessage(model: any, error: unknown, redactor: RequestRedactor, signal?: AbortSignal) {
  return { role: 'assistant', api: model?.api, provider: model?.provider, model: model?.id,
    content: [], timestamp: Date.now(), stopReason: signal?.aborted ? 'aborted' : 'error', errorMessage: redactor.text(error),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }
}

function terminalUsage(event: PiEvent): { usage?: Usage; stopReason?: string; error?: string } {
  if (event.type === 'done') {
    return {
      usage: event.message?.usage as Usage | undefined,
      stopReason: (event.reason as string) ?? event.message?.stopReason
    }
  }
  if (event.type === 'error') {
    return {
      usage: event.error?.usage as Usage | undefined,
      stopReason: event.reason === 'aborted' ? 'aborted' : 'error',
      error: event.error?.errorMessage ?? '模型请求失败'
    }
  }
  return {}
}

/**
 * Agent 链路的流式入口：在 Models 的 streamSimple 外面包一层 deferred 消费。
 * pi-agent-core 自己只认 done/error，遇到 deferred 会当成普通结束；
 * 这里在 done.deferred 上继续轮询，把真正的最终消息再交给 Agent。
 */
export function agentStream(
  models: { streamSimple: Function; streamDeferred: Function; getAuth?: Function },
  model: unknown,
  context: unknown,
  options: Record<string, any>
): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream()
  const redactor = createRequestRedactor(options)
  const run = async (): Promise<void> => {
    let started = false
    let polls = 0
    let jobId: string | undefined
    try {
      options?.signal?.throwIfAborted()
      await captureCredentials(models, model, options, redactor)
      let stream = models.streamSimple(model, context, {
        ...options,
        headers: {
          'x-workbench-request-id': uuidv7(),
          ...(options?.headers ?? {})
        },
        transformHeaders: (headers: Record<string, string | null>) => {
          redactor.add({ headers })
          return { ...headers, 'x-workbench-version': '0.9.7' }
        },
        onPayload: (payload: unknown) => {
          void logDiagnostic('payload', { task: String(options?.task ?? 'agent'), payload }, redactor)
        },
        onResponse: (response: unknown) => {
          void logDiagnostic('response', { task: String(options?.task ?? 'agent'), response }, redactor)
        },
        onProviderStreamEvent: (event: unknown) => {
          void logDiagnostic('provider_event', { task: String(options?.task ?? 'agent'), event }, redactor)
        },
        deferred: { window: '24h' }
      }) as AsyncIterable<any>
      for (;;) {
        let deferred: any
        for await (const raw of stream) {
          // Providers reuse partials; sanitize and snapshot before SDK/host consumers retain them.
          const ev = redactStreamEvent(raw, redactor)
          if (ev.type === 'start') {
            if (!started) out.push(ev)
            started = true
            continue
          }
          if (ev.type === 'done' && ev.message?.deferred) {
            deferred = ev.message.deferred
            break
          }
          out.push(ev)
          if (ev.type === 'done') {
            if (jobId) await finishJob(jobId, 'done')
            out.end(ev.message)
            return
          }
          if (ev.type === 'error') {
            if (jobId) await finishJob(jobId, 'error', String(ev.error?.errorMessage ?? '模型请求失败'))
            out.end(ev.error)
            return
          }
        }
        if (!deferred) {
          out.push({ type: 'error', reason: 'error', error: { errorMessage: '模型流意外结束' } } as never)
          out.end()
          return
        }
        if (!jobId) {
          try {
            const job = await createJob({ task: String(options?.task ?? 'chat'), model: model as never, models, handle: deferred })
            jobId = job.id
          } catch {
            /* 落盘失败不影响轮询 */
          }
        }
        polls += 1
        if (polls > 120 || (deferred.expiresAt && Date.now() > deferred.expiresAt)) {
          if (jobId) await finishJob(jobId, 'error', '延迟任务已过期')
          out.push({ type: 'error', reason: 'error', error: { errorMessage: '延迟任务已过期或轮询次数超限' } } as never)
          out.end()
          return
        }
        await new Promise((resolve) => setTimeout(resolve, Math.max(2_000, Number(deferred.pollAfterMs ?? 5_000))))
        await captureCredentials(models, model, options, redactor)
        stream = models.streamDeferred(model, deferred, {
          wait: 15_000,
          signal: options?.signal,
          transformHeaders: (headers: Record<string, string | null>) => { redactor.add({ headers }); return headers }
        }) as AsyncIterable<any>
      }
    } catch (err) {
      const error = failureMessage(model, err, redactor, options?.signal)
      if (jobId) await finishJob(jobId, 'error', error.errorMessage)
      out.push({ type: 'error', reason: error.stopReason, error } as never)
      out.end(error as never)
    }
  }
  void run()
  return out
}

/**
 * 所有非 Agent 链路（论文、翻译、自检、连通性）的统一入口。
 * 走 Models 解析鉴权，结束时把 usage 记进成本账本。
 */
export async function* openStream(req: StreamRequest): AsyncGenerator<PiEvent> {
  const redactor = createRequestRedactor({ apiKey: req.cfg.apiKey, headers: req.headers })
  const resolved = req.appConfig ? (() => {
    const models = runtimeFor(req.appConfig)
    const model = modelForLlm(models, req.appConfig, req.cfg)
    if (!model) throw new Error('指定的供应商或模型不可用，未回退到其他模型')
    return { models, model }
  })() : runtimeForLlm(req.cfg)
  const { models, model } = resolved
  const tuned = tuneModel(model, { disableThinking: req.disableThinking })
  const messages = req.messages.map((m) => ({ ...m, timestamp: m.timestamp ?? Date.now() }))
  const context = normalizeContext({ systemPrompt: req.systemPrompt, messages } as never)
  const requestId = uuidv7()
  let permit: Awaited<ReturnType<typeof acquireDocumentRequest>>
  try { permit = await acquireDocumentRequest(req) } catch (error) {
    throw new StreamRequestBlockedError(`模型请求预算预留失败：${error instanceof Error ? error.message : String(error)}`, error)
  }
  const signal = permit?.signal ?? req.signal
  const startedAt = Date.now()
  const options: Record<string, unknown> = {
    maxTokens: req.maxTokens,
    temperature: req.temperature,
    signal,
    sessionId: req.sessionId,
    cacheRetention: req.cacheRetention,
    transport: req.transport,
    reasoning: req.reasoning,
    samplingParams: samplingFrom(req.sampling),
    headers: {
      'x-workbench-request-id': requestId,
      ...(req.headers ?? {})
    },
    onPayload: (payload: unknown) => {
      void logDiagnostic('payload', { task: req.task, requestId, payload }, redactor)
    },
    onResponse: (response: unknown) => {
      void logDiagnostic('response', { task: req.task, requestId, response }, redactor)
    },
    onProviderStreamEvent: (event: unknown) => {
      void logDiagnostic('provider_event', { task: req.task, requestId, event }, redactor)
    },
    transformHeaders: (headers: Record<string, string | null>) => {
      redactor.add({ headers })
      return { ...headers, 'x-workbench-version': '0.9.7' }
    }
  }
  let recorded = false
  let activeHandle: any
  let activeJobId: string | undefined
  /** 每次请求唯一结算；缺少用量也记成不完整，调用数才等于实际请求数。 */
  const record = async (usage: Usage | undefined, incomplete = false): Promise<void> => {
    try {
      await permit?.settle(usage)
      await recordUsageOnce({
      task: req.task,
      requestId,
      ...(req.sessionId ? { sessionId: req.sessionId } : {}),
      durationMs: Date.now() - startedAt,
      estimated: !usage || !(usage.input + usage.output + usage.cacheRead + usage.cacheWrite),
      ...(permit ? { documentJobId: permit.jobId, taskRunId: permit.taskRunId } : {}),
      provider: model.provider,
      model: model.id,
      pricing: req.cfg.pricing,
      input: usage?.input ?? 0,
      output: usage?.output ?? 0,
      cacheRead: usage?.cacheRead ?? 0,
      cacheWrite: usage?.cacheWrite ?? 0,
      incomplete
      })
    } catch (error) {
      throw new StreamRequestBlockedError('模型请求预算或费用持久化失败，已停止后续请求', error)
    }
  }

  try {
    signal?.throwIfAborted()
    await captureCredentials(models, tuned, options, redactor)
    let stream = models.streamSimple(tuned, context as never, options as never) as AsyncIterable<PiEvent>
    let pending: { expiresAt?: number; [key: string]: unknown } | undefined
    let polls = 0

    for (;;) {
      for await (const event of stream) {
        // Snapshot before accounting awaits or yield can expose a mutable provider reference.
        const raw = redactStreamEvent(event, redactor)
        if (raw.type === 'done' && raw.message?.deferred) {
          pending = raw.message.deferred as { expiresAt?: number; [key: string]: unknown }
          activeHandle = pending
          try {
            const job = await createJob({ task: req.task, model: tuned, models, handle: pending as never })
            activeJobId = job.id
            yield { type: 'deferred_wait', handle: pending, jobId: job.id }
          } catch {
            yield { type: 'deferred_wait', handle: pending }
          }
          continue
        }
        if (raw.type === 'done' || raw.type === 'error') {
          activeHandle = undefined
          if (activeJobId) {
            await finishJob(activeJobId, raw.type === 'done' ? 'done' : 'error')
            activeJobId = undefined
          }
          // 记账必须在 yield 之前：调用方（论文、翻译）拿到终止事件后通常直接 break，
          // 生成器随之结束，写在 yield 之后的记账永远执行不到——这正是论文和翻译从不记账的原因（v11 D-02）
          if (!recorded) {
            recorded = true
            // 等账落盘再放行终止事件：调用方紧接着读账本时，数字已经是准的
            const terminal = terminalUsage(raw)
            await record(terminal.usage, terminal.stopReason === 'error' || terminal.stopReason === 'aborted')
          }
        }
        yield raw
      }
      if (!pending) break
      if (polls >= 120 || (pending.expiresAt && Date.now() > pending.expiresAt)) {
        if (activeJobId) await finishJob(activeJobId, 'error', '延迟任务已过期')
        yield { type: 'error', reason: 'error', error: { errorMessage: '延迟任务已过期或轮询次数超限' } }
        break
      }
      polls += 1
      const handle = pending as never
      pending = undefined
      await captureCredentials(models, tuned, options, redactor)
      stream = models.streamDeferred(tuned, handle, {
        ...options,
        wait: 15_000,
        signal,
        headers: { 'x-workbench-request-id': requestId }
      } as never) as AsyncIterable<PiEvent>
    }
  } catch (err) {
    if (err instanceof StreamRequestBlockedError) throw err
    const error = failureMessage(tuned, err, redactor, signal)
    if (activeJobId) await finishJob(activeJobId, req.signal?.aborted ? 'cancelled' : 'error', error.errorMessage)
    if (req.signal?.aborted && activeHandle) {
      void models.cancelDeferred(tuned, activeHandle).catch(() => undefined)
    }
    yield { type: 'error', reason: error.stopReason, error }
  } finally {
    // 调用方没等到终止事件就不读了（中途抛错、主动停止）：这一次请求确实发出去了，也要记上
    if (!recorded) await record(undefined, true)
  }
}

/** 收完整段文本，给不需要逐段回调的调用方 */
export async function collectStream(
  req: StreamRequest,
  onDelta?: (text: string) => void
): Promise<StreamResult> {
  let text = ''
  let thinking = ''
  let usage: Usage | undefined
  let stopReason: string | undefined
  let error: string | undefined

  for await (const event of openStream(req)) {
    if (event.type === 'text_delta') {
      text += event.delta ?? ''
      onDelta?.(text)
    } else if (event.type === 'thinking_delta') {
      thinking += event.delta ?? ''
    } else if (event.type === 'done' || event.type === 'error') {
      const terminal = terminalUsage(event)
      usage = terminal.usage
      stopReason = terminal.stopReason
      error = terminal.error
      break
    }
  }

  return { text: text.trim(), thinking: thinking.trim(), usage, stopReason, error }
}
