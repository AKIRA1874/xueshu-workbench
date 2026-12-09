import { useEffect, useRef, useState } from 'react'
import type { JobInfo } from './types'

const KIND_LABEL: Record<JobInfo['kind'], string> = {
  chat: '对话',
  translate: '翻译',
  paper: '论文'
}

function ago(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.round(s / 60)}m`
  return `${Math.round(s / 3600)}h`
}

/**
 * 顶栏的「任务」入口：不管在译文页还是论文页，都能看到还有几件事在跑，
 * 并且能就地停掉或跳过去。
 */
export default function JobsPanel({ onJump }: { onJump: (job: JobInfo) => void }): React.JSX.Element {
  const [list, setList] = useState<JobInfo[]>([])
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState<string | null>(null)
  const [error, setError] = useState('')
  const boxRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const pull = (): void => {
      void window.api.jobsList().then((l) => setList(Array.isArray(l) ? (l as JobInfo[]) : [])).catch((e) => setError(`任务读取失败：${String(e?.message ?? e)}`))
    }
    pull()
    const off = window.api.onJobsChanged((l) => setList(Array.isArray(l) ? (l as JobInfo[]) : []))
    // 事件丢了也不至于一直显示旧状态
    const timer = window.setInterval(pull, 4000)
    return () => {
      off()
      window.clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent): void => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [open])

  if (!list.length && !open) return <></>

  return (
    <div className="jp" ref={boxRef}>
      <button className={`tb-chip ${list.length ? 'on' : ''}`} onClick={() => setOpen((v) => !v)} title="正在跑的任务">
        <span className="jp-dot" />
        <span className="tb-chip-text">任务 {list.length}</span>
      </button>
      {open && (
        <div className="jp-pop">
          <div className="jp-head">
            <span>正在跑</span>
            <span className="jp-count">{list.length}</span>
          </div>
          {error && <div className="jp-empty" role="alert">{error}</div>}
          {!list.length && <div className="jp-empty">没有在跑的任务。</div>}
          {list.map((job) => (
            <div className="jp-row" key={job.id}>
              <button className="jp-main" onClick={() => onJump(job)} title="跳过去看">
                <b>{KIND_LABEL[job.kind] ?? job.kind}</b>
                <span>{job.title}</span>
                <i>{ago(job.startedAt)}</i>
              </button>
              <button
                className="jp-stop"
                title={job.kind === 'chat' ? '暂停聊天任务，保留现场' : '停止文稿生成任务'}
                disabled={pending === job.id}
                onClick={async () => {
                  setPending(job.id)
                  setError('')
                  try {
                    if (!await window.api.jobsAbort(job.id)) throw new Error('任务未停止，请刷新后重试')
                    setList(await window.api.jobsList())
                  } catch (e) { setError(String((e as Error)?.message ?? e)) }
                  finally { setPending(null) }
                }}
              >
                {pending === job.id ? '处理中' : job.kind === 'chat' ? '暂停任务' : '停止生成'}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
