import { promises as fs } from 'node:fs'
import path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { writeTextAtomic } from './atomic.ts'
import type { LlmConfig } from './config'

export interface DocumentBudgetLimits {
  tokenBudget?: number
  maxRequests?: number
  /** No implicit monetary cap or currency. An injected cap requires matching configured pricing. */
  costBudget?: number
  currency?: string
}

export interface DocumentJobUsage {
  requests: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  estimatedTokens: number
  cost: number
  estimatedCost: number
}

export interface DocumentJobSnapshot {
  jobId: string
  type: 'paper' | 'doc'
  id: string
  status: 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted'
  seq: number
  startedAt: number
  updatedAt: number
  sectionId?: string
  text?: string
  segments?: string[]
  sourceText?: string
  error?: string
  savedRev?: number
  baselineText?: string
  baselineSegments?: string[]
  baselineRev?: number
  taskRunId?: string
  model?: { providerId: string; modelId: string }
  /** Direct generation has no tools or approval requests; it is not parallel chat. */
  approval?: { mode: 'none'; owner: string }
  budget?: { groupId: string; scope: 'overlapping-document-jobs'; limits: DocumentBudgetLimits; pricing?: LlmConfig['pricing']; usage: DocumentJobUsage }
}

type RequestUsage = Partial<Pick<DocumentJobUsage, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>>
export interface DocumentRequestPermit {
  signal: AbortSignal
  jobId: string
  taskRunId?: string
  settle(usage?: RequestUsage): Promise<void>
}
const requestContext = new AsyncLocalStorage<{ jobs: DocumentJobs; jobId: string }>()

/** Called at the real non-Agent provider boundary, including each translation retry. */
export async function acquireDocumentRequest(input: { cfg: LlmConfig; messages: unknown; maxTokens?: number; signal?: AbortSignal }): Promise<DocumentRequestPermit | undefined> {
  const context = requestContext.getStore()
  return context?.jobs.acquire(context.jobId, input)
}

/** Main-process authority. Recovery never replays requests, tools or approvals. */
export class DocumentJobs {
  readonly maxConcurrent = 2
  private records = new Map<string, DocumentJobSnapshot>()
  private controllers = new Map<string, AbortController>()
  private chain: Promise<unknown> = Promise.resolve()
  private ready: Promise<void> | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private diskError: Error | undefined
  private requests = 0
  private waiters = new Set<() => void>()
  private groupId = ''

  constructor(private readonly root: string, private readonly notify: (job: DocumentJobSnapshot) => void = () => {}, private readonly sharedLimits: DocumentBudgetLimits = {}) {}

  init(): Promise<void> {
    return this.ready ??= (async () => {
      let rows: DocumentJobSnapshot[] = []
      try { rows = JSON.parse(await fs.readFile(path.join(this.root, 'snapshots.json'), 'utf8')) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      if (!Array.isArray(rows)) throw new Error('后台文稿任务存储无效')
      let interrupted = false
      for (const row of rows) {
        if (!row?.jobId || !row.id || !['paper', 'doc'].includes(row.type)) continue
        if (row.status === 'running') {
          row.status = 'interrupted'
          row.error = '主进程已重启；已恢复保存的内容，未自动重跑模型、工具或审批。'
          row.seq += 1
          row.updatedAt = Date.now()
          interrupted = true
        }
        this.records.set(row.jobId, row)
      }
      if (interrupted) await this.persist()
    })()
  }

  private persist(): Promise<void> {
    const text = JSON.stringify([...this.records.values()])
    const pending = this.chain.then(() => writeTextAtomic(path.join(this.root, 'snapshots.json'), text))
    this.chain = pending.then(() => { this.diskError = undefined }, (error) => {
      this.diskError = error instanceof Error ? error : new Error(String(error))
    })
    return pending
  }

  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    await this.persist()
    if (this.diskError) throw this.diskError
  }

  private changed(row: DocumentJobSnapshot): void {
    row.seq += 1
    row.updatedAt = Date.now()
    this.notify(structuredClone(row))
  }

  async list(target: { type: 'paper' | 'doc'; id: string }): Promise<DocumentJobSnapshot[]> {
    await this.init()
    return [...this.records.values()].filter((row) => row.type === target.type && row.id === target.id).map((row) => structuredClone(row))
  }

