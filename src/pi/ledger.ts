import { promises as fs } from 'fs'
import path from 'path'
import type { Usage } from '@earendil-works/pi-ai'
import { dataDir, type PricingConfig } from '../main/config'
import { serialize, writeTextAtomic } from '../main/atomic'

export interface UsageEntry {
  at: number
  task: string
  provider?: string
  model: string
  documentJobId?: string
  taskRunId?: string
  sessionId?: string
  requestId?: string
  purpose?: string
  attempt?: number
  estimated?: boolean
  durationMs?: number
  error?: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cacheWrite1h?: number
  reasoning?: number
  imageOutput?: number
  cost: number
  /** provider 自己返回的成本，和本地估算分开存 */
  costFromProvider?: number
  currency: string
  /** 请求发出去了但没拿到用量（被中止、连接断开）：调用数照记，token 记 0 */
  incomplete?: boolean
}

let pricing: PricingConfig = { currency: 'CNY', inputPerMillion: 0, outputPerMillion: 0 }

/** 每次加载配置后同步价格口径；成本账本只做估算，provider 回传的 cost 另存 */
export function configurePricing(next: PricingConfig): void {
  pricing = { ...pricing, ...next }
}

export function estimateCost(usage: Pick<Usage, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>, p = pricing): number {
  const perM = 1_000_000
  const input = (usage.input ?? 0) / perM
  const output = (usage.output ?? 0) / perM
  const cacheRead = (usage.cacheRead ?? 0) / perM
  const cacheWrite = (usage.cacheWrite ?? 0) / perM
  const total = input * p.inputPerMillion + output * p.outputPerMillion + (cacheRead + cacheWrite) * p.inputPerMillion
  return Math.round(total * 1e6) / 1e6
}

export interface UsageStorageOptions {
  /** dataDir 根目录；测试必须传临时目录。 */
  root?: string
}

export type UsageRecordInput = Omit<UsageEntry, 'at' | 'cost' | 'currency'> & { at?: number; pricing?: PricingConfig }

function ledgerFile(options: UsageStorageOptions = {}): string {
  return path.resolve(options.root ?? dataDir(), 'pi', 'costs.jsonl')
}

function usageRow(entry: UsageRecordInput): UsageEntry {
  return {
    at: entry.at ?? Date.now(),
    task: entry.task,
    provider: entry.provider,
    model: entry.model,
    ...(entry.documentJobId ? { documentJobId: entry.documentJobId } : {}),
    ...(entry.taskRunId ? { taskRunId: entry.taskRunId } : {}),
    ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    ...(entry.requestId ? { requestId: entry.requestId } : {}),
    ...(entry.purpose ? { purpose: entry.purpose } : {}),
    ...(entry.attempt !== undefined ? { attempt: entry.attempt } : {}),
    ...(entry.estimated !== undefined ? { estimated: entry.estimated } : {}),
    ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
    ...(entry.error ? { error: entry.error.slice(0, 300) } : {}),
    input: entry.input ?? 0,
    output: entry.output ?? 0,
    cacheRead: entry.cacheRead ?? 0,
    cacheWrite: entry.cacheWrite ?? 0,
    ...(entry.cacheWrite1h ? { cacheWrite1h: entry.cacheWrite1h } : {}),
    ...(typeof entry.reasoning === 'number' ? { reasoning: entry.reasoning } : {}),
    ...(typeof entry.imageOutput === 'number' ? { imageOutput: entry.imageOutput } : {}),
    cost: estimateCost(entry, entry.pricing ?? pricing),
    ...(typeof entry.costFromProvider === 'number' ? { costFromProvider: entry.costFromProvider } : {}),
    ...(entry.incomplete ? { incomplete: true } : {}),
    currency: entry.pricing?.currency ?? pricing.currency
  }
}

/** 旧调用者仍然 best-effort；和严格接口共用锁，防止追加与原子替换互相覆盖。 */
export async function recordUsage(entry: UsageRecordInput, options: UsageStorageOptions = {}): Promise<void> {
  try {
    const file = ledgerFile(options)
    await serialize(file, async () => {
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.appendFile(file, `${JSON.stringify(usageRow(entry))}\n`, 'utf-8')
    })
  } catch {
    /* 保持旧接口的兼容行为；请求回执只能使用 recordUsageOnce。 */
  }
}

