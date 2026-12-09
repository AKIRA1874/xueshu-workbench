import { useEffect, useMemo, useRef, useState } from 'react'
import type { Project, WorkItem } from './types'

export interface PaletteProps {
  open: boolean
  items: WorkItem[]
  projects: Project[]
  onClose: () => void
  onOpenItem: (item: WorkItem) => void
  onNewTask: () => void
  onNewDoc: () => void
  onNewPaper: () => void
  onOpenSettings: () => void
  /** 会话内动作（6-10）：搜索、大纲、生成工作台、数据备份 */
  onFind: () => void
  onOutline: () => void
  onOpenGen: () => void
  onBackup: () => void
}

const TYPE_LABEL: Record<WorkItem['type'], string> = { task: '任务', doc: '译文', paper: '论文' }

type Row =
  | { kind: 'action'; key: string; label: string; hint: string; run: () => void }
  | { kind: 'item'; key: string; label: string; hint: string; item: WorkItem }

/** 命令面板：Ctrl+K 找东西，也能顺手新建 */
export default function CommandPalette(props: PaletteProps): React.JSX.Element | null {
  const { open, items, projects, onClose } = props
  const [q, setQ] = useState('')
  const [cursor, setCursor] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!open) return
    setQ('')
    setCursor(0)
    const t = setTimeout(() => inputRef.current?.focus(), 30)
    return () => clearTimeout(t)
  }, [open])

  const rows = useMemo<Row[]>(() => {
    if (!open) return []
    const actions: Row[] = [
      { kind: 'action', key: 'new-task', label: '新建任务', hint: '在对话里开一个', run: props.onNewTask },
      { kind: 'action', key: 'new-doc', label: '新建译文', hint: '新开一份翻译', run: props.onNewDoc },
      { kind: 'action', key: 'new-paper', label: '新建论文', hint: '新开一篇论文', run: props.onNewPaper },
      { kind: 'action', key: 'settings', label: '打开设置', hint: '模型、供应商、数据', run: props.onOpenSettings },
      { kind: 'action', key: 'find', label: '搜索本会话', hint: 'Ctrl+F 找消息', run: props.onFind },
      { kind: 'action', key: 'outline', label: '消息大纲', hint: '按轮次跳转', run: props.onOutline },
      { kind: 'action', key: 'gen', label: '打开生成工作台', hint: '图片 / 视频', run: props.onOpenGen },
      { kind: 'action', key: 'backup', label: '备份数据', hint: '导出一份数据副本', run: props.onBackup }
    ]
    const projectName = new Map(projects.map((p) => [p.id, p.name]))
    const real = items
      .filter((i) => !i.archived)
      .map<Row>((i) => ({
        kind: 'item',
        key: `${i.type}-${i.id}`,
        label: i.title,
        hint: [projectName.get(i.projectId) ?? '未归类', i.meta].filter(Boolean).join(' · '),
        item: i
      }))
    const key = q.trim().toLowerCase()
    if (!key) return [...actions, ...real.slice(0, 12)]
    const hitActions = actions.filter((a) => a.label.toLowerCase().includes(key))
    const hitItems = real.filter((r) => r.label.toLowerCase().includes(key) || r.hint.toLowerCase().includes(key))
    return [...hitActions, ...hitItems.slice(0, 20)]
  }, [open, q, items, projects, props])

  useEffect(() => {
    if (cursor >= rows.length) setCursor(0)
  }, [rows.length, cursor])

  if (!open) return null

  const pick = (row: Row | undefined): void => {
    if (!row) return
    onClose()
    if (row.kind === 'action') row.run()
    else props.onOpenItem(row.item)
  }

  return (
    <div className="palette-mask" onClick={onClose}>
      <div className="palette" onClick={(e) => e.stopPropagation()}>
        <input
          ref={inputRef}
          className="palette-input"
          value={q}
          placeholder="搜索任务、译文、论文，或者直接新建…"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose()
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              setCursor((c) => Math.min(rows.length - 1, c + 1))
            }
            if (e.key === 'ArrowUp') {
              e.preventDefault()
              setCursor((c) => Math.max(0, c - 1))
            }
            if (e.key === 'Enter') {
              e.preventDefault()
              pick(rows[cursor])
            }
          }}
        />
        <div className="palette-list">
          {rows.map((row, i) => (
            <button
              key={row.key}
              className={`palette-row ${i === cursor ? 'on' : ''}`}
              onMouseEnter={() => setCursor(i)}
              onClick={() => pick(row)}
            >
              <span className={`palette-kind ${row.kind}`}>{row.kind === 'action' ? '动作' : TYPE_LABEL[(row as { item: WorkItem }).item.type]}</span>
              <span className="palette-label">{row.label}</span>
              <span className="palette-hint">{row.hint}</span>
            </button>
          ))}
          {rows.length === 0 && <div className="palette-empty">没有匹配的内容 · 换个关键词，或按 Esc 关闭</div>}
        </div>
        <div className="palette-foot">↑↓ 选择 · Enter 打开 · Esc 关闭</div>
      </div>
    </div>
  )
}