  async begin(input: Omit<DocumentJobSnapshot, 'status' | 'seq' | 'startedAt' | 'updatedAt'>, controller: AbortController): Promise<void> {
    await this.init()
    controller.signal.throwIfAborted()
    if (this.records.has(input.jobId)) throw new Error('任务 ID 已使用；恢复只能读取快照，不能重跑同一任务')
    if (this.controllers.size >= this.maxConcurrent) throw new Error('后台文稿总并发上限为 2，请等待或取消现有任务')
    if ([...this.records.values()].some((row) => row.status === 'running' && row.type === input.type && row.id === input.id)) throw new Error('这篇文稿已有后台任务，请先等待或取消')
    // One budget cohort lasts until all overlapping jobs finish. A new independent task starts fresh.
    if (!this.controllers.size) this.groupId = input.jobId
    const now = Date.now()
    this.records.set(input.jobId, { ...structuredClone(input), status: 'running', seq: 1, startedAt: now, updatedAt: now })
    this.controllers.set(input.jobId, controller)
    try { await this.flush() } catch (error) {
      this.controllers.delete(input.jobId)
      this.records.delete(input.jobId)
      throw error
    }
    this.notify(structuredClone(this.records.get(input.jobId)!))
  }

  async run<T>(jobId: string, taskRunId: string, cfg: LlmConfig, limits: DocumentBudgetLimits, work: () => Promise<T>): Promise<T> {
    const row = this.records.get(jobId)
    // Legacy callers without a persistent document keep their existing execution path.
    if (!row) return work()
    const controller = this.controllers.get(jobId)
    if (!controller || row.status !== 'running') throw new Error('后台文稿任务已结束，不能重新发起请求')
    if (row.budget) throw new Error('后台文稿预算已配置，不能重置已发生消耗')
    controller.signal.throwIfAborted()
    row.taskRunId = taskRunId
    row.model = { providerId: cfg.providerId ?? '', modelId: cfg.model }
    row.approval = { mode: 'none', owner: taskRunId }
    row.budget = {
      groupId: this.groupId, scope: 'overlapping-document-jobs', limits: { ...limits, ...this.sharedLimits }, pricing: cfg.pricing,
      usage: { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, estimatedTokens: 0, cost: 0, estimatedCost: 0 }
    }
    this.changed(row)
    await this.flush()
    return requestContext.run({ jobs: this, jobId }, work)
  }

