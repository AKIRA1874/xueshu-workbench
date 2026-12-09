import { promises as fs } from 'fs'
import path from 'path'
import { serialize, writeTextAtomic } from './atomic.ts'
import type { RunEvent, TaskRun } from '../shared/taskRun.ts'
import { transitionTaskRun } from '../shared/taskRun.ts'

/** 任务账的落盘层：快照写 JSON，事件写 JSONL；测试可注入临时目录。 */
export class TaskRunStore {
  private root: string

  constructor(root: string) {
    this.root = root
  }

  private runFile(id: string): string {
    return path.join(this.root, `${safeId(id)}.json`)
  }

  private eventFile(id: string): string {
    return path.join(this.root, `${safeId(id)}.events.jsonl`)
  }

  async save(run: TaskRun): Promise<void> {
    const file = this.runFile(run.id)
    await serialize(file, async () => {
      await fs.mkdir(this.root, { recursive: true })
      await writeTextAtomic(file, `${JSON.stringify(run, null, 2)}\n`, { bak: false })
    })
  }

  async get(id: string): Promise<TaskRun | null> {
    // Windows 上轮询读取的文件句柄不能与同一路径的原子替换重叠；跨 Store 实例共用锁。
    const file = this.runFile(id)
    return serialize(file, async () => {
      try {
        return JSON.parse(await fs.readFile(file, 'utf-8')) as TaskRun
      } catch {
        return null
      }
    })
  }

  async list(sessionId?: string): Promise<TaskRun[]> {
    let names: string[] = []
    try {
      names = await fs.readdir(this.root)
    } catch {
      return []
    }
    const out: TaskRun[] = []
    for (const name of names) {
      if (!name.endsWith('.json') || name.endsWith('.events.json')) continue
      try {
        const run = JSON.parse(await fs.readFile(path.join(this.root, name), 'utf-8')) as TaskRun
        if (!run?.id) continue
        if (sessionId && run.sessionId !== sessionId) continue
        out.push(run)
      } catch {
        /* 坏的单条任务不拖垮整个列表 */
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async appendEvent(event: RunEvent): Promise<void> {
    await fs.mkdir(this.root, { recursive: true })
    await fs.appendFile(this.eventFile(event.runId), `${JSON.stringify(event)}\n`, 'utf-8')
  }

  async listEvents(runId: string, limit = 200): Promise<RunEvent[]> {
    let raw = ''
    try {
      raw = await fs.readFile(this.eventFile(runId), 'utf-8')
    } catch {
      return []
    }
    const out: RunEvent[] = []
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      try {
        out.push(JSON.parse(line) as RunEvent)
      } catch {
        /* 坏行跳过 */
      }
    }
    return out.slice(-Math.max(1, limit))
  }
}

/** 启动恢复的可注入实现：中断的 running 任务暂停，不自动续跑。 */
export async function recoverInterruptedTaskRuns(store: Pick<TaskRunStore, 'list' | 'save' | 'appendEvent'>): Promise<number> {
  const runs = await store.list()
  let recovered = 0
  for (const run of runs) {
    if (run.status !== 'running') continue
    try {
      const next = transitionTaskRun(run, 'paused')
      const event: RunEvent = {
        id: `${next.id}_${next.eventCount + 1}`,
        runId: next.id,
        seq: next.eventCount + 1,
        at: Date.now(),
        type: 'pause',
        data: { reason: '应用重启，任务停在最后一步' }
      }
      next.eventCount = event.seq
      await store.save(next)
      await store.appendEvent(event)
      recovered += 1
    } catch {
      /* 单条坏账不影响启动 */
    }
  }
  return recovered
}

function safeId(id: string): string {
  return String(id || 'run').replace(/[^\w.\-\u4e00-\u9fa5]/g, '_').slice(0, 120)
}
