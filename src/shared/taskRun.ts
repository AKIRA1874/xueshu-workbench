/**
 * TaskRun：一次用户任务的状态、步骤与事件。
 *
 * 对话、论文、翻译最后都要落到同一张任务账上：谁发起、现在在哪一步、
 * 暂停后能不能接着跑、失败停在哪。这里只放纯状态机，不碰磁盘。
 */
export type TaskStatus = 'plan' | 'running' | 'paused' | 'done' | 'failed' | 'cancelled'
export type StepStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped'

export interface RunStep {
  id: string
  index: number
  title: string
  status: StepStatus
  tool?: string
  toolCallId?: string
  startedAt?: number
  endedAt?: number
  durationMs?: number
  detail?: string
  changeIds?: string[]
}

export interface RunEvent {
  id: string
  runId: string
  seq: number
  at: number
  type:
    | 'created'
    | 'status'
    | 'step_start'
    | 'step_end'
    | 'tool_end'
    | 'change'
    | 'checkpoint'
    | 'approval'
    | 'note'
    | 'pause'
    | 'resume'
    | 'error'
  stepId?: string
  data?: Record<string, unknown>
}

export interface RunDocumentRef {
  type: 'paper' | 'doc'
  id: string
  /** 领域工具返回的实际修订；旧工具没有该字段。 */
  rev?: number | string
  /** target 只证明关联；artifact 还证明成功写入了文稿。 */
  role: 'target' | 'artifact'
}

export interface RunArtifactRef {
  type: 'artifact'
  /** 领域工具确认的文件路径与内容 SHA-256，不从路径预览猜测。 */
  id: string
  rev: string
}

export type DocumentTaskOutput =
  | { type: 'paper'; sectionId: string; contentHash: string }
  | { type: 'doc'; sourceHash: string; segments: { index: number; sourceHash: string; translationHash: string }[] }

export interface TaskRun {
  id: string
  sessionId: string
  title: string
  prompt: string
  status: TaskStatus
  createdAt: number
  updatedAt: number
  startedAt?: number
  endedAt?: number
  steps: RunStep[]
  stepSeq: number
  eventCount: number
  error?: string
  /** 新任务持久化明确文稿引用；缺省时仅为旧任务解析成功步骤。 */
  documentRefs?: RunDocumentRef[]
  /** 已提交/核验的文件产物；与文稿分开，避免路径进入文稿导航。 */
  artifactRefs?: RunArtifactRef[]
  /** 直接执行 Job 的来源、生成内容凭据及实际保存版本；生成成功不代表保存成功。 */
  documentJob?: {
    kind: 'paper' | 'translate'
    jobId: string
    sectionId?: string
    output?: DocumentTaskOutput
    saved?: { rev: number; at: number }
  }
  /** 本轮 token 账：trace 与控制台都读这一份 */
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: number }
}

const objectOf = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const nonempty = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim())
const revision = (value: unknown): value is number | string =>
  typeof value === 'number' ? Number.isSafeInteger(value) && value > 0 : nonempty(value)
const contentHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f\d]{64}$/i.test(value)
const unsuccessful = (result: Record<string, unknown>): boolean =>
  result.ok === false || result.success === false || result.isError === true || Boolean(result.error) ||
  result.committed === false || ['failed', 'error', 'cancelled', 'aborted', 'denied', 'rejected', 'pending'].includes(String(result.status))

function mergeDocumentRefs(...lists: RunDocumentRef[][]): RunDocumentRef[] {
  const refs = new Map<string, RunDocumentRef>()
  for (const ref of lists.flat()) {
    if (!ref || (ref.type !== 'paper' && ref.type !== 'doc') || !nonempty(ref.id) ||
      (ref.role !== 'target' && ref.role !== 'artifact') || (ref.rev !== undefined && !revision(ref.rev))) continue
    const key = `${ref.type}:${ref.id}`
    const previous = refs.get(key)
    // 读取的新修订不能替换已提交凭据；新一次实际提交则应更新它。
    if (previous?.role === 'artifact' && ref.role !== 'artifact') continue
    const rev = ref.rev
    refs.set(key, { type: ref.type, id: ref.id, ...(rev !== undefined ? { rev } : {}), role: ref.role })
  }
  return [...refs.values()]
}

function mergeArtifactRefs(...lists: RunArtifactRef[][]): RunArtifactRef[] {
  const refs = new Map<string, RunArtifactRef>()
  for (const ref of lists.flat()) {
    if (ref?.type === 'artifact' && nonempty(ref.id) && contentHash(ref.rev)) refs.set(ref.id, { type: 'artifact', id: ref.id, rev: ref.rev })
  }
  return [...refs.values()]
}

