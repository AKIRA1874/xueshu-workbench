import { Select } from './ui'
import { useState } from 'react'
import type { ItemType, Project, Snippet, SnippetKind, WorkItem } from './types'

const TYPE_LABEL: Record<ItemType, string> = { task: '任务', doc: '译文', paper: '论文' }

const KIND_LABEL: Record<SnippetKind, string> = {
  quote: '引文',
  translation: '译文',
  note: '笔记',
  data: '数据'
}

const ICON = {
  folder: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
      <path d="M3.5 7.5A1.5 1.5 0 0 1 5 6h4l2 2.5h6.5A1.5 1.5 0 0 1 19 10v7.5A1.5 1.5 0 0 1 17.5 19H5a1.5 1.5 0 0 1-1.5-1.5v-10Z" strokeLinejoin="round" />
    </svg>
  ),
  plus: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M12 5v14M5 12h14" strokeLinecap="round" />
    </svg>
  )
}

function sourceLine(s: Snippet): string {
  const src = s.source
  const bits: string[] = []
  if (src.docName) bits.push(src.docName)
  if (src.sectionTitle) bits.push(src.sectionTitle)
  if (src.page) bits.push(`第 ${src.page} 页`)
  if (src.author) bits.push(src.author)
  if (src.year) bits.push(src.year)
  return bits.join(' · ')
}

