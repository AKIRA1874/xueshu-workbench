import { useCallback, useEffect, useState } from 'react'
import { taskRunArtifactRefs, taskRunDocumentRefs, type RunEvent, type RunStep, type TaskRun } from '../../shared/taskRun'
import { formatTokenCount } from '../../shared/contextUsage'
import type { TranslateDocMeta, WorkItem } from './types'

const STATUS_LABEL: Record<TaskRun['status'], string> = {
  plan: '待规划',
  running: '运行中',
  paused: '已暂停',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消'
}

const STEP_LABEL: Record<RunStep['status'], string> = {
  pending: '待执行',
  running: '进行中',
  done: '完成',
  failed: '失败',
  skipped: '跳过'
}

function when(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

function eventText(e: RunEvent): string {
  const d = e.data ?? {}
  switch (e.type) {
    case 'created':
      return '任务创建'
    case 'status':
      return `状态 ${String(d.from ?? '?')} → ${String(d.to ?? '?')}`
    case 'step_start':
      return `开始 ${String(d.tool ?? '步骤')}`
    case 'step_end':
      return `${d.isError ? '失败' : '完成'} ${String(d.tool ?? '步骤')} · ${Number(d.durationMs ?? 0)}ms`
    case 'tool_end':
      return `工具 ${String(d.tool ?? '')}`
    case 'change':
      return `改动 ${String(d.path ?? '')}`
    case 'checkpoint':
      return `快照 ${String(d.path ?? '')}`
    case 'approval':
      return `审批 ${String(d.tool ?? '')}：${d.ok ? '允许' : '拒绝'}`
    case 'pause':
      return '暂停'
    case 'resume':
      return '继续'
    case 'error':
      return `错误：${String(d.error ?? '')}`
    case 'note':
      return String(d.text ?? d.note ?? '')
    default:
      return e.type
  }
}

function eventTone(e: RunEvent): string {
  if (e.type === 'error' || (e.type === 'step_end' && e.data?.isError) || (e.type === 'approval' && !e.data?.ok)) return 'err'
  if (e.type === 'change' || e.type === 'checkpoint') return 'ok'
  return ''
}

function Steps({ run, compact = false }: { run: TaskRun; compact?: boolean }): React.JSX.Element {
  if (run.steps.length === 0) return <div className="task-empty-line">还没有步骤。</div>
  return (
    <ol className={`task-steps ${compact ? 'compact' : ''}`}>
      {run.steps.map((s) => (
        <li key={s.id} className={`task-step ${s.status}`}>
          <span className={`run-dot ${s.status}`} />
          <span className="task-step-idx">{s.index}</span>
          <span className="task-step-title">
            {s.tool ?? s.title}
            {s.durationMs !== undefined && <span className="task-step-time">{s.durationMs}ms</span>}
          </span>
          <span className="task-step-status">{STEP_LABEL[s.status]}</span>
          {s.detail && s.status === 'failed' && <div className="task-step-detail">{s.detail}</div>}
        </li>
      ))}
    </ol>
  )
}

function EventList({ events }: { events: RunEvent[] }): React.JSX.Element {
  if (events.length === 0) return <div className="task-empty-line">还没有事件。</div>
  return (
    <ol className="task-events">
      {events.map((e) => (
        <li key={e.id} className={eventTone(e)}>
          <span className="task-event-time">{when(e.at)}</span>
          <span>{eventText(e)}</span>
        </li>
      ))}
    </ol>
  )
}

/** 一轮运行的 trace：对话里展开，不改消息正文；A-11 */
export function RunTrace({ run }: { run: TaskRun }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [events, setEvents] = useState<RunEvent[]>([])
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (!open) return
    let alive = true
    setLoading(true)
    void window.api
      .taskEvents(run.id)
      .then((list) => {
        if (alive) setEvents(list)
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [open, run.id])

  const usage = run.usage
  const tokenText = usage
    ? `${formatTokenCount(usage.input + usage.cacheRead + usage.cacheWrite)} in · ${formatTokenCount(usage.output)} out`
    : '未记账'

  return (
    <div className="run-trace">
      <button className={`run-trace-toggle ${open ? 'open' : ''}`} onClick={() => setOpen((v) => !v)}>
        <span className={`run-dot ${run.status}`} />
        <span>运行记录</span>
        <span className="run-trace-meta">
          {STATUS_LABEL[run.status]} · {run.steps.length} 步 · {tokenText}
        </span>
        <span className="run-trace-caret">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div className="run-trace-body">
          {run.error && <div className="run-trace-err">{run.error}</div>}
          <Steps run={run} compact />
          <div className="run-trace-sub">事件</div>
          {loading ? <div className="task-empty-line">正在读事件…</div> : <EventList events={events} />}
        </div>
      )}
    </div>
  )
}