/** 仅用于成功结算的完整结果；refs 是领域工具的提交凭据，普通路径不是。 */
export function toolResultRefs(tool: string | undefined, text: string, structuredContent?: unknown): { documentRefs: RunDocumentRef[]; artifactRefs: RunArtifactRef[] } {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { /* 文本不是 JSON 时仍可使用结构化结果。 */ }
  // 旧 JSON 正文兼容优先处理；同一对象有明确结构化凭据时，以它的修订为准。
  const results = [objectOf(parsed), objectOf(structuredContent)].filter((r) => r !== undefined)
  const documentRefs: RunDocumentRef[] = []
  const artifactRefs: RunArtifactRef[] = []
  if (results.some(unsuccessful)) return { documentRefs, artifactRefs }
  const legacyWrite = /^(paper|doc)_(create|write|save|update|edit|translate|generate|import)$/.test(tool ?? '')
  const writesDocument = legacyWrite || ['academic_save_document', 'academic_write_section', 'academic_translate'].includes(tool ?? '')
  const role = writesDocument ? 'artifact' : 'target'
  for (const result of results) {
    // 保留旧 paperId/docId、顶层 type/id 和原生旧写工具 id 的语义。
    for (const [type, id] of [['paper', result.paperId], ['doc', result.docId]] as const) {
      if (nonempty(id)) documentRefs.push({ type, id, role })
    }
    if ((result.type === 'paper' || result.type === 'doc') && nonempty(result.id)) {
      documentRefs.push({ type: result.type, id: result.id, role })
    } else if (legacyWrite && nonempty(result.id)) {
      documentRefs.push({ type: tool!.startsWith('paper_') ? 'paper' : 'doc', id: result.id, role })
    }
    for (const raw of Array.isArray(result.refs) ? result.refs : []) {
      const ref = objectOf(raw)
      if (!ref || !nonempty(ref.id) || !revision(ref.rev)) continue
      if (ref.type === 'paper' || ref.type === 'doc') {
        documentRefs.push({ type: ref.type, id: ref.id, rev: ref.rev, role })
      } else if (ref.type === 'artifact' && contentHash(ref.rev) && ['academic_export', 'academic_verify_artifact'].includes(tool ?? '')) {
        const verification = objectOf(result.verification)
        if (verification && (verification.ok !== true || verification.path !== ref.id || verification.sha256 !== ref.rev)) continue
        artifactRefs.push({ type: 'artifact', id: ref.id, rev: ref.rev })
      }
    }
    // 流程汇总本身不证明写入：只取已完成子步骤实际返回的提交结果。
    const workflow = objectOf(result.workflow)
    if (tool === 'academic_workflow_resume' && workflow && !unsuccessful(workflow) &&
      (workflow.status === 'done' || workflow.status === 'paused') && Array.isArray(workflow.steps)) {
      for (const raw of workflow.steps) {
        const step = objectOf(raw)
        const child = objectOf(step?.result)
        if (step?.status !== 'done' || !child || unsuccessful(child) || typeof step.tool !== 'string' || step.tool.startsWith('academic_workflow_')) continue
        const text = (Array.isArray(child.content) ? child.content : []).map(objectOf)
          .filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block!.text).join('\n')
        const refs = toolResultRefs(step.tool, text, child.structuredContent)
        documentRefs.push(...refs.documentRefs)
        artifactRefs.push(...refs.artifactRefs)
      }
    }
  }
  return { documentRefs: mergeDocumentRefs(documentRefs), artifactRefs: mergeArtifactRefs(artifactRefs) }
}

/** 兼容旧调用方；文稿与文件引用共用同一解析和失败判断。 */
export function toolResultDocumentRefs(tool: string | undefined, text: string, structuredContent?: unknown): RunDocumentRef[] {
  return toolResultRefs(tool, text, structuredContent).documentRefs
}

/** 持久化引用优先；旧快照只接受已完成步骤中的明确文稿语义。 */
export function taskRunDocumentRefs(run: TaskRun): RunDocumentRef[] {
  if (run.documentRefs !== undefined) return mergeDocumentRefs(run.documentRefs)
  return mergeDocumentRefs(...run.steps.filter((s) => s.status === 'done' && s.detail)
    .map((s) => toolResultDocumentRefs(s.tool, s.detail!)))
}

export function taskRunArtifactRefs(run: TaskRun): RunArtifactRef[] {
  if (run.artifactRefs !== undefined) return mergeArtifactRefs(run.artifactRefs)
  return mergeArtifactRefs(...run.steps.filter((s) => s.status === 'done' && s.detail)
    .map((s) => toolResultRefs(s.tool, s.detail!).artifactRefs))
}