/** 课题首页：一个项目 = 一个课题，任务 / 译文 / 论文 / 素材四列，底部只留新建 */
export default function ProjectHome(props: {
  project: Project
  items: WorkItem[]
  snippets: Snippet[]
  onOpenItem: (item: WorkItem) => void
  onOpenSnippet: (s: Snippet) => void
  onRemoveSnippet: (id: string) => void
  onNew: (type: ItemType) => void
  onOpenDir: () => void
  onBindDir: () => void
}): React.JSX.Element {
  const { project, items } = props
  const [kind, setKind] = useState<'all' | SnippetKind>('all')
  const [tag, setTag] = useState('')
  const [open, setOpen] = useState<Snippet | null>(null)

  const mine = items.filter((i) => i.projectId === project.id && !i.archived)
  const pick = (type: ItemType): WorkItem[] =>
    mine.filter((i) => i.type === type).sort((a, b) => b.updatedAt - a.updatedAt)
  const tasks = pick('task')
  const docs = pick('doc')
  const papers = pick('paper')
  const recent = [...mine].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 4)

  const tags = [...new Set(props.snippets.flatMap((s) => s.tags))].slice(0, 12)
  const shown = props.snippets.filter((s) => (kind === 'all' || s.kind === kind) && (!tag || s.tags.includes(tag)))

  const column = (type: ItemType, list: WorkItem[], hint: string): React.JSX.Element => (
    <div className="ph-col">
      <div className="ph-col-head">
        <span className="ph-col-title">{TYPE_LABEL[type]}</span>
        <span className="ph-col-count">{list.length}</span>
      </div>
      <div className="ph-list">
        {list.length === 0 && <div className="ph-empty">{hint}</div>}
        {list.map((it) => (
          <button key={it.id} className="ph-item" onClick={() => props.onOpenItem(it)}>
            <span className="ph-item-title">{it.title}</span>
            <span className="ph-item-meta">{it.meta || ''}</span>
          </button>
        ))}
      </div>
      <button className="ph-new" onClick={() => props.onNew(type)}>
        <span className="ico">{ICON.plus}</span>新建{TYPE_LABEL[type]}
      </button>
    </div>
  )

  return (
    <section className="ph">
      <header className="ph-head">
        <div className="ph-head-main">
          <div className="ph-title">{project.name}</div>
          <div className="ph-sub">
            <button className="ph-dir" onClick={project.workspaceDir ? props.onOpenDir : props.onBindDir} title={project.workspaceDir || '还没绑定目录'}>
              <span className="ico">{ICON.folder}</span>
              {project.workspaceDir || '绑定课题目录'}
            </button>
            <span className="ph-stat">{mine.length} 个条目</span>
            <span className="ph-stat">
              任务 {tasks.length} · 译文 {docs.length} · 论文 {papers.length} · 素材 {props.snippets.length}
            </span>
          </div>
        </div>
      </header>

      {recent.length > 0 && (
        <div className="ph-recent">
          <span className="ph-recent-label">最近</span>
          {recent.map((it) => (
            <button key={it.id} className="ph-chip" onClick={() => props.onOpenItem(it)} title={it.title}>
              {it.title}
            </button>
          ))}
        </div>
      )}

      <div className="ph-grid ph-grid-4">
        {column('task', tasks, '还没有对话 · 点右上「+ 新建」开一个')}
        {column('doc', docs, '还没有译文 · 把要读的文献拖进来')}
        {column('paper', papers, '还没有论文 · 先立结构再填内容')}

        <div className="ph-col">
          <div className="ph-col-head">
            <span className="ph-col-title">素材</span>
            <span className="ph-col-count">{props.snippets.length}</span>
          </div>
          <div className="sn-filters">
            <button className={`sn-f ${kind === 'all' ? 'on' : ''}`} onClick={() => setKind('all')}>
              全部
            </button>
            {(Object.keys(KIND_LABEL) as SnippetKind[]).map((k) => (
              <button key={k} className={`sn-f ${kind === k ? 'on' : ''}`} onClick={() => setKind(k)}>
                {KIND_LABEL[k]}
              </button>
            ))}
          </div>
          {tags.length > 0 && (
            <Select className="sn-tag" value={tag} onChange={(e) => setTag(e.target.value)} title="按标签过滤">
              <option value="">全部标签</option>
              {tags.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </Select>
          )}
          <div className="ph-list">
            {shown.length === 0 && (
              <div className="ph-empty">
                {props.snippets.length
                  ? '这个筛选下没有素材'
                  : '还没有素材：在翻译页点「存素材」，或在论文里选中一段文字存进来'}
              </div>
            )}
            {shown.map((s) => (
              <button key={s.id} className="ph-item sn-item" onClick={() => setOpen(s)} title={s.text}>
                <span className={`sn-kind k-${s.kind}`}>{KIND_LABEL[s.kind]}</span>
                <span className="ph-item-title">{s.text.replace(/\s+/g, ' ').slice(0, 46)}</span>
                <span className="ph-item-meta">{sourceLine(s) || '未填出处'}</span>
              </button>
            ))}
          </div>
        </div>
      </div>

      {open && (
        <div className="sn-mask" onClick={() => setOpen(null)}>
          <div className="sn-card" onClick={(e) => e.stopPropagation()}>
            <div className="sn-card-head">
              <span className={`sn-kind k-${open.kind}`}>{KIND_LABEL[open.kind]}</span>
              <span className="sn-card-time">{new Date(open.createdAt).toLocaleString('zh-CN', { hour12: false })}</span>
              <button className="sn-x" onClick={() => setOpen(null)} title="关闭 Esc">
                ×
              </button>
            </div>
            <div className="sn-card-text">{open.text}</div>
            {open.original && (
              <>
                <div className="sn-card-label">原文</div>
                <div className="sn-card-orig">{open.original}</div>
              </>
            )}
            <div className="sn-card-label">出处</div>
            <div className="sn-card-src">{sourceLine(open) || '未填出处，可在插入论文时手动补作者与年份'}</div>
            {open.source.url && <div className="sn-card-url">{open.source.url}</div>}
            {open.tags.length > 0 && (
              <div className="sn-card-tags">
                {open.tags.map((t) => (
                  <span key={t}>#{t}</span>
                ))}
              </div>
            )}
            <div className="sn-card-acts">
              {(open.source.docId || open.source.paperId) && (
                <button
                  className="sn-btn"
                  onClick={() => {
                    props.onOpenSnippet(open)
                    setOpen(null)
                  }}
                >
                  打开原处
                </button>
              )}
              <button
                className="sn-btn danger"
                onClick={() => {
                  props.onRemoveSnippet(open.id)
                  setOpen(null)
                }}
              >
                删除素材
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}