/** 卡片只给出本轮可确认的结果；工具耗时、事件放在详情里。 */
export function runConclusion(run: TaskRun): string {
  if (run.documentJob && run.status === 'done') return `已完成 · ${run.documentJob.saved ? '已保存到文稿' : '生成完成，待保存到文稿'}`
  const done = run.steps.filter((s) => s.status === 'done').length
  const failed = run.steps.filter((s) => s.status === 'failed').length
  const remaining = run.steps.filter((s) => s.status === 'pending' || s.status === 'running').length
  return `${STATUS_LABEL[run.status]} · 已完成 ${done} 步${remaining ? `，${remaining} 步待处理` : ''}${failed ? `，${failed} 步失败` : ''}`
}

export type RunArtifact = { item: WorkItem; path?: never } | { path: string; item?: never }

/** 仅从成功步骤及真实变更中找产物，不把提示词里的路径当成已生成文件。 */
export function runArtifacts(run: TaskRun, events: RunEvent[], items: WorkItem[]): RunArtifact[] {
  const found = new Map<string, RunArtifact>()
  for (const ref of taskRunDocumentRefs(run)) {
    if (ref.role !== 'artifact') continue
    const item = items.find((i) => i.type === ref.type && i.id === ref.id)
    if (item) found.set(`item:${ref.type}:${ref.id}`, { item })
  }
  for (const ref of taskRunArtifactRefs(run)) found.set(`path:${ref.id}`, { path: ref.id })
  for (const event of events) {
    const data = event.data
    if (event.runId !== run.id || data?.isError || data?.ok === false || data?.success === false || data?.error) continue
    if (event.stepId && run.steps.find((step) => step.id === event.stepId)?.status !== 'done') continue
    const path = data?.path
    // change 自身就是实际变更凭据；step_end 必须携带变更 ID，路径预览不足以证明写入。
    if ((event.type === 'change' || (event.type === 'step_end' && typeof data?.changeId === 'string' && data.changeId.trim())) && typeof path === 'string' && path.trim()) {
      found.set(`path:${path}`, { path })
    }
  }
  return [...found.values()]
}

export interface TaskConsoleProps {
  activeSessionId?: string | null
  items?: WorkItem[]
  runs?: TaskRun[]
  needsModel?: boolean
  newTaskDisabled?: boolean
  onOpenRun?: (run: TaskRun) => void
  onResumeRun?: (run: TaskRun) => void
  onPauseRun?: (run: TaskRun) => void
  activeModelLabel?: string
  pendingApproval?: string
  pendingApprovalTaskRunId?: string
  onOpenItem?: (item: WorkItem) => void
  onNewTask?: () => void
  onNewDoc?: () => void
  onNewPaper?: () => void
  onContinueConversation?: () => void
  onConfigureModel?: () => void
}

export interface TaskConsoleViewProps extends TaskConsoleProps {
  runs: TaskRun[]
  docs: TranslateDocMeta[]
  selected: string | null
  events: RunEvent[]
  loading: boolean
  error: string
  onSelect: (id: string | null) => void
  onRefresh: () => void
  onCancel: () => Promise<void>
  onOpenPath: (path: string) => void
}