const ALLOWED: Record<TaskStatus, readonly TaskStatus[]> = {
  plan: ['running', 'cancelled'],
  running: ['paused', 'done', 'failed', 'cancelled'],
  paused: ['running', 'cancelled'],
  failed: ['running', 'cancelled'],
  done: [],
  cancelled: []
}

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return ALLOWED[from]?.includes(to) ?? false
}

export function createTaskRun(input: {
  sessionId: string
  title: string
  prompt: string
  id?: string
  now?: number
  status?: TaskStatus
  documentRefs?: RunDocumentRef[]
  artifactRefs?: RunArtifactRef[]
}): TaskRun {
  const now = input.now ?? Date.now()
  return {
    id: input.id ?? `run_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    sessionId: input.sessionId || 'ephemeral',
    title: String(input.title || input.prompt || '未命名任务').slice(0, 120),
    prompt: String(input.prompt ?? ''),
    status: input.status ?? 'plan',
    createdAt: now,
    updatedAt: now,
    steps: [],
    stepSeq: 0,
    eventCount: 0,
    documentRefs: mergeDocumentRefs(input.documentRefs ?? []),
    artifactRefs: mergeArtifactRefs(input.artifactRefs ?? [])
  }
}

/** 非法状态转换直接抛错，调用方必须显式处理；终态不可复活。 */
export function transitionTaskRun(
  run: TaskRun,
  next: TaskStatus,
  opts?: { now?: number; error?: string }
): TaskRun {
  if (!canTransition(run.status, next)) {
    throw new Error(`非法任务状态转换：${run.status} → ${next}`)
  }
  const now = opts?.now ?? Date.now()
  const ended = next === 'done' || next === 'failed' || next === 'cancelled'
  return {
    ...run,
    status: next,
    updatedAt: now,
    ...(next === 'running' && !run.startedAt ? { startedAt: now } : {}),
    ...(ended ? { endedAt: now } : {}),
    ...(next === 'failed' && opts?.error ? { error: opts.error } : {})
  }
}

/** 开始一步：同一时刻只允许一个 running 步骤，避免任务账上出现两条并行主线。 */
export function beginRunStep(
  run: TaskRun,
  input: { title: string; tool?: string; toolCallId?: string; now?: number; id?: string }
): { run: TaskRun; step: RunStep } {
  const now = input.now ?? Date.now()
  const index = run.stepSeq + 1
  const step: RunStep = {
    id: input.id ?? `step_${index}_${Math.random().toString(36).slice(2, 6)}`,
    index,
    title: String(input.title || input.tool || `步骤 ${index}`).slice(0, 120),
    status: 'running',
    ...(input.tool ? { tool: input.tool } : {}),
    ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
    startedAt: now
  }
  return {
    run: { ...run, steps: [...run.steps, step], stepSeq: index, updatedAt: now },
    step
  }
}

/** 结束一步；只允许 running 步骤被结算，重复结算会被拒绝。 */
export function endRunStep(
  run: TaskRun,
  stepId: string,
  status: Exclude<StepStatus, 'pending' | 'running'>,
  opts?: { now?: number; detail?: string; changeId?: string; result?: { text: string; structuredContent?: unknown } }
): TaskRun {
  const now = opts?.now ?? Date.now()
  const index = run.steps.findIndex((s) => s.id === stepId)
  if (index < 0) throw new Error(`步骤不存在：${stepId}`)
  const step = run.steps[index]
  if (step.status !== 'running') throw new Error(`步骤已结算，不能重复结束：${step.title}`)
  const next: RunStep = {
    ...step,
    status,
    endedAt: now,
    durationMs: step.startedAt ? Math.max(0, now - step.startedAt) : 0,
    ...(opts?.detail ? { detail: opts.detail.slice(0, 500) } : {}),
    ...(opts?.changeId ? { changeIds: [...(step.changeIds ?? []), opts.changeId] } : {})
  }
  const refs = status === 'done'
    ? toolResultRefs(step.tool, opts?.result?.text ?? opts?.detail ?? '', opts?.result?.structuredContent)
    : { documentRefs: [], artifactRefs: [] }
  return {
    ...run,
    steps: run.steps.map((s) => (s.id === stepId ? next : s)),
    documentRefs: mergeDocumentRefs(taskRunDocumentRefs(run), refs.documentRefs),
    artifactRefs: mergeArtifactRefs(taskRunArtifactRefs(run), refs.artifactRefs),
    updatedAt: now
  }
}

/** 暂停时把仍在跑的步骤标成 paused 不可表达，这里保留 running；恢复后仍按原步骤续。 */
export function runProgress(run: TaskRun): { done: number; total: number; failed: number } {
  return {
    done: run.steps.filter((s) => s.status === 'done').length,
    failed: run.steps.filter((s) => s.status === 'failed').length,
    total: run.steps.length
  }
}
