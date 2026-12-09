import { promises as fs } from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { dataDir } from '../main/config'
import { serialize, writeTextAtomic } from '../main/atomic'
import { recordUsageOnce, type UsageEntry, type UsageStorageOptions } from './ledger'

export interface BeginRequestInput {
  sessionId?: string
  taskRunId?: string
  model: string
  provider: string
  purpose: string
  inputEstimate?: number
  attempt?: number
}

export interface RequestReceipt extends BeginRequestInput {
  version: 1
  requestId: string
  createdAt: number
  status: 'pending' | 'settled'
  settledAt?: number
  usage?: UsageEntry
  /** 运行时路径，不写入回执；显式 root 永远不会回退到真实数据目录。 */
  root: string
}

export interface RequestUsage {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  cacheWrite1h?: number
  reasoning?: number
  imageOutput?: number
  cost?: { total?: number; totalFromProvider?: boolean }
}

export interface RequestSettlementOptions extends UsageStorageOptions {
  /** 调用方已确认的 provider/预算权威费用；不能把 SDK catalog estimate 当作实报值。 */
  costFromProvider?: number
}

export interface RequestSettlement {
  usage?: RequestUsage
  incomplete?: boolean
  estimated?: boolean
  durationMs?: number
  attempt?: number
  stopReason?: string
  error?: unknown
  errorMessage?: string
}

function requestFile(root: string, requestId: string): string {
  // ID 仅由 beginRequest 生成；恢复文件也必须遵守同一格式，不能用作路径。
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(requestId)) throw new Error('Invalid request receipt ID')
  return path.join(root, 'pi', 'requests', `${requestId}.json`)
}

function nonnegative(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(`Invalid request ${name}`)
  return value
}

function validateIntent(input: BeginRequestInput): void {
  for (const key of ['model', 'provider', 'purpose'] as const) {
    if (typeof input[key] !== 'string' || !input[key].trim()) throw new Error(`Request ${key} is required`)
  }
  for (const key of ['sessionId', 'taskRunId'] as const) {
    if (input[key] !== undefined && (typeof input[key] !== 'string' || !input[key].trim())) throw new Error(`Invalid request ${key}`)
  }
  if (input.inputEstimate !== undefined) nonnegative(input.inputEstimate, 'inputEstimate')
  if (input.attempt !== undefined && (!Number.isSafeInteger(input.attempt) || input.attempt < 0)) throw new Error('Invalid request attempt')
}

/** 明确挑选持久字段，绝不序列化 message、headers、鉴权配置或 error 原文。 */
function intentFields(input: BeginRequestInput): BeginRequestInput {
  return {
    model: input.model,
    provider: input.provider,
    purpose: input.purpose,
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(input.taskRunId !== undefined ? { taskRunId: input.taskRunId } : {}),
    ...(input.inputEstimate !== undefined ? { inputEstimate: input.inputEstimate } : {}),
    ...(input.attempt !== undefined ? { attempt: input.attempt } : {})
  }
}

async function saveReceipt(receipt: RequestReceipt): Promise<void> {
  const disk = {
    ...intentFields(receipt),
    version: receipt.version,
    requestId: receipt.requestId,
    createdAt: receipt.createdAt,
    status: receipt.status,
    ...(receipt.settledAt !== undefined ? { settledAt: receipt.settledAt } : {}),
    ...(receipt.usage ? { usage: receipt.usage } : {})
  }
  await writeTextAtomic(requestFile(receipt.root, receipt.requestId), `${JSON.stringify(disk)}\n`, { bak: false })
}

async function loadReceipt(root: string, requestId: string): Promise<RequestReceipt> {
  const saved = JSON.parse(await fs.readFile(requestFile(root, requestId), 'utf8')) as RequestReceipt
  if (!saved || saved.version !== 1 || saved.requestId !== requestId
    || (saved.status !== 'pending' && saved.status !== 'settled')) throw new Error('Invalid request receipt')
  validateIntent(saved)
  nonnegative(saved.createdAt, 'createdAt')
  if (saved.status === 'settled') {
    nonnegative(saved.settledAt, 'settledAt')
    const usage = saved.usage
    if (!usage || usage.requestId !== requestId || usage.model !== saved.model || usage.provider !== saved.provider
      || usage.purpose !== saved.purpose || usage.sessionId !== saved.sessionId || usage.taskRunId !== saved.taskRunId
      || typeof usage.currency !== 'string' || typeof usage.task !== 'string') throw new Error('Invalid settled request receipt')
    for (const key of ['at', 'input', 'output', 'cacheRead', 'cacheWrite', 'cost'] as const) nonnegative(usage[key], key)
  } else if (saved.usage !== undefined || saved.settledAt !== undefined) {
    throw new Error('Invalid pending request receipt')
  }
  return { ...saved, root }
}

/** 必须在预算 flush 后 await；成功返回才允许发请求。每个实际请求/SDK retry 都创建一个新 ID。 */
export async function beginRequest(input: BeginRequestInput, options: UsageStorageOptions = {}): Promise<RequestReceipt> {
  validateIntent(input)
  const receipt: RequestReceipt = {
    ...intentFields(input),
    version: 1,
    requestId: randomUUID(),
    createdAt: Date.now(),
    status: 'pending',
    root: path.resolve(options.root ?? dataDir())
  }
  await saveReceipt(receipt)
  return receipt
}

function settlementUsage(value: RequestUsage | RequestSettlement | undefined): { usage?: RequestUsage; details: RequestSettlement } {
  if (value === undefined) return { details: {} }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid request settlement')
  const details = value as RequestSettlement
  const usage = 'usage' in value ? details.usage
    : ['input', 'output', 'cacheRead', 'cacheWrite'].some((key) => key in value) ? value as RequestUsage : undefined
  if (usage !== undefined && (!usage || typeof usage !== 'object' || Array.isArray(usage))) throw new Error('Invalid provider usage')
  return { usage, details }
}

