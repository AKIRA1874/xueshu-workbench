import { randomUUID } from 'node:crypto'
import { Agent, type StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type AssistantMessage, type Api, type Model } from '@earendil-works/pi-ai'
import { paperTools, type PaperToolCtx } from './paperTools'
import { buildModel } from '../engine/model'
import { modelForLlm, runtimeFor } from '../pi/runtime'
import { agentStream } from '../pi/stream'
import { createContextSourceTool } from '../pi/contextSource'
import { createHighLevelSession, type HighLevelSession } from '../pi/highLevelSession'
import { beginRequest, settleRequest, type RequestReceipt } from '../pi/requestReceipts'
import { acquireDocumentRequest, type DocumentRequestPermit } from './documentJobs'
import type { AppConfig, LlmConfig } from './config'

/**
 * 论文写作的「有工具」版本。
 *
 * 只读领域工具仍由宿主 Agent 提供，运行/重试/最终 settled 由 Pi AgentSession 管理。
 * 一次 writeWithTools 共用一个纯内存 SessionManager；文稿版本、检查点与重启恢复
 * 仍由原生 paper/documentJobs 管理，这里不创建第二套持久文稿或替代固定单次写作。
 * 上下文压缩与重试沿用 Pi；学术摘要按稳定 entryId 回读本次会话原文。
 * 工具调用有硬上限，初始化失败可由调用方决定是否退回单次流式写作。
 * 预算/记账失败以及取消不能通过 fallback 重新发请求。
 */

export interface PaperAgentCtx extends PaperToolCtx {
  /** 本节已挂证据（译文段 / 素材）的纯文本 */
  evidence: string
  /** 全局 + 项目术语表 */
  glossary: { src: string; dst: string }[]
  /** 其他章节：标题 + 已有正文 */
  sections: { title: string; content: string }[]
  /** 全文大纲，一行一节 */
  outline: string
  /** 文献表纯文本 */
  refs: string
  lang: 'zh' | 'en'
  words: number
  instruction: string
  title: string
  abstract: string
  keywords: string[]
  sectionTitle: string
  /** 上一节结尾，用于衔接 */
  prevTail: string
  /** 原生领域契约与续写边界，继续由 paper 服务构造。 */
  writingPrompt?: { head: string; body: string }
}

function langName(lang: 'zh' | 'en'): string {
  return lang === 'en' ? '英文（English）' : '中文'
}

function planParagraphs(words: number): number {
  return Math.max(2, Math.min(5, Math.round(words / 220)))
}

function tokenBudget(words: number, lang: 'zh' | 'en'): number {
  // 中文按字、英文按词，给目标 15% 余量；这是生成前的硬预算，不靠生成后截断
  const n = lang === 'en' ? Math.round(words * 1.55 + 120) : Math.round(words * 1.12 + 100)
  return Math.max(400, Math.min(12000, n))
}

