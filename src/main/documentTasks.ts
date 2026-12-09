import { createHash, randomUUID } from 'node:crypto'
import { serialize } from './atomic.ts'
import { splitSegments } from '../shared/segments.ts'
import {
  beginRunStep,
  createTaskRun,
  endRunStep,
  transitionTaskRun,
  type DocumentTaskOutput,
  type RunDocumentRef,
  type RunEvent,
  type TaskRun,
  type TaskStatus
} from '../shared/taskRun.ts'
import type { TaskRunStore } from './taskStore.ts'

type TerminalStatus = Extract<TaskStatus, 'done' | 'failed' | 'cancelled'>
type TaskStore = Pick<TaskRunStore, 'save' | 'appendEvent' | 'get' | 'list'>

export interface DocumentTaskOutcome {
  status: 'done' | 'failed'
  detail?: string
}

export interface DocumentTaskExecution<T> {
  taskRunId: string
  status: TerminalStatus
  result?: T
  error?: string
}

export function documentTextHash(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

export function paperTaskOutput(sectionId: string, content: string): DocumentTaskOutput {
  return { type: 'paper', sectionId, contentHash: documentTextHash(content) }
}

export function translationTaskOutput(
  source: string,
  translations: string[],
  indexes: number[]
): DocumentTaskOutput {
  const sourceSegments = splitSegments(source)
  // 必须为本次全部输出保留一一对应的有效段槽；静默丢弃错误映射会让部分保存冒充完整产物。
  if (!indexes.length || indexes.length !== translations.length || new Set(indexes).size !== indexes.length ||
    Array.from(indexes).some((index) => !Number.isInteger(index) || index < 0 || index >= sourceSegments.length) ||
    Array.from(translations).some((translation) => typeof translation !== 'string' || !translation.trim())) {
    throw new Error('译文段落与原文索引不完整或不匹配')
  }
  return {
    type: 'doc',
    sourceHash: documentTextHash(sourceSegments.join('\n')),
    segments: indexes.map((index, resultIndex) => ({
      index,
      sourceHash: documentTextHash(sourceSegments[index]),
      translationHash: documentTextHash(translations[resultIndex])
    }))
  }
}

function documentMatchesTaskOutput(output: DocumentTaskOutput, doc: unknown): boolean {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false
  const record = doc as Record<string, unknown>
  if (output.type === 'paper') {
    if (!Array.isArray(record.sections)) return false
    const section = record.sections.find((entry) => entry && typeof entry === 'object' && (entry as Record<string, unknown>).id === output.sectionId) as Record<string, unknown> | undefined
    return typeof section?.content === 'string' && documentTextHash(section.content) === output.contentHash
  }
  if (typeof record.text !== 'string' || !Array.isArray(record.out)) return false
  const sourceSegments = splitSegments(record.text)
  const out = record.out
  return output.segments.length > 0 && documentTextHash(sourceSegments.join('\n')) === output.sourceHash && output.segments.every(({ index, sourceHash, translationHash }) =>
    typeof sourceSegments[index] === 'string' && documentTextHash(sourceSegments[index]) === sourceHash &&
    typeof out[index] === 'string' && documentTextHash(out[index] as string) === translationHash)
}

/** 仅在目标文稿实际保存且内容仍与本次生成一致时，提升为可打开的产物。 */
export async function confirmDocumentTaskSaved(input: {
  taskRunId: string
  store: TaskStore
  notify: (run: TaskRun) => void
  readDocument: (type: 'paper' | 'doc', id: string) => Promise<unknown>
}): Promise<boolean> {
  return serialize(`document-task-confirm:${input.taskRunId}`, async () => {
    const run = await input.store.get(input.taskRunId)
    if (!run || run.status !== 'done' || !run.documentJob?.output) return false
    if (run.documentJob.saved) return true
    const output = run.documentJob.output
    const target = run.documentRefs?.find((ref) => ref.type === output.type && ref.role === 'target')
    if (!target) return false
    const doc = await input.readDocument(target.type, target.id)
    if (!doc || typeof doc !== 'object' || (doc as { id?: unknown }).id !== target.id || !documentMatchesTaskOutput(output, doc)) return false
    const rev = Number((doc as { rev?: unknown }).rev) || 0
    const updated: TaskRun = {
      ...run,
      updatedAt: Date.now(),
      documentRefs: [...(run.documentRefs ?? []).filter((ref) => !(ref.type === target.type && ref.id === target.id)),
        { type: target.type, id: target.id, role: 'artifact' }],
      documentJob: { ...run.documentJob, saved: { rev, at: Date.now() } }
    }
    const event: RunEvent = {
      id: `${updated.id}_${updated.eventCount + 1}`,
      runId: updated.id,
      seq: updated.eventCount + 1,
      at: updated.updatedAt,
      type: 'note',
      data: { note: '生成内容已保存到关联文稿，可从任务直接打开。' }
    }
    updated.eventCount = event.seq
    await input.store.save(updated)
    await input.store.appendEvent(event)
    input.notify(updated)
    return true
  })
}

/** 文稿每次真实落盘后核对所有精确目标的完成任务，不依赖界面声明关联。 */
export async function confirmDocumentTasksForSaved(input: {
  type: 'paper' | 'doc'
  id: string
  document: unknown
  store: TaskStore
  notify: (run: TaskRun) => void
}): Promise<number> {
  const runs = await input.store.list()
  let confirmed = 0
  for (const run of runs) {
    if (run.status !== 'done' || run.documentJob?.saved || run.documentJob?.output?.type !== input.type) continue
    if (!run.documentRefs?.some((ref) => ref.type === input.type && ref.id === input.id && ref.role === 'target')) continue
    const saved = await confirmDocumentTaskSaved({
      taskRunId: run.id,
      store: input.store,
      notify: input.notify,
      readDocument: async (type, id) => type === input.type && id === input.id ? input.document : null
    })
    if (saved) confirmed += 1
  }
  return confirmed
}

/**
 * 为论文/翻译 Job 创建并结算持久 TaskRun。Store、通知、Job 注册及模型执行均由调用方注入，
 * 使同一真实执行包装可以在临时目录中集成测试，而不触及应用数据或模型。
 */
export async function runDocumentTask<T>(input: {
  kind: 'paper' | 'translate'
  jobId: string
  sectionId?: string
  target?: RunDocumentRef
  title: string
  prompt: string
  store: TaskStore
  notify: (run: TaskRun) => void
  registerJob?: (jobId: string, signal?: AbortSignal) => (() => void) | void
  signal?: AbortSignal
  work: (taskRunId: string) => Promise<T>
  finalize?: (execution: DocumentTaskExecution<T>) => Promise<{ savedRev?: number } | void>
  evidence?: () => { usage: TaskRun['usage']; details: Record<string, unknown> } | undefined
  evaluate?: (result: T) => DocumentTaskOutcome
  output?: (result: T) => DocumentTaskOutput | undefined
}): Promise<DocumentTaskExecution<T>> {
  const runId = `doc_${randomUUID()}`
  let run: TaskRun | undefined
  let stepId: string | undefined
  let unregister: (() => void) | void = undefined
  let result: T | undefined
  let error: string | undefined
  let detail: string | undefined
  let status: TerminalStatus = 'failed'
  const sessionId = ''
  const now = (): number => Date.now()

  const commit = async (
    current: TaskRun,
    type: RunEvent['type'],
    data?: Record<string, unknown>,
    eventStepId?: string
  ): Promise<void> => {
    const at = now()
    const seq = current.eventCount + 1
    const event: RunEvent = {
      id: `${current.id}_${seq}`,
      runId: current.id,
      seq,
      at,
      type,
      ...(eventStepId ? { stepId: eventStepId } : {}),
      ...(data ? { data } : {})
    }
    current.eventCount = seq
    current.updatedAt = at
    await input.store.save(current)
    await input.store.appendEvent(event)
    input.notify(current)
  }

  try {
    const created = createTaskRun({
      id: runId,
      sessionId,
      title: input.title,
      prompt: input.prompt,
      documentRefs: input.target ? [{ ...input.target, role: 'target' }] : []
    })
    run = {
      ...transitionTaskRun(created, 'running'),
      sessionId,
      documentJob: {
        kind: input.kind,
        jobId: input.jobId,
        ...(input.sectionId ? { sectionId: input.sectionId } : {})
      }
    }
    unregister = input.registerJob?.(input.jobId, input.signal)
    await commit(run, 'created', { kind: input.kind })
    const started = beginRunStep(run, {
      title: input.title,
      tool: 'document_job'
    })
    run = started.run
    stepId = started.step.id
    await commit(run, 'step_start', { jobId: input.jobId, tool: 'document_job' }, stepId)

    input.signal?.throwIfAborted()
    result = await input.work(runId)
    const evaluated = input.evaluate?.(result) ?? { status: 'done' as const }
    detail = evaluated.detail
    if (input.signal?.aborted) {
      const reason = String(input.signal.reason ?? '')
      status = reason === 'timeout' ? 'failed' : 'cancelled'
      if (status === 'cancelled') error = '任务已取消'
      else error = evaluated.status === 'failed' ? evaluated.detail : '任务超时'
    } else {
      status = evaluated.status
      if (status === 'failed') error = evaluated.detail || '生成未完整完成'
      else if (status === 'done' && result !== undefined && input.output) {
        try {
          const output = input.output(result)
          if (output) run!.documentJob = { ...run!.documentJob!, output }
        } catch { /* 产物凭据无法生成时保留任务和目标关联，不推断成功产物。 */ }
      }
    }
  } catch (cause) {
    const reason = String(input.signal?.reason ?? '')
    status = input.signal?.aborted && reason !== 'timeout' ? 'cancelled' : 'failed'
    error = cause instanceof Error ? cause.message : String(cause)
    if (status === 'cancelled' && !error) error = '任务已取消'
  } finally {
    try {
      const saved = await input.finalize?.({ taskRunId: runId, status, result, error })
      if (input.signal?.aborted) {
        status = input.signal.reason === 'timeout' ? 'failed' : 'cancelled'
        error ??= status === 'cancelled' ? '任务已取消' : '任务超时'
      }
      if (run && status === 'done' && saved?.savedRev !== undefined) {
        run.documentJob = { ...run.documentJob!, saved: { rev: saved.savedRev, at: now() } }
        run.documentRefs = (run.documentRefs ?? []).map((ref) => ({ ...ref, role: 'artifact' }))
        detail = '生成内容已保存到关联文稿。'
      }
    } catch (cause) {
      status = input.signal?.aborted && input.signal.reason !== 'timeout' ? 'cancelled' : 'failed'
      error = cause instanceof Error ? cause.message : String(cause)
    }
    try {
      const evidence = input.evidence?.()
      if (run && evidence) {
        run.usage = evidence.usage
        await commit(run, 'note', { note: '后台文稿请求归属与预算结算', ...evidence.details })
      }
      if (run && stepId) {
        const step = run.steps.find((item) => item.id === stepId)
        if (step?.status === 'running') {
          const stepStatus = status === 'done' ? 'done' : status === 'cancelled' ? 'skipped' : 'failed'
          run = endRunStep(run, stepId, stepStatus, {
            detail: status === 'done'
              ? detail ?? '生成完成，完整结果已返回；待保存至原文稿。'
              : error ?? (status === 'cancelled' ? '任务已取消' : '生成失败')
          })
          await commit(run, 'step_end', { status: stepStatus, tool: step.tool, isError: stepStatus === 'failed', durationMs: run.steps.find((item) => item.id === stepId)?.durationMs }, stepId)
        }
      }
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause)
      status = 'failed'
    }
    try {
      if (run && run.status === 'running') {
        run = transitionTaskRun(run, status, status === 'failed' ? { error } : undefined)
        await commit(run, 'status', { from: 'running', to: status, ...(error ? { error } : {}) })
      }
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause)
      status = 'failed'
    }
    try {
      if (run && (run.status === 'done' || run.status === 'failed' || run.status === 'cancelled')) {
        await commit(run, 'note', {
          note: run.status === 'done'
            ? run.documentJob?.saved ? '生成内容已保存到关联文稿，可从任务直接打开。' : '生成已完成；目标文稿只有在对应内容实际保存后才会标记为产物。'
            : '本任务未自动保存或写入原文稿。'
        })
      }
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause)
      status = 'failed'
    } finally {
      try { unregister?.() } catch { /* 清理失败不覆盖任务结算结果 */ }
    }
  }

  return {
    taskRunId: runId,
    status,
    ...(result !== undefined ? { result } : {}),
    ...(error ? { error } : {})
  }
}

/** 共享判定器：不能把未生成的段落伪装为完整译文。 */
export function translationOutcome(output: string[], expected: number): DocumentTaskOutcome {
  const produced = output.slice(0, expected).filter((text) => typeof text === 'string' && text.trim()).length
  if (output.length !== expected || produced !== expected) {
    return {
      status: 'failed',
      detail: `部分译文失败：${expected - produced}/${expected} 段为空或缺失；仍需保存至原文稿。`
    }
  }
  return { status: 'done', detail: '完整译文已生成并返回；仍需保存至原文稿。' }
}

export function paperOutcome(result: { ok?: boolean; text?: string; error?: string }): DocumentTaskOutcome {
  if (result.ok && result.text?.trim()) return { status: 'done', detail: '论文内容已生成并返回；仍需保存至原文稿。' }
  return { status: 'failed', detail: result.error || '论文内容未完整生成；未保存至原文稿。' }
}