  evidence(jobId: string): { usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number }; details: Record<string, unknown> } | undefined {
    const row = this.records.get(jobId)
    if (!row?.budget) return
    const { input, output, cacheRead, cacheWrite, cost, estimatedCost } = row.budget.usage
    return structuredClone({
      usage: { input, output, cacheRead, cacheWrite, cost: cost + estimatedCost },
      details: { documentJobId: row.jobId, taskRunId: row.taskRunId, model: row.model, approval: row.approval, budget: row.budget }
    })
  }

  async acquire(jobId: string, input: { cfg: LlmConfig; messages: unknown; maxTokens?: number; signal?: AbortSignal }): Promise<DocumentRequestPermit> {
    const row = this.records.get(jobId)
    const controller = this.controllers.get(jobId)
    if (!row?.budget || !controller) throw new Error('后台文稿预算归属缺失，未发送请求')
    const signal = input.signal ? AbortSignal.any([controller.signal, input.signal]) : controller.signal
    while (this.requests >= this.maxConcurrent) {
      signal.throwIfAborted()
      await new Promise<void>((resolve, reject) => {
        const wake = (): void => { this.waiters.delete(wake); signal.removeEventListener('abort', abort); resolve() }
        const abort = (): void => { this.waiters.delete(wake); signal.removeEventListener('abort', abort); reject(new Error('后台文稿请求已取消')) }
        this.waiters.add(wake)
        signal.addEventListener('abort', abort, { once: true })
      })
    }
    signal.throwIfAborted()
    if (row.status !== 'running') throw new Error('后台文稿任务已结束，未发送请求')
    const budget = row.budget
    const positive = (value: number | undefined): number | undefined => Number.isFinite(value) && value! > 0 ? value : undefined
    const inputTokens = Math.max(1, Math.ceil(JSON.stringify(input.messages).length / 2))
    const outputTokens = Math.max(1, Math.ceil(input.maxTokens ?? input.cfg.maxTokens ?? 1024))
    const reservation = inputTokens + outputTokens
    const pricing = input.cfg.pricing
    const cost = pricing ? (inputTokens * pricing.inputPerMillion + outputTokens * pricing.outputPerMillion) / 1e6 : 0
    const group = [...this.records.values()].filter((item) => item.budget?.groupId === budget.groupId)
    const total = group.reduce((sum, item) => {
      const usage = item.budget!.usage
      sum.tokens += usage.input + usage.output + usage.cacheRead + usage.cacheWrite + usage.estimatedTokens
      sum.cost += usage.cost + usage.estimatedCost
      return sum
    }, { tokens: 0, cost: 0 })
    const tokenLimits = group.map((item) => positive(item.budget!.limits.tokenBudget)).filter((value): value is number => value !== undefined)
    const tokenLimit = tokenLimits.length ? Math.min(...tokenLimits) : undefined
    let denied = ''
    if (positive(budget.limits.maxRequests) && budget.usage.requests >= budget.limits.maxRequests!) denied = '后台文稿请求次数预算已到达'
    if (tokenLimit !== undefined && total.tokens + reservation > tokenLimit) denied = '后台文稿共享 token 预算不足（含在途请求预留）'
    const caps = group.map((item) => item.budget!.limits).filter((limits) => limits.costBudget !== undefined)
    for (const cap of caps) {
      if (!pricing || !cap.currency || pricing.currency !== cap.currency || !Number.isFinite(pricing.inputPerMillion) || pricing.inputPerMillion < 0 || !Number.isFinite(pricing.outputPerMillion) || pricing.outputPerMillion < 0 || !Number.isFinite(cost) || cost < 0 || !Number.isFinite(cap.costBudget) || cap.costBudget! < 0) {
        denied = '后台文稿费用预算缺少同币种有效价格，未发送请求'
      } else if (total.cost + cost > cap.costBudget! || total.cost >= cap.costBudget!) denied = '后台文稿共享费用预算已到达'
    }
    if (denied) {
      row.error = denied
      this.changed(row)
      await this.flush()
      throw new Error(denied)
    }
    this.requests += 1
    budget.usage.requests += 1
    budget.usage.estimatedTokens += reservation
    budget.usage.estimatedCost += cost
    this.changed(row)
    const release = (): void => { this.requests -= 1; for (const wake of [...this.waiters]) wake() }
    try {
      // Reserve durably before invoking the provider; an interrupted request keeps its conservative estimate.
      await this.flush()
      signal.throwIfAborted()
    } catch (error) { release(); throw error }
    let settled = false
    return {
      signal, jobId, taskRunId: row.taskRunId,
      settle: async (usage) => {
        if (settled) return
        settled = true
        try {
          const valid = usage && ['input', 'output', 'cacheRead', 'cacheWrite'].some((key) => Number((usage as Record<string, number>)[key]) > 0)
          if (valid) {
            const n = (value = 0): number => Number.isFinite(value) && value > 0 ? value : 0
            const actual = { input: n(usage.input), output: n(usage.output), cacheRead: n(usage.cacheRead), cacheWrite: n(usage.cacheWrite) }
            budget.usage.estimatedTokens = Math.max(0, budget.usage.estimatedTokens - reservation)
            budget.usage.estimatedCost = Math.max(0, budget.usage.estimatedCost - cost)
            for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) budget.usage[key] += actual[key]
            if (pricing) budget.usage.cost += ((actual.input + actual.cacheRead + actual.cacheWrite) * pricing.inputPerMillion + actual.output * pricing.outputPerMillion) / 1e6
          }
          this.changed(row)
          await this.flush()
        } finally { release() }
      }
    }
  }

  patch(jobId: string, patch: Pick<Partial<DocumentJobSnapshot>, 'text' | 'segments' | 'error'>): void {
    const row = this.records.get(jobId)
    if (!row || row.status !== 'running' || this.controllers.get(jobId)?.signal.aborted) return
    Object.assign(row, structuredClone(patch), { seq: row.seq + 1, updatedAt: Date.now() })
    this.notify(structuredClone(row))
    if (!this.timer) this.timer = setTimeout(() => {
      this.timer = undefined
      void this.persist().catch(() => undefined)
    }, 250)
  }

  async finish(jobId: string, status: 'done' | 'failed' | 'cancelled', patch: Pick<Partial<DocumentJobSnapshot>, 'text' | 'segments' | 'error' | 'savedRev'> = {}): Promise<void> {
    const row = this.records.get(jobId)
    if (!row || row.status !== 'running') return
    const signal = this.controllers.get(jobId)?.signal
    Object.assign(row, structuredClone(patch), { status: signal?.aborted ? signal.reason === 'timeout' ? 'failed' : 'cancelled' : status, seq: row.seq + 1, updatedAt: Date.now() })
    this.controllers.delete(jobId)
    try { await this.flush() } catch (error) {
      row.status = 'failed'
      row.error = `后台任务快照保存失败：${String(error)}`
      row.seq += 1
      row.updatedAt = Date.now()
      this.notify(structuredClone(row))
      throw error
    }
    this.notify(structuredClone(row))
  }

  cancel(jobId: string): boolean {
    const controller = this.controllers.get(jobId)
    controller?.abort('user')
    return Boolean(controller)
  }
}
