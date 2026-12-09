import path from 'path'
import { dataDir } from './config.ts'
import { TaskRunStore, recoverInterruptedTaskRuns as recoverStoreInterruptedTaskRuns } from './taskStore.ts'
import { createTaskRun, transitionTaskRun, type RunEvent, type TaskRun } from '../shared/taskRun.ts'

export function taskStore(): TaskRunStore {
  return new TaskRunStore(path.join(dataDir(), 'tasks'))
}

export async function startTask(input: {
  sessionId: string
  title: string
  prompt: string
  now?: number
}): Promise<{ run: TaskRun; store: TaskRunStore }> {
  const run = createTaskRun(input)
  const store = taskStore()
  await store.save(run)
  await store.appendEvent(eventOf(run, 'created', { prompt: run.prompt }))
  return { run, store }
}

export function eventOf(
  run: TaskRun,
  type: RunEvent['type'],
  data?: Record<string, unknown>,
  stepId?: string,
  now = Date.now()
): RunEvent {
  const seq = run.eventCount + 1
  return {
    id: `${run.id}_${seq}`,
    runId: run.id,
    seq,
    at: now,
    type,
    ...(stepId ? { stepId } : {}),
    ...(data ? { data } : {})
  }
}

export async function listTasks(sessionId?: string): Promise<TaskRun[]> {
  return taskStore().list(sessionId)
}

export async function getTask(id: string): Promise<TaskRun | null> {
  return taskStore().get(id)
}

export async function listTaskEvents(id: string, limit?: number): Promise<RunEvent[]> {
  return taskStore().listEvents(id, limit)
}

export async function recordRunEvent(run: TaskRun, event: RunEvent): Promise<void> {
  await taskStore().appendEvent(event)
  await taskStore().save(run)
}

/**
 * 启动恢复：上次进程被关掉时还在 running 的任务一律落成 paused，
 * 并补一条 pause 事件。下一步可以继续，但已完成步骤不会重跑。
 */
export async function recoverInterruptedRuns(): Promise<number> {
  return recoverStoreInterruptedTaskRuns(taskStore())
}

export { recoverInterruptedTaskRuns } from './taskStore.ts'

/** 打开会话时把最后一条未完成任务接回内存，避免 continue 时新建一条账。 */
export async function latestOpenTask(sessionId: string): Promise<TaskRun | null> {
  const runs = await taskStore().list(sessionId)
  const open = runs.find((r) => r.status === 'running' || r.status === 'paused' || r.status === 'failed')
  return open ?? null
}

export async function setTaskStatus(
  run: TaskRun,
  status: 'paused' | 'cancelled' | 'running',
  data?: Record<string, unknown>
): Promise<TaskRun | null> {
  try {
    const next = transitionTaskRun(run, status)
    const event = eventOf(next, status === 'cancelled' ? 'status' : status === 'running' ? 'resume' : 'pause', data, undefined, Date.now())
    next.eventCount = event.seq
    await taskStore().save(next)
    await taskStore().appendEvent(event)
    return next
  } catch {
    return null
  }
}