/** 与控制器分开，首页与详情使用相同的真实按钮回调。 */
export function TaskConsoleView(props: TaskConsoleViewProps): React.JSX.Element {
  const { runs, items = [], docs, selected, events, loading, error, activeSessionId } = props
  const detail = runs.find((r) => r.id === selected)
  const continuing = runs.filter((r) => r.status === 'running' || r.status === 'paused' || r.status === 'plan')
  const failed = runs.filter((r) => r.status === 'failed')
  const pendingDocs = docs.filter((d) => !items.some((i) => i.type === 'doc' && i.id === d.id && i.archived) && d.segs > 0 && ((d.needsVerification ?? 0) > 0 || (d.reviewed ?? 0) < d.segs))
  const recent = items.filter((i) => i.type !== 'task' && !i.archived).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 6)
  const completed = runs.filter((r) => r.status === 'done' || r.status === 'cancelled').slice(0, 6)
  const docItem = (doc: TranslateDocMeta): WorkItem => items.find((i) => i.type === 'doc' && i.id === doc.id) ?? {
    id: doc.id, type: 'doc', title: doc.name, projectId: doc.projectId, pinned: doc.pinned, archived: false, updatedAt: doc.updatedAt
  }
  const reviewText = (doc: TranslateDocMeta): string => `已审阅 ${doc.reviewed ?? 0}，待核实 ${doc.needsVerification ?? 0}，待审阅 ${Math.max(0, doc.segs - (doc.reviewed ?? 0) - (doc.needsVerification ?? 0))}`
  const reviewState = (doc: TranslateDocMeta): 'needs-check' | 'reviewed' | 'unreviewed' => (doc.needsVerification ?? 0) > 0 ? 'needs-check' : doc.segs > 0 && (doc.reviewed ?? 0) >= doc.segs ? 'reviewed' : 'unreviewed'
  const runCard = (run: TaskRun): React.JSX.Element => (
    <div className="task-home-card" key={run.id}>
      <button className={`task-row ${run.sessionId === activeSessionId ? 'current-session' : ''}`} onClick={() => props.onSelect(run.id)}>
        <span className={`run-dot ${run.status}`} />
        <span className="task-row-main"><span className="task-row-title">{run.title}</span><span className="task-row-sub" data-status-kind="task" data-state={run.status}>{runConclusion(run)}</span></span>
        <span className="task-row-caret">›</span>
      </button>
      {(props.onOpenRun && (run.documentJob ? taskRunDocumentRefs(run).length > 0 : run.sessionId)) && (
        <div className="task-home-card-acts">
          {!run.documentJob && (run.status === 'paused' || run.status === 'failed') && props.onResumeRun
            ? <button className="btn primary" disabled={props.newTaskDisabled} onClick={() => props.onResumeRun?.(run)}>继续任务</button>
            : <button className="btn" onClick={() => props.onOpenRun?.(run)}>{run.documentJob ? '打开文稿' : run.status === 'paused' || run.status === 'failed' ? '继续任务' : '打开对话'}</button>}
          {!run.documentJob && run.status === 'running' && run.sessionId === activeSessionId && props.onPauseRun && <button className="btn" onClick={() => props.onPauseRun?.(run)}>暂停任务</button>}
        </div>
      )}
    </div>
  )
  const detailEvents = detail ? events.filter((event) => event.runId === detail.id) : []
  const artifacts = detail ? runArtifacts(detail, detailEvents, items) : []

  return (
    <section className="main task-console">
      <header className="task-console-head">
        <div><h1>工作台</h1><p>课题里的文稿与任务，从这里继续。</p></div>
        <div className="task-console-acts">
          <button className="btn" onClick={props.onRefresh}>刷新</button>
          {activeSessionId && <button className="btn" onClick={props.onContinueConversation}>继续当前对话</button>}
          <button className="btn primary" disabled={props.newTaskDisabled} title={props.newTaskDisabled ? '当前任务运行中，请先停止或继续当前对话' : '新建独立任务，不带入当前对话'} onClick={props.onNewTask}>新建任务</button>
        </div>
      </header>
      {error && <div className="task-console-error" role="alert">{error}</div>}
      <div className="task-home-body">
        {props.needsModel && (
          <div className="task-console-empty">
            <strong>先配置一个对话模型</strong>
            <span>打开模型设置 → 添加供应商和模型 → 启用后回来开始任务。</span>
            <button className="btn primary" onClick={props.onConfigureModel}>去配置模型</button>
          </div>
        )}
        {loading && <div className="task-empty-line">正在读取工作记录…</div>}
        {!detail && !loading && runs.length === 0 && recent.length === 0 && pendingDocs.length === 0 ? (
          <div className="task-console-empty">
            <strong>这里保留你的任务与文稿成果</strong>
            <span>先新建任务说明要做什么，或新建文稿开始写作；完成后在这里打开成果、处理审阅。</span>
            <div className="task-home-card-acts">
              <button className="btn" onClick={props.onNewPaper}>新建论文</button>
              <button className="btn" onClick={props.onNewDoc}>新建译文</button>
            </div>
          </div>
        ) : !detail && (
          <div className="task-home-sections">
            <section className="task-home-section"><h2>继续工作</h2>
              {continuing.map(runCard)}
              {continuing.length === 0 && <p className="task-empty-line">没有暂停或运行中的任务。新建任务后可在这里接着做。</p>}
            </section>
            <section className="task-home-section"><h2>待处理</h2>
              {failed.map(runCard)}
              {pendingDocs.map((doc) => (
                <button key={doc.id} className="task-row" onClick={() => props.onOpenItem?.(docItem(doc))}>
                  <span className="task-row-main"><span className="task-row-title">{docItem(doc).title}</span><span className="task-row-sub" data-status-kind="quality" data-state={reviewState(doc)}>{reviewText(doc)}</span></span><span className="task-row-caret">审阅 ›</span>
                </button>
              ))}
              {!failed.length && !pendingDocs.length && <p className="task-empty-line">暂无待处理项。译文审阅和失败任务会出现在这里。</p>}
            </section>
            <section className="task-home-section"><h2>最近成果</h2>
              {recent.map((item) => {
                const doc = docs.find((d) => item.type === 'doc' && d.id === item.id)
                return <button key={`${item.type}:${item.id}`} className="task-row" onClick={() => props.onOpenItem?.(item)}>
                  <span className="task-row-main"><span className="task-row-title">{item.title}</span><span className="task-row-sub" data-status-kind={doc ? 'quality' : undefined} data-state={doc ? reviewState(doc) : undefined}>{item.type === 'paper' ? '论文' : '译文'} · {doc ? reviewText(doc) : item.meta || '打开文稿继续编辑'}</span></span><span className="task-row-caret">打开 ›</span>
                </button>
              })}
              {completed.map(runCard)}
              {!recent.length && !completed.length && <p className="task-empty-line">还没有成果。完成任务或保存文稿后可在这里直接打开。</p>}
            </section>
          </div>
        )}
        {detail && (
          <div className="task-detail">
            <button className="btn" onClick={() => props.onSelect(null)}>返回工作台</button>
            <div className="task-detail-head">
              <div><h2>{detail.title}</h2><p data-status-kind="task" data-state={detail.status}>{runConclusion(detail)}</p></div>
              {props.onOpenRun && (detail.documentJob ? taskRunDocumentRefs(detail).length > 0 : detail.sessionId) && <button className="btn" onClick={() => props.onOpenRun?.(detail)}>{detail.documentJob ? '打开关联文稿' : '打开任务对话'}</button>}
              {detail.sessionId && !detail.documentJob && (detail.status === 'paused' || detail.status === 'failed') && props.onResumeRun && <button className="btn primary" disabled={props.newTaskDisabled} onClick={() => props.onResumeRun?.(detail)}>继续任务</button>}
              {detail.sessionId && !detail.documentJob && detail.sessionId === activeSessionId && detail.status === 'running' && props.onPauseRun && <button className="btn" onClick={() => props.onPauseRun?.(detail)}>暂停任务</button>}
              {detail.sessionId && !detail.documentJob && detail.sessionId === activeSessionId && (detail.status === 'running' || detail.status === 'paused') && (
                <button className="btn danger" onClick={() => void props.onCancel()}>取消任务</button>
              )}
            </div>
            {detail.error && <div className="run-trace-err" role="alert">失败原因：{detail.error}</div>}
            {!detail.documentJob && <div className="task-live-context">
              <strong>当前目标</strong>
              <div>{detail.prompt}</div>
              <span>有效模型：{detail.sessionId === activeSessionId ? props.activeModelLabel || '尚未配置' : '打开任务后由主进程确认'}</span>
              {detail.sessionId === activeSessionId && props.pendingApproval && props.pendingApprovalTaskRunId === detail.id && <span role="status">{props.pendingApproval}</span>}
            </div>}
            {detail.documentJob && <div className="task-detail-prompt">{detail.prompt}</div>}
            <div className="task-detail-sub">产物</div>
            {artifacts.map((artifact) => <button className="btn" key={artifact.item ? `item:${artifact.item.type}:${artifact.item.id}` : `path:${artifact.path}`} onClick={() => artifact.item ? props.onOpenItem?.(artifact.item) : props.onOpenPath(artifact.path)}>
              打开产物 · {artifact.item?.title ?? artifact.path}
            </button>)}
            {!artifacts.length && <p className="task-empty-line">{detail.documentJob ? (taskRunDocumentRefs(detail).length ? '尚无已确认保存的产物，可打开关联文稿检查生成内容。' : '尚无已确认保存的产物，本次任务未绑定文稿。') : '尚无可直接打开的产物，可打开任务对话核对回答。'}</p>}
            <details><summary className="task-detail-sub">运行记录详情</summary>
              <p className="task-row-sub">{detail.steps.length} 步 · {when(detail.updatedAt)}{detail.usage ? ` · ${formatTokenCount(detail.usage.input + detail.usage.cacheRead + detail.usage.cacheWrite)} in / ${formatTokenCount(detail.usage.output)} out` : ''}</p>
              <Steps run={detail} /><div className="task-detail-sub">事件与审批</div><EventList events={detailEvents} />
            </details>
          </div>
        )}
      </div>
    </section>
  )
}

