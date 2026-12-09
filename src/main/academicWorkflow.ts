import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { serialize, writeJsonAtomic } from './atomic.ts'
import type { AcademicRef, AcademicStateStore, AcademicWorkflow, AcademicOperationReceipt, AcademicExecutionContext } from '../shared/academicTypes.ts'
import { ACADEMIC_READONLY_TOOL_NAMES } from '../shared/academicTypes.ts'
import type { ToolResult } from '../shared/toolResult.ts'

export function academicFingerprint(value: unknown): string {
  const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object'
    ? Object.fromEntries(Object.entries(v).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, value]) => [k, canonical(value)])) : v
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
}
const snapshot = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const keyName = (value: string): string => createHash('sha256').update(value).digest('hex')

/** Copy only known host provenance fields. Never read these identifiers from tool arguments. */
export function academicExecutionContext(context?: AcademicExecutionContext): AcademicExecutionContext | undefined {
  if (!context) return undefined
  const copy: AcademicExecutionContext = {}
  for (const key of ['toolCallId', 'parentToolCallId', 'taskRunId', 'sessionId', 'requestId', 'sdkEntryId'] as const) {
    const value = context[key]
    if (typeof value === 'string' && value.trim()) copy[key] = value
  }
  return Object.keys(copy).length ? copy : undefined
}

/** Stores workflow/receipt metadata only. Domain documents always go through their own services. */
export function createAcademicStateStore(directory: string): AcademicStateStore {
  const root = path.resolve(directory)
  const file = (kind: string, key: string): string => path.join(root, kind, `${keyName(key)}.json`)
  const read = async <T>(kind: string, key: string): Promise<T | null> => {
    try { return JSON.parse(await fs.readFile(file(kind, key), 'utf8')) as T }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
  }
  const save = async (kind: string, key: string, value: unknown): Promise<void> => {
    await fs.mkdir(path.join(root, kind), { recursive: true })
    await writeJsonAtomic(file(kind, key), value)
  }
  return {
    namespace: root,
    getWorkflow: (id) => read<AcademicWorkflow>('workflows', id),
    saveWorkflow: (run) => save('workflows', run.id, run),
    getReceipt: (key) => read<AcademicOperationReceipt>('receipts', key),
    saveReceipt: (key, receipt) => save('receipts', key, receipt)
  }
}

export interface AcademicWorkflowDependencies {
  store: AcademicStateStore
  /** MUST bind ChatSession.executeApprovedTool; never bind raw AgentTool.execute. */
  executeApproved: (name: string, args: Record<string, unknown>, signal?: AbortSignal, context?: AcademicExecutionContext) => Promise<ToolResult>
  allowedTools: ReadonlySet<string>
  /** Validate the registered tool schema before persisting a plan; only refFrom's ref is deferred. */
  validateStep?: (tool: string, args: Record<string, unknown>, deferredRef: boolean) => void
}
export interface AcademicWorkflowPlan {
  requestKey: string
  title: string
  steps: { id: string; tool: string; args: Record<string, unknown>; refFrom?: string }[]
}

export async function createAcademicWorkflow(plan: AcademicWorkflowPlan, deps: Pick<AcademicWorkflowDependencies, 'store' | 'allowedTools' | 'validateStep'>, context?: AcademicExecutionContext): Promise<AcademicWorkflow> {
  if (!plan.requestKey?.trim() || !plan.title?.trim() || !plan.steps.length || plan.steps.length > 50) throw new Error('工作流需要幂等键、标题和 1～50 个步骤')
  const spec = snapshot(plan)
  const executionContext = academicExecutionContext(context)
  const id = `academic-${keyName(spec.requestKey).slice(0, 32)}`
  const seen = new Set<string>()
  for (const step of spec.steps) {
    if (!step.id || seen.has(step.id) || !deps.allowedTools.has(step.tool) || step.tool.startsWith('academic_workflow_')) throw new Error('工作流步骤 ID 重复或工具不在允许列表')
    if (step.refFrom && !seen.has(step.refFrom)) throw new Error('refFrom 必须引用前面的步骤')
    if (!step.args || typeof step.args !== 'object' || Array.isArray(step.args)) throw new Error(`工作流步骤 ${step.id} 的 args 必须是对象`)
    const args = snapshot(step.args)
    if (!(ACADEMIC_READONLY_TOOL_NAMES as readonly string[]).includes(step.tool)) args.requestKey ??= `${id}:${step.id}`
    deps.validateStep?.(step.tool, args, !!step.refFrom)
    seen.add(step.id)
  }
  const fingerprint = academicFingerprint(spec)
  return serialize(`${deps.store.namespace}:workflow:${id}`, async () => {
    const existing = await deps.store.getWorkflow(id)
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error('幂等键已用于不同工作流')
      return snapshot(existing)
    }
    const run: AcademicWorkflow = { id, revision: 1, requestKey: spec.requestKey, fingerprint, title: spec.title, status: 'paused',
      steps: spec.steps.map(({ id, tool, args, refFrom }) => ({ id, tool, args, ...(refFrom ? { refFrom } : {}), status: 'pending' })), refs: [], updatedAt: Date.now(),
      ...(executionContext ? { executionContext } : {}) }
    await deps.store.saveWorkflow(run)
    return snapshot(run)
  })
}

