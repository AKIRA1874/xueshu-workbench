import { runToolCall, type AgentTool, type AgentToolCall, type AgentToolResult } from '@earendil-works/pi-agent-core'
import type { RunToolCallOptions } from '@earendil-works/pi-agent-core'
import { contractFor, type ToolContract } from './toolContract'

const contracted = Symbol('policy-tool-contract')
const READ_ONLY = new Set(['read_file', 'read_image', 'list_dir', 'search_text', 'search', 'load_skill'])
/** Replay safety alone is not read-only: todo/classification tools can mutate state or incur cost. */
export function isReadonlyTool(tool: AgentTool<any>): boolean {
  return READ_ONLY.has(tool.name) || (tool as AgentTool<any> & { readOnly?: boolean }).readOnly === true
}
const failure = (error: unknown): AgentToolResult<any> => ({
  content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
  details: {}, isError: true
})

/** A JSON-only deep snapshot: never retain the object a model, extension or confirmation UI can mutate. */
export function snapshotToolArguments(args: unknown): Readonly<Record<string, unknown>> {
  const copy = JSON.parse(JSON.stringify(args ?? {}))
  if (!copy || typeof copy !== 'object' || Array.isArray(copy)) throw new Error('工具参数必须是 JSON 对象')
  const freeze = (value: any): any => {
    if (value && typeof value === 'object') { for (const child of Object.values(value)) freeze(child); Object.freeze(value) }
    return value
  }
  return freeze(copy)
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`
  return JSON.stringify(value)
}

/** Single-use approval, bound to call ID, tool name and the exact reviewed JSON parameters. */
export class ApprovalSnapshots {
  private entries = new Map<string, { name: string; args: Readonly<Record<string, unknown>>; fingerprint: string }>()
  approve(id: string, name: string, args: unknown): Readonly<Record<string, unknown>> {
    if (this.entries.has(id)) throw new Error('工具调用 ID 已存在批准记录')
    const snapshot = snapshotToolArguments(args)
    this.entries.set(id, { name, args: snapshot, fingerprint: canonical(snapshot) })
    return snapshot
  }
  consume(id: string, name: string, args: unknown): Readonly<Record<string, unknown>> {
    const approved = this.entries.get(id)
    this.entries.delete(id)
    if (!approved || approved.name !== name || approved.fingerprint !== canonical(snapshotToolArguments(args))) throw new Error('工具参数已改变或缺少批准，必须重新确认')
    return approved.args
  }
  discard(id: string): void { this.entries.delete(id) }
  clear(): void { this.entries.clear() }
}

/** Cancellation-aware version of the established contract; only known idempotent reads may retry. */
export function applyPolicyToolContract<T extends AgentTool<any>>(tool: T, override?: ToolContract): T {
  if ((tool as any)[contracted]) return tool
  const contract = override ?? contractFor(tool.name)
  const retries = contract.idempotent && !contract.sideEffect ? contract.retries : 0
  const wrapped = { ...tool, [contracted]: true, execute: async (id: string, args: any, signal?: AbortSignal, update?: any) => {
    let last: AgentToolResult<any> = failure('工具未执行')
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (signal?.aborted) return failure('工具调用已取消')
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      let rejectInterrupted: (reason: Error) => void = () => undefined
      const interrupted = new Promise<never>((_resolve, reject) => { rejectInterrupted = reject })
      if (contract.sideEffect) void interrupted.catch(() => undefined)
      const abort = () => { controller.abort(); rejectInterrupted(new Error('工具调用已取消')) }
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
      try {
        // Never time out writes: Promise.race cannot roll back a write that committed.
        if (contract.timeoutMs > 0 && !contract.sideEffect) timer = setTimeout(() => {
          controller.abort(); rejectInterrupted(new Error(`工具 ${tool.name} 超过 ${contract.timeoutMs}ms`))
        }, contract.timeoutMs)
        const work = Promise.resolve().then(() => {
          if (controller.signal.aborted) throw new Error('工具调用已取消')
          return tool.execute(id, args, controller.signal, update)
        })
        // Writes must settle to reveal committed results. Reads can stop waiting immediately.
        last = await (contract.sideEffect ? work : Promise.race([work, interrupted]))
        if (!last || !Array.isArray(last.content)) last = failure('工具返回无效结果')
        if (signal?.aborted && !contract.sideEffect) return failure('工具调用已取消')
        if (!last.isError || attempt === retries) return last
      } catch (error) {
        last = failure(error)
        if (signal?.aborted || attempt === retries) return last
      } finally {
        if (timer) clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        // A write never races this promise, so consume any cancellation rejection.
        if (contract.sideEffect) void interrupted.catch(() => undefined)
      }
    }
    return last
  } }
  return wrapped as T
}

export interface PolicyToolCallOptions extends RunToolCallOptions {
  /** Optional lifecycle audit; includes validation/unknown/blocked failures that skip afterToolCall. */
  onResult?: (call: AgentToolCall, result: AgentToolResult<any>, durationMs: number) => void | Promise<void>
}

/** Actual Pi 1.7.0 adapter: same validation and before/after hooks as model-issued calls, no second loop/history. */
export async function executePolicyToolCall(call: AgentToolCall, options: PolicyToolCallOptions): Promise<AgentToolResult<any>> {
  const started = Date.now()
  const outcome = await runToolCall(call, { ...options, tools: options.tools.map((tool) => applyPolicyToolContract(tool)) })
  // Pi's outcome flag is authoritative, and is not always copied into result.isError.
  const result = { ...outcome.result, isError: outcome.isError || Boolean(outcome.result.isError) }
  await options.onResult?.(call, result, outcome.durationMs ?? Date.now() - started)
  return result
}