/** 工具轮里模型常先说“我先查一下材料”，这句不能流进正文；只把去掉这句后的正文推给编辑器 */
function stripLeadProcess(text: string): string {
  let s = String(text ?? '').replace(/^\s+/, '')
  for (let i = 0; i < 4; i += 1) {
    const before = s
    s = s
      .replace(/^(?:I(?:'ll| will| need to| should)?\s+(?:check|look at|review|read|gather|examine|see)[^.!?\n]{0,100}[.!?]\s*)/i, '')
      .replace(/^(?:Let me\s+(?:check|look|review|read|gather|examine|see)[^.!?\n]{0,100}[.!?]\s*)/i, '')
      .replace(/^(?:好的[，,]?|可以[，,]?|没问题[，,]?|明白[了。]?\s*)?(?:我(?:们)?(?:先|现在|接下来)?(?:查看|看|查|检索|梳理|阅读|分析|确认|检查|整理|找)[^。！？\n]{0,50}[。！？]\s*)/, '')
      .replace(/^(?:以下是|下面是|如下是)(?:这一节的|本节的)?(?:正文|内容|草稿)[：:]\s*/, '')
    if (s === before) break
  }
  return s.trimStart()
}

function systemFor(ctx: PaperAgentCtx): string {
  return [
    '你就是这篇论文的作者，在作者的本机桌面应用里写作。',
    `本次要写的是《${ctx.title}》里的「${ctx.sectionTitle}」一节，输出语言：${langName(ctx.lang)}，学术书面语。`,
    '',
    '你可以用工具查材料：',
    '- read_glossary：作者定下的术语/译法，出现即照用',
    '- read_evidence：本节挂着的译文段与素材，事实以它为准',
    '- read_section：其他章节已写的正文，用来保持一致',
    '- read_outline：全文大纲与文献表',
    '- read_context_source：摘要引用的本次会话原文，按 entryId 分页核对；不能读取其他会话或文件',
    '',
    '写作规则：',
    '1. 先查一次工具确认有没有材料；查完无论材料多少都直接动笔，不要因为“缺少文献/证据”拒写、提问或只列缺什么。',
    '2. 只能引用文献表里出现的 key，写成 [@key]；表里没有就不写引用标记，需要引证处写「（待补文献）」。',
    '3. 用受控标记：**粗体**、*斜体*、^上标^、~下标~、$行内公式$、$$独立公式$$；不要用 # 标题、HTML、表格。',
    `4. 动笔前先在心里按目标字数做段落预算：全文 ${ctx.words} 字（不少于 ${Math.round(ctx.words * 0.9)}，不多于 ${Math.round(ctx.words * 1.05)}），分 ${planParagraphs(ctx.words)} 段，每段约 ${Math.round(ctx.words / planParagraphs(ctx.words))} 字，写到预算就收尾；不要先写长再删，不要为凑字数重复。`,
    `5. 以作者本人的口吻写：用“本文”“本研究”“笔者认为”直接陈述研究问题、方法、结果与判断；不要用“我们可以看到”“首先需要了解”“值得注意的是”“总而言之”这类面向读者的科普讲解口吻，不要解释学科常识，不要对读者说话。`,
    ctx.instruction.trim() ? `6. 作者补充要求：${ctx.instruction.trim()}` : '',
    '7. 只输出这一节的正文，不重复节标题，不解释你在做什么；需要作者补的地方写「（待补实验数据）」，不要用占位数字凑数。',
    '8. 不论材料是否齐全，这一轮都必须交出成段的正文；不允许把“材料不足”本身当作回答。'
  ]
    .filter(Boolean)
    .join('\n')
}

export interface AgentWriteResult {
  ok: boolean
  text: string
  error: string
  /** true 表示这次没跑起来，调用方应该退回单次流式 */
  fallback?: boolean
}

/**
 * 跑一次「带工具的写作」。初始化/无正文等可恢复失败返回 fallback，
 * 由领域服务决定是否走老路径；取消、预算不足或持久化失败一律停止。
 */
export async function writeWithTools(
  app: AppConfig,
  llm: LlmConfig,
  ctx: PaperAgentCtx,
  signal: AbortSignal,
  onDelta: (text: string) => void,
  timeoutMs = 240_000,
  maxRequests = Infinity
): Promise<AgentWriteResult> {
  const local = new AbortController()
  let high: HighLevelSession | undefined
  let aborting: Promise<void> | undefined
  let requestFailure: Error | undefined
  let compactionFailure: Error | undefined
  let settled = false
  let sessionAborted = false
  const errorOf = (error: unknown): Error => error instanceof Error ? error : new Error(String(error))
  const abortHigh = (): void => {
    if (!high || aborting) return
    aborting = high.abort().catch((error) => { requestFailure ??= errorOf(error) })
  }
  local.signal.addEventListener('abort', abortHigh)
  const onAbort = (): void => local.abort()
  if (signal.aborted) local.abort()
  else signal.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => local.abort(), timeoutMs)

  let text = ''
  let rounds = 0
  let attempts = 0
  try {
    if (local.signal.aborted) return { ok: false, text, error: '已停止' }
    const runtime = runtimeFor(app)
    const model = (modelForLlm(runtime, app, llm) ?? buildModel(llm)) as Model<Api>
    const sessionId = `paper-${randomUUID()}`
    const rawEntries = () => high?.manager.getBranch().flatMap((entry) =>
      entry.type === 'message' ? [{ id: entry.id, message: entry.message }] : []) ?? []
    const tools = [...paperTools(ctx), createContextSourceTool(() => rawEntries().map((entry) => entry.message), rawEntries)]
    const systemPrompt = [systemFor(ctx), ctx.writingPrompt?.head].filter(Boolean).join('\n\n')
    // agentStream 不记账。只在这里按实际请求结算一次，不在 onUsage/message_end 重记。
    // 同一 streamFn 还承接 SDK retry/summary，所以每次调用都须先持久预留再发出。
    const streamFn: StreamFn = async (m, context, options) => {
      if (requestFailure) throw requestFailure
      if (attempts >= maxRequests) {
        requestFailure = new Error('已达到自主写作请求次数预算，未继续发送请求')
        throw requestFailure
      }
      const attempt = ++attempts
      // SDK summaries use the model's output limit, not this section's prose budget.
      // Reserve exactly the same limit that the provider receives, including summary attempts.
      const maxTokens = high?.sdk.isCompacting ? options?.maxTokens ?? m.maxTokens : tokenBudget(ctx.words, ctx.lang)
      const requestSignal = options?.signal ? AbortSignal.any([local.signal, options.signal]) : local.signal
      let permit: DocumentRequestPermit | undefined
      let receipt: RequestReceipt
      try {
        requestSignal.throwIfAborted()
        permit = await acquireDocumentRequest({ cfg: llm, messages: context, maxTokens, signal: requestSignal })
        receipt = await beginRequest({
          sessionId, taskRunId: permit?.taskRunId, model: m.id, provider: m.provider,
          purpose: 'paper', inputEstimate: Math.max(1, Math.ceil(JSON.stringify(context).length / 2)), attempt
        })
      } catch (error) {
        requestFailure ??= errorOf(error)
        // 意图未落盘时绝不能 dispatch；释放文稿并发槽，保留既有保守预算。
        await permit?.settle().catch(() => undefined)
        throw requestFailure
      }
      const output = createAssistantMessageEventStream()
      const startedAt = Date.now()
      const effectiveSignal = permit?.signal ?? requestSignal
      let terminal: AssistantMessage | undefined
      let accountingAttempted = false
      const account = async (): Promise<void> => {
        accountingAttempted = true
        let failure: Error | undefined
        try { await permit?.settle(terminal?.usage) } catch (error) { failure = errorOf(error) }
        try {
          await settleRequest(receipt, {
            usage: terminal?.usage,
            stopReason: terminal?.stopReason,
            incomplete: !terminal?.usage || terminal.stopReason === 'error' || terminal.stopReason === 'aborted',
            durationMs: Date.now() - startedAt
          }, { costFromProvider: terminal?.usage?.cost?.total })
        } catch (error) { failure ??= errorOf(error) }
        if (failure) { requestFailure ??= failure; throw failure }
      }
      void (async () => {
        try {
          effectiveSignal.throwIfAborted()
          const source = agentStream(runtime, m as Model<Api>, context as never, {
            ...(options ?? {}), signal: effectiveSignal, temperature: 0.45,
            maxTokens, task: 'paper',
            headers: { ...(options as { headers?: Record<string, string> } | undefined)?.headers, 'x-workbench-request-id': receipt.requestId }
          })
          for await (const event of source) {
            if (event.type === 'done' || event.type === 'error') {
              const message = event.type === 'done' ? event.message : event.error
              if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) {
                throw new Error(message?.errorMessage || '模型流没有返回完整的终止消息')
              }
              terminal = message
              // 下一个工具轮/SDK retry 在 terminal 之前无法开始，预算与费用均已 await。
              await account()
              output.push(event)
              output.end(message)
              return
            }
            output.push(event)
          }
          throw new Error('模型流意外结束')
        } catch (error) {
          if (!accountingAttempted) {
            try { await account() } catch { /* requestFailure 已保留，不能被 SDK retry 绕过。 */ }
          }
          const aborted = effectiveSignal.aborted
          const message: AssistantMessage = {
            role: 'assistant', api: m.api, provider: m.provider, model: m.id, content: [], timestamp: Date.now(),
            stopReason: aborted ? 'aborted' : 'error',
            errorMessage: requestFailure ? '论文请求预算或费用持久化失败，未继续发送请求' : errorOf(error).message,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
          }
          output.push({ type: 'error', reason: message.stopReason as 'error' | 'aborted', error: message })
          output.end(message)
        }
      })()
      return output
    }
    const agent = new Agent({
      initialState: {
        systemPrompt,
        model,
        tools,
        thinkingLevel: model.reasoning ? (llm.thinking ?? 'low') : 'off'
      },
      sessionId,
      maxRetryDelayMs: 20_000,
      getApiKey: () => llm.apiKey || undefined,
      streamFn,
      beforeToolCall: async () => {
        rounds += 1
        if (local.signal.aborted) return { block: true, reason: '已停止', terminate: true }
        if (rounds > 8) return { block: true, reason: '工具调用轮次到上限，直接开始写', terminate: true }
        return undefined
      }
    })

    high = await createHighLevelSession({
      agent, cwd: app.workspace?.defaultRoot || process.cwd(), sessionId,
      systemPrompt, tools, streamFn, academicSummary: true,
      onSettled: (event) => { settled = true; sessionAborted ||= event.aborted },
      onError: (error) => { compactionFailure ??= error },
      onEvent: (event) => {
        if (event.type === 'compaction_end' && !event.result && event.errorMessage) {
          compactionFailure ??= new Error(event.errorMessage)
        }
        if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') {
          const delta = String(event.assistantMessageEvent.delta ?? '')
          text += delta
          // 原有 append-only UI 流不回删，正文前缀只在最终返回时剥离。
          if (delta) onDelta(delta)
        }
      }
    })
    if (local.signal.aborted) abortHigh()
    else await high.prompt([ctx.writingPrompt?.body, '开始写这一节。需要材料就调工具，材料够了就直接给正文。'].filter(Boolean).join('\n\n'))
    await aborting
    await high.waitForIdle()
    if (requestFailure) throw requestFailure
    if (local.signal.aborted || sessionAborted) {
      return { ok: false, text, error: signal.aborted || sessionAborted && !local.signal.aborted ? '已停止' : '这次写作超时，已停止' }
    }
    if (compactionFailure) throw compactionFailure
    if (!settled) throw new Error('论文高层会话尚未结算')
    const final = [...high.messages].reverse().find((message) => message.role === 'assistant')
    if (final?.role === 'assistant' && final.stopReason === 'error') {
      return { ok: false, text, error: final.errorMessage || '模型请求失败', fallback: !text.trim() }
    }
    // SDK retry/tool rounds may have streamed narration or a failed partial draft.
    // The settled assistant message alone is authoritative for the saved section.
    const finalText = final?.role === 'assistant'
      ? final.content.filter((part) => part.type === 'text').map((part) => part.text).join('')
      : ''
    const out = stripLeadProcess(finalText).trim()
    if (!out) return { ok: false, text, error: '模型没有返回正文', fallback: true }
    return { ok: true, text: out, error: '' }
  } catch (err) {
    if (high && !high.isIdle) { abortHigh(); await aborting }
    return {
      ok: false,
      text,
      error: local.signal.aborted ? signal.aborted ? '已停止' : '这次写作超时，已停止' : errorOf(err).message,
      fallback: !local.signal.aborted && !requestFailure && !compactionFailure && !text.trim()
    }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
    local.signal.removeEventListener('abort', abortHigh)
    await aborting
    high?.dispose()
  }
}