function committedRefs(result: ToolResult): AcademicRef[] {
  const refs = result.structuredContent?.refs
  if (result.isError || !Array.isArray(refs)) return []
  return refs.filter((ref): ref is AcademicRef => ref && typeof ref.id === 'string' &&
    ['paper', 'doc', 'snippet', 'glossary', 'book', 'artifact'].includes(ref.type) &&
    (typeof ref.rev === 'string' || typeof ref.rev === 'number'))
}

/** Sequential checkpointed runner. An interrupted in-flight call is NEVER silently replayed. */
export async function runAcademicWorkflow(input: {
  id: string
  revision: number
  signal?: AbortSignal
  maxSteps?: number
  /** Actual resume call, supplied by the host rather than the persisted plan. */
  executionContext?: AcademicExecutionContext
}, deps: AcademicWorkflowDependencies): Promise<AcademicWorkflow> {
  const executionContext = academicExecutionContext(input.executionContext)
  return serialize(`${deps.store.namespace}:workflow:${input.id}`, async () => {
    const stored = await deps.store.getWorkflow(input.id)
    if (!stored) throw new Error('工作流不存在')
    if (stored.revision !== input.revision) throw new Error('REV_CONFLICT：工作流修订已变化')
    const run = snapshot(stored)
    if (run.status === 'done') return run
    const checkpoint = async (): Promise<void> => {
      run.revision += 1
      run.updatedAt = Date.now()
      await deps.store.saveWorkflow(run)
    }
    if (run.steps.some((step) => step.status === 'running')) {
      run.status = 'paused'
      run.error = '存在中断的执行步骤，提交状态不确定；需人工核对产物与幂等凭据，不自动重放'
      await checkpoint()
      return run
    }
    if (run.steps.some((step) => step.status === 'failed')) return run
    run.status = 'running'
    if (!run.executionContext && executionContext) run.executionContext = snapshot(executionContext)
    delete run.error
    await checkpoint()
    let executed = 0
    for (const step of run.steps) {
      if (step.status === 'done') continue
      if (input.signal?.aborted || executed >= (input.maxSteps ?? 50)) {
        run.status = input.signal?.aborted ? 'cancelled' : 'paused'
        await checkpoint()
        return run
      }
      if (!deps.allowedTools.has(step.tool) || step.tool.startsWith('academic_workflow_')) {
        step.status = 'failed'; step.error = '恢复步骤的工具不在当前允许列表'; run.status = 'failed'; run.error = step.error
        await checkpoint(); return run
      }
      const args = snapshot(step.args)
      // A stable operation key survives retries and factory/process recreation.
      if (!(ACADEMIC_READONLY_TOOL_NAMES as readonly string[]).includes(step.tool)) args.requestKey ??= `${run.id}:${step.id}`
      if (step.refFrom) {
        const source = run.steps.find((entry) => entry.id === step.refFrom)
        const refs = source?.result ? committedRefs(source.result) : []
        if (refs.length !== 1) {
          step.status = 'failed'; step.error = '前置步骤没有唯一的已提交引用'; run.status = 'failed'; run.error = step.error
          await checkpoint(); return run
        }
        args.ref = snapshot(refs[0])
      }
      // The child identity is derived from this workflow step and the actual resume call.
      // A stored creation context must never stand in for a new/missing caller's ownership.
      const { toolCallId: parentToolCallId, parentToolCallId: _ancestor, ...ownership } = executionContext ?? {}
      const childContext: AcademicExecutionContext = {
        ...ownership,
        toolCallId: `academic:${parentToolCallId ? `${encodeURIComponent(parentToolCallId)}:` : ''}${run.id}:${encodeURIComponent(step.id)}`,
        ...(parentToolCallId ? { parentToolCallId } : {})
      }
      step.status = 'running'
      step.executionContext = snapshot(childContext)
      await checkpoint()
      try {
        const result = await deps.executeApproved(step.tool, snapshot(args), input.signal, snapshot(childContext))
        step.result = snapshot(result)
        if (result.isError) throw new Error(result.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n') || '步骤失败')
        step.status = 'done'
        for (const ref of committedRefs(result)) {
          run.refs = run.refs.filter((current) => current.type !== ref.type || current.id !== ref.id)
          run.refs.push(snapshot(ref))
        }
      } catch (error) {
        step.status = 'failed'
        step.error = error instanceof Error ? error.message : String(error)
        run.error = step.error
        run.status = input.signal?.aborted ? 'cancelled' : 'failed'
        await checkpoint()
        return run
      }
      executed += 1
      // A commit completed even if cancellation arrived during its atomic write: retain its receipt/ref,
      // but never label the whole workflow done after the caller cancelled.
      run.status = input.signal?.aborted ? 'cancelled' : run.steps.every((entry) => entry.status === 'done') ? 'done' : 'running'
      await checkpoint()
      if (run.status === 'cancelled' || run.status === 'done') return run
    }
    return run
  })
}