export default function TaskConsole(props: TaskConsoleProps): React.JSX.Element {
  const [runs, setRuns] = useState<TaskRun[]>(props.runs ?? [])
  const [docs, setDocs] = useState<TranslateDocMeta[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [events, setEvents] = useState<RunEvent[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const refresh = useCallback(async () => {
    setLoading(true)
    setError('')
    const results = await Promise.allSettled([window.api.listTasks(), window.api.listDocs()])
    if (results[0].status === 'fulfilled') setRuns(results[0].value)
    if (results[1].status === 'fulfilled') setDocs(results[1].value)
    const errors = results.filter((r) => r.status === 'rejected').map((r) => String((r as PromiseRejectedResult).reason?.message ?? (r as PromiseRejectedResult).reason))
    setError(errors.join('；'))
    setLoading(false)
  }, [])

  useEffect(() => { void refresh() }, [refresh, props.items])
  useEffect(() => { if (props.runs) setRuns(props.runs) }, [props.runs])
  useEffect(() => {
    setEvents([])
    if (!selected) return
    let alive = true
    void window.api.taskEvents(selected).then((list) => { if (alive) setEvents(list) }).catch((e) => { if (alive) setError(`运行记录读取失败：${String(e?.message ?? e)}`) })
    return () => { alive = false }
  }, [selected])

  return <TaskConsoleView {...props} runs={runs} docs={docs} selected={selected} events={events} loading={loading} error={error}
    onSelect={setSelected} onRefresh={() => void refresh()}
    onOpenPath={(path) => { void window.api.openPath(path).then((r) => { if (!r.ok) setError(r.error || '打开产物失败') }).catch((e) => setError(`打开产物失败：${String(e?.message ?? e)}`)) }}
    onCancel={async () => {
      if (!window.confirm('取消这个任务？已完成的步骤和改动记录会保留，但不能再续跑。')) return
      try {
        if (!await window.api.cancelTask()) throw new Error('取消任务失败')
        await refresh()
      } catch (e) { setError(String((e as Error)?.message ?? e)) }
    }} />
}
