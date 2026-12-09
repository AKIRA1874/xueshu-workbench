import type { AssistantMessage } from '@earendil-works/pi-ai'
import { estimateTokens } from './context'

/** A task budget is not the billing ledger or the last-request context meter. Cache tokens count too. */
export interface TaskBudget {
  runId: string
  requests: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  estimatedTokens: number
}
const nonnegative = (n: unknown): number => typeof n === 'number' && Number.isFinite(n) ? Math.max(0, n) : 0
export const emptyTaskBudget = (runId: string): TaskBudget => ({ runId, requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, estimatedTokens: 0 })
export const budgetTokens = (budget: TaskBudget): number => budget.input + budget.output + budget.cacheRead + budget.cacheWrite + budget.estimatedTokens
export function addBudgetMessage(budget: TaskBudget, message: AssistantMessage, requestTokens = 0): TaskBudget {
  const usage = message.usage
  const delta = { input: nonnegative(usage?.input), output: nonnegative(usage?.output), cacheRead: nonnegative(usage?.cacheRead), cacheWrite: nonnegative(usage?.cacheWrite) }
  const known = Object.values(delta).reduce((a, b) => a + b, 0)
  // Missing/zero usage on a sent request is explicitly an estimate, never invented provider billing.
  const estimatedTokens = known ? 0 : Math.max(1, requestTokens) + estimateTokens([message as never])
  return { ...budget, requests: budget.requests + 1, input: budget.input + delta.input, output: budget.output + delta.output,
    cacheRead: budget.cacheRead + delta.cacheRead, cacheWrite: budget.cacheWrite + delta.cacheWrite,
    estimatedTokens: budget.estimatedTokens + estimatedTokens }
}
export function restoreBudget(run: { id: string; prompt: string; createdAt: number; usage?: { input: number; output: number; cacheRead: number; cacheWrite: number }; budget?: TaskBudget }, messages: unknown[]): TaskBudget {
  let start = messages.findIndex((m: any) => m?.taskRunId === run.id)
  if (start < 0) start = messages.findIndex((m: any) => m?.role === 'user' && m.timestamp >= run.createdAt - 1000 &&
    (typeof m.content === 'string' ? m.content : (m.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('')) === run.prompt)
  let derived = emptyTaskBudget(run.id)
  if (start >= 0) for (let i = start; i < messages.length; i++) {
    const m = messages[i] as AssistantMessage & { localRequestBlocked?: boolean }
    if (m?.role === 'assistant' && !m.localRequestBlocked) derived = addBudgetMessage(derived, m, estimateTokens(messages.slice(start, i) as never))
  }
  const saved = run.budget?.runId === run.id ? run.budget : undefined
  const out = { ...derived }
  for (const key of ['requests', 'input', 'output', 'cacheRead', 'cacheWrite', 'estimatedTokens'] as const) {
    out[key] = Math.max(out[key], nonnegative(saved?.[key]), nonnegative(key in (run.usage ?? {}) ? (run.usage as any)[key] : 0))
  }
  return out
}
