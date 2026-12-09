import { useCallback, useEffect, useState } from 'react'
import type { TrashEntry } from './types'

const TYPE_LABEL: Record<TrashEntry['type'], string> = { task: '任务', doc: '译文', paper: '论文' }

/** 设置页里的回收站：这里看到的是被删掉的东西，可以恢复或彻底删除 */
export default function TrashSection({ onChanged }: { onChanged: () => void }): React.JSX.Element {
  const [list, setList] = useState<TrashEntry[]>([])
  const [busy, setBusy] = useState('')

  const load = useCallback(async () => {
    setList(await window.api.trashList())
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const restore = async (e: TrashEntry): Promise<void> => {
    setBusy(e.id)
    await window.api.trashRestore({ type: e.type, id: e.id })
    await load()
    onChanged()
    setBusy('')
  }

  const purge = async (e: TrashEntry): Promise<void> => {
    if (!window.confirm(`彻底删除「${e.title}」？这一步不可恢复。`)) return
    setBusy(e.id)
    await window.api.trashPurge({ type: e.type, id: e.id })
    await load()
    setBusy('')
  }

  const empty = async (): Promise<void> => {
    if (!list.length) return
    if (!window.confirm(`清空回收站里的 ${list.length} 条记录？这一步不可恢复。`)) return
    setBusy('all')
    await window.api.trashEmpty()
    await load()
    setBusy('')
  }

  return (
    <div className="trash">
      <div className="trash-head">
        <span>
          回收站
          <span className="trash-count">{list.length ? `${list.length} 条` : '空'}</span>
        </span>
        <button className="btn ghost sm" onClick={() => void empty()} disabled={!list.length || busy === 'all'}>
          清空
        </button>
      </div>
      {list.length === 0 && <div className="trash-empty">删掉的任务、译文、论文会先放到这里，30 天内都能找回。</div>}
      {list.map((e) => (
        <div className="trash-row" key={`${e.type}-${e.id}`}>
          <span className="trash-type">{TYPE_LABEL[e.type]}</span>
          <span className="trash-title" title={e.title}>
            {e.title}
          </span>
          <span className="trash-time">{new Date(e.deletedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>
          <button className="trash-act" onClick={() => void restore(e)} disabled={busy === e.id}>
            恢复
          </button>
          <button className="trash-act danger" onClick={() => void purge(e)} disabled={busy === e.id}>
            彻底删除
          </button>
        </div>
      ))}
    </div>
  )
}