/**
 * 先严格幂等账本，再原子更新回执。两文件之间中断时，重复 settle/recover
 * 使用相同 requestId 取回已有账本行，不能将其重记为估算/不完整调用。
 */
export async function settleRequest(
  receipt: RequestReceipt,
  messageOrUsage?: RequestUsage | RequestSettlement,
  options: RequestSettlementOptions = {}
): Promise<RequestReceipt> {
  const root = path.resolve(options.root ?? receipt.root ?? dataDir())
  const file = requestFile(root, receipt.requestId)
  return serialize(file, async () => {
    const saved = await loadReceipt(root, receipt.requestId)
    if (saved.status === 'settled') return saved
    const { usage, details } = settlementUsage(messageOrUsage)
    const hasUsage = usage !== undefined && ['input', 'output', 'cacheRead', 'cacheWrite'].some((key) => usage[key as keyof RequestUsage] !== undefined)
    const tokens = (key: 'input' | 'output' | 'cacheRead' | 'cacheWrite'): number =>
      usage?.[key] === undefined ? 0 : nonnegative(usage[key], key)
    const incomplete = details.incomplete ?? (!hasUsage || details.stopReason === 'error' || details.stopReason === 'aborted')
    const estimated = !hasUsage || details.estimated === true
    const cost = usage?.cost
    if (cost?.total !== undefined) nonnegative(cost.total, 'provider cost')
    const costFromProvider = options.costFromProvider ?? (hasUsage && cost?.totalFromProvider === true ? cost.total : undefined)
    if (costFromProvider !== undefined) nonnegative(costFromProvider, 'costFromProvider')
    const row = await recordUsageOnce({
      at: saved.createdAt,
      task: saved.purpose,
      purpose: saved.purpose,
      requestId: saved.requestId,
      model: saved.model,
      provider: saved.provider,
      sessionId: saved.sessionId,
      taskRunId: saved.taskRunId,
      attempt: details.attempt ?? saved.attempt,
      durationMs: details.durationMs === undefined ? Math.max(0, Date.now() - saved.createdAt) : nonnegative(details.durationMs, 'durationMs'),
      input: hasUsage ? tokens('input') : (saved.inputEstimate ?? 0),
      output: hasUsage ? tokens('output') : 0,
      cacheRead: hasUsage ? tokens('cacheRead') : 0,
      cacheWrite: hasUsage ? tokens('cacheWrite') : 0,
      ...(usage?.cacheWrite1h !== undefined ? { cacheWrite1h: nonnegative(usage.cacheWrite1h, 'cacheWrite1h') } : {}),
      ...(usage?.reasoning !== undefined ? { reasoning: nonnegative(usage.reasoning, 'reasoning') } : {}),
      ...(usage?.imageOutput !== undefined ? { imageOutput: nonnegative(usage.imageOutput, 'imageOutput') } : {}),
      // Pi 的 cost.total 默认可能是 catalog estimate；仅显式 provider 标志才是实报费用。
      ...(costFromProvider !== undefined ? { costFromProvider } : {}),
      estimated,
      incomplete,
      ...(details.error || details.errorMessage ? { error: 'Request failed (provider details omitted)' } : {})
    }, { root })
    if (row.model !== saved.model || row.provider !== saved.provider || row.purpose !== saved.purpose
      || row.sessionId !== saved.sessionId || row.taskRunId !== saved.taskRunId) throw new Error('Request identity does not match usage ledger')
    const settled: RequestReceipt = { ...saved, status: 'settled', settledAt: Date.now(), usage: row }
    await saveReceipt(settled)
    return settled
  })
}

/** Read validated intents for one owner, including already settled rows after a recovery crash. */
export async function listRequestReceipts(
  options: UsageStorageOptions & { sessionId?: string; taskRunId?: string } = {}
): Promise<RequestReceipt[]> {
  const root = path.resolve(options.root ?? dataDir())
  let files: string[]
  try { files = await fs.readdir(path.join(root, 'pi', 'requests')) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
  const receipts: RequestReceipt[] = []
  for (const file of files.sort()) {
    if (!file.endsWith('.json')) continue
    const receipt = await loadReceipt(root, file.slice(0, -5))
    if ((options.sessionId !== undefined && receipt.sessionId !== options.sessionId)
      || (options.taskRunId !== undefined && receipt.taskRunId !== options.taskRunId)) continue
    receipts.push(receipt)
  }
  return receipts
}

/** 进程重开后按 session/task 恢复；结果中的 usage 是账本权威行，调用方可据此恢复预算事件。 */
export async function recoverPendingRequests(
  options: UsageStorageOptions & { sessionId?: string; taskRunId?: string } = {}
): Promise<RequestReceipt[]> {
  const root = path.resolve(options.root ?? dataDir())
  let files: string[]
  try {
    files = await fs.readdir(path.join(root, 'pi', 'requests'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const recovered: RequestReceipt[] = []
  for (const file of files.sort()) {
    if (!file.endsWith('.json')) continue // 未提交的 .tmp 不是请求意图。
    const receipt = await loadReceipt(root, file.slice(0, -5))
    if (receipt.status !== 'pending' || (options.sessionId !== undefined && receipt.sessionId !== options.sessionId)
      || (options.taskRunId !== undefined && receipt.taskRunId !== options.taskRunId)) continue
    recovered.push(await settleRequest(receipt, { incomplete: true, estimated: true }, { root }))
  }
  return recovered
}
