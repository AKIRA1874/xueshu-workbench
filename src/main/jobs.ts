/**
 * 统一任务表：对话、翻译、论文写作都往这里登记。
 *
 * 目的只有一个——用户在任何一个页面都能看到「现在有几件事在跑」，
 * 并且能就地停掉，而不用先切到那个页面去找停止按钮。
 */

export type JobKind = 'chat' | 'translate' | 'paper'

export interface JobInfo {
  id: string
  kind: JobKind
  title: string
  /** 任务归属，用于点击跳转 */
  sessionId?: string
  docId?: string
  paperId?: string
  sectionId?: string
  startedAt: number
  detail?: string
}

interface JobEntry extends JobInfo {
  abort?: (why?: string) => void
}

const jobs = new Map<string, JobEntry>()
let listener: ((list: JobInfo[]) => void) | null = null
let emitTimer: ReturnType<typeof setTimeout> | null = null

function snapshot(): JobInfo[] {
  return [...jobs.values()]
    .map(({ abort: _abort, ...rest }) => rest)
    .sort((a, b) => a.startedAt - b.startedAt)
}

function emit(): void {
  if (!listener) return
  if (emitTimer) return
  emitTimer = setTimeout(() => {
    emitTimer = null
    listener?.(snapshot())
  }, 120)
}

export function onJobsChange(fn: ((list: JobInfo[]) => void) | null): void {
  listener = fn
}

export function jobStart(
  info: Omit<JobInfo, 'startedAt'> & { startedAt?: number },
  abort?: (why?: string) => void
): () => void {
  const entry: JobEntry = { ...info, startedAt: info.startedAt ?? Date.now(), abort }
  jobs.set(info.id, entry)
  emit()
  // 迟到的清理只能删除自己登记的实例，不能删掉相同 ID 的替换 Job。
  return () => {
    if (jobs.get(info.id) === entry) {
      jobs.delete(info.id)
      emit()
    }
  }
}

export function jobUpdate(id: string, patch: Partial<Pick<JobInfo, 'title' | 'detail'>>): void {
  const hit = jobs.get(id)
  if (!hit) return
  Object.assign(hit, patch)
  emit()
}

export function jobEnd(id: string): void {
  if (jobs.delete(id)) emit()
}

export function listJobs(): JobInfo[] {
  return snapshot()
}

export function abortJob(id: string): boolean {
  const hit = jobs.get(id)
  if (!hit) return false
  hit.abort?.('user')
  // 中止是异步收敛的，这里不立刻删；由真正的执行方 jobEnd
  return true
}

export function jobCount(): number {
  return jobs.size
}
