import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { dataDir, type AppConfig } from '../main/config'
import { DocumentJobs } from '../main/documentJobs'
import { openStream, StreamRequestBlockedError } from './stream'

export interface BatchItemResult {
  prompt: string
  text: string
  error?: string
}

export interface BatchOptions {
  batchId?: string
  signal?: AbortSignal
  /** IPC must inject the same authority used by document tasks. */
  documentJobs?: DocumentJobs
}

export const BATCH_LIMITS = Object.freeze({ items: 32, concurrent: 2, outputTokens: 32768, timeoutMs: 900000 })
const active = new Set<string>()
let standaloneJobs: DocumentJobs | undefined

/** Fixed, independent prompts: one owned stream per item, never a tool/Agent loop. */
export async function runBatch(
  cfg: AppConfig,
  prompts: string[],
  systemPrompt = '你是黑猫里的批处理助手。直接完成任务并输出结果，不要寒暄。',
  options?: BatchOptions
): Promise<BatchItemResult[]> {
  if (!Array.isArray(prompts) || prompts.length > BATCH_LIMITS.items) throw new Error('批处理每批最多 32 项')
  if (prompts.some((prompt) => typeof prompt !== 'string' || prompt.length > 100000)) throw new Error('批处理提示词无效或超过 100000 字符')
  if (typeof systemPrompt !== 'string' || systemPrompt.length > 100000) throw new Error('批处理系统提示词无效或超过 100000 字符')
  const clean = prompts.map((prompt) => prompt.trim()).filter(Boolean)
  if (!clean.length) return []
  const batchId = options?.batchId ?? randomUUID()
  if (typeof batchId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(batchId)) throw new Error('批次 ID 无效')
  if (active.has(batchId)) throw new Error('批次 ID 已在运行')
  if (active.size >= BATCH_LIMITS.concurrent) throw new Error('批处理总并发上限为 2')
  // The old three-argument library API remains usable with one persistent authority.
  // An explicit options object (the IPC path) must not silently create a new budget scope.
  if (options && !options.documentJobs) throw new Error('批处理共享预算归属缺失，未发送请求')
  const jobs = options?.documentJobs ?? (standaloneJobs ??= new DocumentJobs(path.join(dataDir(), 'jobs', 'batches')))
  const controller = new AbortController()
  const abort = (): void => controller.abort(options?.signal?.reason ?? 'user')
  if (options?.signal?.aborted) abort()
  else options?.signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => controller.abort('timeout'), BATCH_LIMITS.timeoutMs)
  const jobId = `batch:${batchId}`
  const maxTokens = Number.isFinite(cfg.llm.maxTokens) && cfg.llm.maxTokens > 0
    ? Math.min(BATCH_LIMITS.outputTokens, Math.max(1, Math.floor(cfg.llm.maxTokens))) : 4096
  const configuredRequests = cfg.runtime?.maxTurns
  const maxRequests = Number.isFinite(configuredRequests) && configuredRequests > 0
    ? Math.min(clean.length, Math.max(1, Math.floor(configuredRequests))) : clean.length
  const tokenBudget = Number.isFinite(cfg.runtime?.tokenBudget) && cfg.runtime.tokenBudget > 0
    ? cfg.runtime.tokenBudget : 2_000_000
  const results: BatchItemResult[] = []
  let begun = false
  active.add(batchId)
  try {
    controller.signal.throwIfAborted()
    await jobs.begin({ jobId, type: 'doc', id: jobId }, controller)
    begun = true
    await jobs.run(jobId, jobId, cfg.llm, { maxRequests, tokenBudget }, async () => {
      let blocked: string | undefined
      for (const prompt of clean) {
        if (controller.signal.aborted || blocked) {
          results.push({ prompt, text: '', error: blocked ?? (controller.signal.reason === 'timeout' ? '批处理超时，未完成请求' : '批处理已取消，未完成请求') })
          continue
        }
        let text = ''
        let terminal = false
        try {
          for await (const event of openStream({
            cfg: cfg.llm, appConfig: cfg, task: 'batch', sessionId: jobId,
            // Include system text in messages so the shared reservation counts all input.
            messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: prompt }],
            maxTokens, temperature: cfg.llm.temperature, signal: controller.signal,
            cacheWarming: false
          })) {
            if (event.type === 'text_delta') text += event.delta ?? ''
            if (event.type === 'error') throw new Error(event.error?.errorMessage ?? '模型请求失败')
            if (event.type === 'done') {
              terminal = true
              const usage = event.message?.usage
              // Keep the durable reservation when usage is absent/zero; never call it free.
              if (!usage || ![usage.input, usage.output, usage.cacheRead, usage.cacheWrite].some((value) => typeof value === 'number' && Number.isFinite(value) && value > 0)) {
                blocked = '模型未返回有效用量；已保留预算估算，实际费用未知，停止后续请求'
                throw new Error(blocked)
              }
              const reason = event.message?.stopReason ?? event.reason
              if (reason === 'error' || reason === 'aborted') throw new Error(event.message?.errorMessage ?? '模型请求未正常完成')
              if (event.reason === 'toolUse' || event.message?.stopReason === 'toolUse'
                || event.message?.content?.some((part: { type?: string }) => part.type === 'toolCall')) throw new Error('固定批处理不支持工具请求')
              if (!text) text = (event.message?.content ?? []).filter((part: { type?: string }) => part.type === 'text').map((part: { text?: string }) => part.text ?? '').join('\n')
              break
            }
          }
          controller.signal.throwIfAborted()
          if (!terminal) throw new Error('模型流意外结束；用量不完整，已保留预算估算')
          results.push({ prompt, text: text.trim() })
        } catch (error) {
          const message = controller.signal.aborted
            ? controller.signal.reason === 'timeout' ? '批处理超时' : '批处理已取消'
            : error instanceof Error ? error.message : String(error)
          results.push({ prompt, text: text.trim(), error: message })
          // Budget/accounting failures must stop the batch, including unsent items.
          if (error instanceof StreamRequestBlockedError || !terminal) blocked = message
        }
      }
    })
    await jobs.finish(jobId, controller.signal.aborted ? 'cancelled' : results.some((item) => item.error) ? 'failed' : 'done', {
      ...(results.some((item) => item.error) ? { error: results.find((item) => item.error)!.error } : {})
    })
    return results
  } catch (error) {
    if (begun) await jobs.finish(jobId, controller.signal.aborted ? 'cancelled' : 'failed', { error: error instanceof Error ? error.message : String(error) })
    throw error
  } finally {
    clearTimeout(timer)
    options?.signal?.removeEventListener('abort', abort)
    active.delete(batchId)
  }
}
