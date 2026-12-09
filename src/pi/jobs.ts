import { randomUUID } from 'crypto'
import { promises as fs } from 'fs'
import path from 'path'
import type { DeferredHandle, Model } from '@earendil-works/pi-ai'
import { contentText } from '@earendil-works/pi-ai'
import type { AppConfig, LlmConfig } from '../main/config'
import { dataDir } from '../main/config'
import { runtimeFor, runtimeForLlm } from './runtime'

/**
 * 延迟任务（deferred）句柄落盘。
 * provider 返回 handle 后立刻写 data/pi/jobs/<id>.json，应用重启后能列出未完成任务；
 * 运行中的 handle 同时放在内存里，取消按钮无需重新解析模型配置。
 */

export interface DeferredJob {
  id: string
  task: string
  provider: string
  model: string
  createdAt: number
  expiresAt?: number
  status: 'waiting' | 'done' | 'error' | 'cancelled'
  handle?: DeferredHandle
  error?: string
  result?: string
}

const active = new Map<string, { job: DeferredJob; model: Model<any>; models: any }>()

function dir(): string {
  return path.join(dataDir(), 'pi', 'jobs')
}

function file(id: string): string {
  return path.join(dir(), `${id}.json`)
}

export async function createJob(input: {
  task: string
  model: Model<any>
  models: any
  handle: DeferredHandle
}): Promise<DeferredJob> {
  const job: DeferredJob = {
    id: randomUUID(),
    task: input.task,
    provider: String((input.model as { provider?: string }).provider ?? ''),
    model: String((input.model as { id?: string }).id ?? ''),
    createdAt: Date.now(),
    expiresAt: (input.handle as { expiresAt?: number })?.expiresAt,
    status: 'waiting',
    handle: input.handle
  }
  await fs.mkdir(dir(), { recursive: true })
  await fs.writeFile(file(job.id), JSON.stringify(job, null, 2), 'utf-8')
  active.set(job.id, { job, model: input.model, models: input.models })
  return job
}

export async function finishJob(id: string, status: DeferredJob['status'], error?: string): Promise<void> {
  const entry = active.get(id)
  if (entry) {
    entry.job.status = status
    entry.job.error = error
    delete entry.job.handle
    await fs.writeFile(file(id), JSON.stringify(entry.job, null, 2), 'utf-8')
    active.delete(id)
    return
  }
  const existing = await readJob(id)
  if (!existing) return
  existing.status = status
  existing.error = error
  delete existing.handle
  await fs.writeFile(file(id), JSON.stringify(existing, null, 2), 'utf-8')
}

export async function readJob(id: string): Promise<DeferredJob | undefined> {
  try {
    return JSON.parse(await fs.readFile(file(id), 'utf-8')) as DeferredJob
  } catch {
    return undefined
  }
}

export async function listJobs(): Promise<DeferredJob[]> {
  try {
    const names = await fs.readdir(dir())
    const rows = await Promise.all(
      names
        .filter((name) => name.endsWith('.json'))
        .map(async (name) => readJob(name.slice(0, -5)))
    )
    return rows
      .filter((row): row is DeferredJob => Boolean(row))
      .map((row) => ({ ...row, handle: undefined }))
      .sort((a, b) => b.createdAt - a.createdAt)
  } catch {
    return []
  }
}

export async function cancelJob(id: string): Promise<{ ok: boolean; error?: string }> {
  const entry = active.get(id)
  if (!entry) {
    const stored = await readJob(id)
    if (!stored) return { ok: false, error: '任务不存在' }
    if (stored.status !== 'waiting') return { ok: false, error: '任务已经结束' }
    // 重启后拿不到原鉴权，但本地状态必须能收尾；标记取消并丢弃句柄，避免任务列表永远挂着。
    stored.status = 'cancelled'
    delete stored.handle
    await fs.writeFile(file(id), JSON.stringify(stored, null, 2), 'utf-8')
    return { ok: true }
  }
  try {
    await entry.models.cancelDeferred(entry.model, entry.job.handle)
    await finishJob(id, 'cancelled')
    return { ok: true }
  } catch (err) {
    return { ok: false, error: String((err as Error)?.message ?? err) }
  }
}

/**
 * 重启后恢复：用当前配置重新解析 provider/model，再轮询一次。
 * 结果写回 job JSON；论文页可以在任务列表里查看最后结果。
 */
export async function resumeJob(
  id: string,
  cfg: AppConfig,
  llm?: LlmConfig
): Promise<{ ok: boolean; result?: string; error?: string }> {
  const job = await readJob(id)
  if (!job) return { ok: false, error: '任务不存在' }
  if (!job.handle) return { ok: false, error: '句柄已丢失，无法恢复' }
  const adhoc = job.provider.startsWith('adhoc:') && llm ? runtimeForLlm(llm) : undefined
  const runtime = adhoc?.models ?? runtimeFor(cfg)
  const model = runtime.getModel(job.provider, job.model) ?? (adhoc && job.model === llm?.model ? adhoc.model : null)
  if (!model) return { ok: false, error: '当前配置里找不到原模型，请先恢复对应供应商' }
  try {
    let text = ''
    let settled = false
    for (let i = 0; i < 120; i++) {
      const stream = runtime.streamDeferred(model, job.handle, { wait: 15_000 })
      let deferred: unknown
      for await (const event of stream) {
        if (event.type === 'text_delta') text += event.delta ?? ''
        if (event.type === 'done' && (event as { message?: { deferred?: unknown } }).message?.deferred) {
          deferred = (event as { message?: { deferred?: unknown } }).message?.deferred
          break
        }
        if (event.type === 'done') {
          const message = (event as unknown as { message?: { content: Parameters<typeof contentText>[0] } }).message
          if (message?.content && !text) text = contentText(message.content, '\n')
          settled = true
          break
        }
        if (event.type === 'error') throw new Error(String((event as { error?: { errorMessage?: string } }).error?.errorMessage ?? '恢复失败'))
      }
      if (settled) break
      if (!deferred) break
      await new Promise((resolve) => setTimeout(resolve, 3_000))
    }
    job.status = settled ? 'done' : 'error'
    job.result = text.trim()
    delete job.handle
    await fs.writeFile(file(id), JSON.stringify(job, null, 2), 'utf-8')
    return settled ? { ok: true, result: job.result } : { ok: false, error: '任务仍未完成' }
  } catch (err) {
    job.status = 'error'
    job.error = String((err as Error)?.message ?? err)
    await fs.writeFile(file(id), JSON.stringify(job, null, 2), 'utf-8')
    return { ok: false, error: job.error }
  }
}