function validateRow(row: UsageEntry): void {
  if (!row || typeof row !== 'object' || typeof row.task !== 'string' || typeof row.model !== 'string'
    || typeof row.currency !== 'string'
    || ['at', 'input', 'output', 'cacheRead', 'cacheWrite', 'cost'].some((key) => {
      const value = row[key as keyof UsageEntry]
      return typeof value !== 'number' || !Number.isFinite(value) || value < 0
    }) || (row.requestId !== undefined && (typeof row.requestId !== 'string' || !row.requestId.trim()))
    || (row.costFromProvider !== undefined && (!Number.isFinite(row.costFromProvider) || row.costFromProvider < 0))
    || (row.attempt !== undefined && (!Number.isSafeInteger(row.attempt) || row.attempt < 0))) {
    throw new Error('Invalid usage ledger row')
  }
}

/**
 * 严格持久幂等：同文件串行、每次从磁盘查重，不依赖进程内的已见 ID 集合。
 * 整文件 fsync 后原子替换，避免中断追加留下半行而丢失防重信息。
 * 账本有损坏或落盘失败时必须拒绝，调用方不得继续 dispatch。
 */
export async function recordUsageOnce(
  entry: UsageRecordInput & { requestId: string },
  options: UsageStorageOptions = {}
): Promise<UsageEntry> {
  if (typeof entry.requestId !== 'string' || !entry.requestId.trim()) throw new Error('requestId is required')
  const row = usageRow(entry)
  validateRow(row)
  const file = ledgerFile(options)
  return serialize(file, async () => {
    let raw = ''
    try {
      raw = await fs.readFile(file, 'utf-8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    let existing: UsageEntry | undefined
    const ids = new Set<string>()
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      const saved = JSON.parse(line) as UsageEntry
      validateRow(saved)
      if (saved.requestId) {
        if (ids.has(saved.requestId)) throw new Error('Duplicate requestId in usage ledger')
        ids.add(saved.requestId)
      }
      if (saved.requestId === entry.requestId) existing = saved
    }
    if (existing) return existing
    const prefix = raw && !raw.endsWith('\n') ? `${raw}\n` : raw
    await writeTextAtomic(file, `${prefix}${JSON.stringify(row)}\n`, { bak: false })
    return row
  })
}

export interface UsageSummary {
  currency: string
  today: { calls: number; input: number; output: number; cost: number }
  total: { calls: number; input: number; output: number; cost: number }
  byTask: Array<{ task: string; calls: number; input: number; output: number; cost: number }>
  byModel: Array<{ model: string; calls: number; input: number; output: number; cost: number }>
}

/** 读取账本并汇总；只用于展示，不参与计费 */
export async function readUsageSummary(): Promise<UsageSummary> {
  const empty = { calls: 0, input: 0, output: 0, cost: 0 }
  const summary: UsageSummary = { currency: pricing.currency, today: { ...empty }, total: { ...empty }, byTask: [], byModel: [] }
  let raw = ''
  try {
    raw = await fs.readFile(ledgerFile(), 'utf-8')
  } catch {
    return summary
  }
  const start = new Date()
  start.setHours(0, 0, 0, 0)
  const todayStart = start.getTime()
  const taskMap = new Map<string, UsageSummary['byTask'][number]>()
  const modelMap = new Map<string, UsageSummary['byModel'][number]>()
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let row: UsageEntry
    try {
      row = JSON.parse(line) as UsageEntry
    } catch {
      continue
    }
    summary.currency = row.currency || summary.currency
    const add = (target: UsageSummary['total']): void => {
      target.calls += 1
      target.input += row.input ?? 0
      target.output += row.output ?? 0
      target.cost += row.cost ?? 0
    }
    add(summary.total)
    if (row.at >= todayStart) add(summary.today)
    const task = taskMap.get(row.task) ?? { task: row.task, ...empty }
    task.calls += 1
    task.input += row.input ?? 0
    task.output += row.output ?? 0
    task.cost += row.cost ?? 0
    taskMap.set(row.task, task)
    const model = modelMap.get(row.model) ?? { model: row.model, ...empty }
    model.calls += 1
    model.input += row.input ?? 0
    model.output += row.output ?? 0
    model.cost += row.cost ?? 0
    modelMap.set(row.model, model)
  }
  const round = (n: number): number => Math.round(n * 1e6) / 1e6
  const tidy = <T extends { cost: number }>(rows: T[]): T[] => rows.map((r) => ({ ...r, cost: round(r.cost) })).sort((a, b) => b.cost - a.cost)
  summary.total.cost = round(summary.total.cost)
  summary.today.cost = round(summary.today.cost)
  summary.byTask = tidy([...taskMap.values()])
  summary.byModel = tidy([...modelMap.values()])
  return summary
}
