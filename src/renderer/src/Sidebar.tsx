import { useEffect, useMemo, useRef, useState } from 'react'
import type { TaskRun } from '../../shared/taskRun'
import type { ItemType, Project, WorkItem } from './types'
import { sidebarHierarchy } from './sidebarHierarchy'

export interface SidebarProps {
  items: WorkItem[]
  projects: Project[]
  runs: TaskRun[]
  activeId: string | null
  width: number
  /** 当前模块，仅用于折叠状态的记忆分区 */
  scope: string
  onResize: (width: number) => void
  onNew: (type: ItemType, projectId?: string, kind?: 'paper' | 'proposal') => void
  onOpen: (item: WorkItem) => void
  onOpenRun: (run: TaskRun) => void
  onCreateProject: (name: string) => void
  onRenameProject: (p: Project, name: string) => void
  onBindProjectDir: (p: Project) => void
  onDeleteProject: (p: Project) => void
  onRenameItem: (item: WorkItem, title: string) => void
  onDeleteItem: (item: WorkItem) => void
  onPinItem: (item: WorkItem) => void
  onMoveItem: (item: WorkItem, projectId: string) => void
  onArchiveItem: (item: WorkItem, archived: boolean) => void
  onOpenProject: (p: Project) => void
  onOpenSettings: () => void
}

const TYPE_LABEL: Record<ItemType, string> = { task: '任务', doc: '译文', paper: '论文' }
const RUN_LABEL: Record<TaskRun['status'], string> = {
  plan: '待规划',
  running: '运行中',
  paused: '已暂停',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消'
}

const ICON = {
  plus: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M12 5v14M5 12h14" strokeLinecap="round" />
    </svg>
  ),
  search: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
      <circle cx="11" cy="11" r="6" />
      <path d="M16 16l4 4" strokeLinecap="round" />
    </svg>
  ),
  folder: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
      <path d="M3.5 7.5A1.5 1.5 0 0 1 5 6h4l2 2.5h6.5A1.5 1.5 0 0 1 19 10v7.5A1.5 1.5 0 0 1 17.5 19H5a1.5 1.5 0 0 1-1.5-1.5v-10Z" strokeLinejoin="round" />
    </svg>
  ),
  pin: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
      <path d="M9 4h6l-1 6 3 3v2H7v-2l3-3-1-6Z" strokeLinejoin="round" />
      <path d="M12 15v5" strokeLinecap="round" />
    </svg>
  ),
  chat: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
      <path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7a2.5 2.5 0 0 1-2.5 2.5H9l-4 3.5V6.5Z" strokeLinejoin="round" />
    </svg>
  ),
  translate: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
      <path d="M4 5h8M8 5c0 4-1.6 7-4 9M5.5 9.5c1.2 2.2 3 3.6 5 4.5" strokeLinecap="round" />
      <path d="M13 19l3-7.5 3 7.5M14.2 16.5h3.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  paper: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
      <path d="M7 3.5h7l4 4V20a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" strokeLinejoin="round" />
      <path d="M14 3.5V8h4M9 12.5h6M9 16h4" strokeLinecap="round" />
    </svg>
  ),
  open: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
      <path d="M9 5h10v10M19 5l-9 9" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M15 15v3.5A1.5 1.5 0 0 1 13.5 20h-8A1.5 1.5 0 0 1 4 18.5v-8A1.5 1.5 0 0 1 5.5 9H9" strokeLinecap="round" />
    </svg>
  )
}

const TYPE_ICON: Record<ItemType, React.JSX.Element> = { task: ICON.chat, doc: ICON.translate, paper: ICON.paper }

type MenuState =
  | { kind: 'item'; item: WorkItem; x: number; y: number }
  | { kind: 'project'; project: Project; x: number; y: number }
  | { kind: 'new'; projectId: string; x: number; y: number }
  | null

function relTime(ts: number): string {
  if (!ts) return ''
  const min = Math.round((Date.now() - ts) / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hour = Math.round(min / 60)
  if (hour < 24) return `${hour} 小时前`
  const day = Math.round(hour / 24)
  if (day < 30) return `${day} 天前`
  return new Date(ts).toLocaleDateString('zh-CN')
}

/** 统一侧栏：课题内分开文稿与任务，仅显示能由现有索引确认的关联。 */
export default function Sidebar(props: SidebarProps): React.JSX.Element {
  const { items, projects, activeId, width, scope } = props
  const [query, setQuery] = useState('')
  /** 首页默认是任务流，不再一进来就是课题/模块树；课题是第二视图 */
  const [homeMode, setHomeMode] = useState<'tasks' | 'projects'>(() => (localStorage.getItem('side.home') === 'projects' ? 'projects' : 'tasks'))
  const setMode = (m: 'tasks' | 'projects'): void => {
    setHomeMode(m)
    try {
      localStorage.setItem('side.home', m)
    } catch {
      /* 忽略 */
    }
  }
  /** 上次新建的类型，菜单里置顶 */
  const [lastNew, setLastNew] = useState(() => localStorage.getItem('xueshu.newKind') || '')
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const [menu, setMenu] = useState<MenuState>(null)
  const [editing, setEditing] = useState<{ kind: 'item' | 'project'; id: string; value: string } | null>(null)
  const [newProj, setNewProj] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const close = (): void => setMenu(null)
    window.addEventListener('mousedown', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('blur', close)
    }
  }, [])

  useEffect(() => {
    try {
      const raw = localStorage.getItem('side.collapsed.' + scope)
      if (raw) setCollapsed(JSON.parse(raw))
    } catch {
      /* 忽略坏数据 */
    }
  }, [scope])

  const toggleProject = (id: string): void => {
    setCollapsed((prev) => {
      const next = { ...prev, [id]: !prev[id] }
      try {
        localStorage.setItem('side.collapsed.' + scope, JSON.stringify(next))
      } catch {
        /* 忽略 */
      }
      return next
    })
  }

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    const live = items.filter((i) => !i.archived)
    return q ? live.filter((i) => i.title.toLowerCase().includes(q)) : live
  }, [items, query])

  const { groups, archivedItems, runsBySession, runsByDocument, unresolvedRuns } = useMemo(
    () => sidebarHierarchy(items, projects, props.runs, query),
    [items, projects, props.runs, query]
  )
  const searching = Boolean(query.trim())

  const stream = useMemo(() => {
    const sortAt = (it: WorkItem): number => it.lastMessageAt ?? it.updatedAt
    const q = query.trim().toLowerCase()
    const hitRun = (r: TaskRun): boolean => !q || r.title.toLowerCase().includes(q)
    const activeRuns = props.runs
      .filter((r) => (r.status === 'plan' || r.status === 'running' || r.status === 'paused') && hitRun(r))
      .sort((a, b) => b.updatedAt - a.updatedAt)
    const recentRuns = props.runs
      .filter((r) => (r.status === 'done' || r.status === 'failed' || r.status === 'cancelled') && hitRun(r))
      .sort((a, b) => b.updatedAt - a.updatedAt)
    const running = filtered.filter((i) => i.status === 'running')
    const recent = filtered.filter((i) => i.status !== 'running' && (i.type === 'doc' || i.type === 'paper')).sort((a, b) => sortAt(b) - sortAt(a))
    return { running, recent, activeRuns, recentRuns, total: filtered.length }
  }, [filtered, props.runs, query])

  const startResize = (e: React.MouseEvent): void => {
    e.preventDefault()
    const startX = e.clientX
    const startW = width
    const move = (ev: MouseEvent): void => {
      props.onResize(Math.min(460, Math.max(220, startW + ev.clientX - startX)))
    }
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.body.classList.remove('resizing')
    }
    document.body.classList.add('resizing')
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  const submitEdit = (): void => {
    if (!editing) return
    const value = editing.value.trim()
    if (value) {
      if (editing.kind === 'project') {
        const p = projects.find((x) => x.id === editing.id)
        if (p) props.onRenameProject(p, value)
      } else {
        const it = items.find((x) => x.id === editing.id)
        if (it) props.onRenameItem(it, value)
      }
    }
    setEditing(null)
  }

  const openNewMenu = (e: React.MouseEvent, projectId: string): void => {
    e.stopPropagation()
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    setMenu({ kind: 'new', projectId, x: rect.left, y: rect.bottom + 4 })
  }

  const renderItem = (it: WorkItem): React.JSX.Element => (
    <div
      key={`${it.type}:${it.id}`}
      data-item-id={it.id}
      data-item-type={it.type}
      className={`side-item ${it.id === activeId ? 'active' : ''}`}
      onClick={() => props.onOpen(it)}
      onContextMenu={(e) => {
        e.preventDefault()
        setMenu({ kind: 'item', item: it, x: e.clientX, y: e.clientY })
      }}
      title={it.title}
    >
      {editing?.kind === 'item' && editing.id === it.id ? (
        <input
          className="side-rename"
          autoFocus
          value={editing.value}
          onChange={(e) => setEditing({ ...editing, value: e.target.value })}
          onBlur={submitEdit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submitEdit()
            if (e.key === 'Escape') setEditing(null)
          }}
        />
      ) : (
        <>
          <span className={`side-type ${it.type}`}>{TYPE_ICON[it.type]}</span>
          <span className="side-title">{it.title}</span>
          {it.pinned && <span className="side-pin">{ICON.pin}</span>}
          {it.status === 'running' && <span className="side-live" title="运行中" />}
          <span className="side-time">{it.meta || relTime(it.updatedAt)}</span>
        </>
      )}
    </div>
  )

  const renderRun = (run: TaskRun): React.JSX.Element => (
    <button key={run.id} className={`side-run ${run.status}`} data-run-id={run.id} onClick={() => props.onOpenRun(run)} title={run.title}>
      <span className={`run-dot ${run.status}`} />
      <span className="side-run-main">
        <span className="side-run-title">{run.title}</span>
        <span className="side-run-meta">
          {RUN_LABEL[run.status]} · {run.steps.length} 步 · {relTime(run.updatedAt)}
        </span>
      </span>
    </button>
  )

  const renderDocument = (it: WorkItem): React.JSX.Element => {
    const related = runsByDocument.get(`${it.type}:${it.id}`) ?? []
    return (
      <div className="side-document" key={`${it.type}:${it.id}`}>
        {renderItem(it)}
        {related.length > 0 && (
          <div className="side-items side-related-runs" aria-label="相关任务">
            <div className="side-group-head"><span>相关任务</span><span className="side-count">{related.length}</span></div>
            {related.map(renderRun)}
          </div>
        )}
      </div>
    )
  }

  const renderTask = (it: WorkItem): React.JSX.Element => {
    const runs = runsBySession.get(it.id) ?? []
    return (
      <div className="side-task" key={`task:${it.id}`}>
        {renderItem(it)}
        {runs.length > 0 && <div className="side-items" aria-label="任务运行记录">{runs.map(renderRun)}</div>}
      </div>
    )
  }

  const renderContents = (list: WorkItem[]): React.JSX.Element => {
    const documents = list.filter((it) => it.type !== 'task')
    const tasks = list.filter((it) => it.type === 'task')
    return (
      <div className="side-items">
        <section className="side-documents" aria-label="文稿">
          <div className="side-group-head"><span>文稿</span><span className="side-count">{documents.length}</span></div>
          {documents.length ? documents.map(renderDocument) : <div className="side-blank">{searching ? '没有匹配的文稿' : '还没有文稿'}</div>}
        </section>
        <section className="side-tasks" aria-label="任务">
          <div className="side-group-head"><span>任务</span><span className="side-count">{tasks.length}</span></div>
          {tasks.length ? tasks.map(renderTask) : <div className="side-blank">{searching ? '没有匹配的任务' : '还没有任务'}</div>}
        </section>
      </div>
    )
  }

  return (
    <aside className="mod-side" style={{ width }} ref={rootRef}>
      <button className="side-new" onClick={(e) => openNewMenu(e, '')}>
        <span className="ico">{ICON.plus}</span>
        新建
        <span className="side-new-caret">▾</span>
      </button>

      <div className="side-search">
        <span className="ico">{ICON.search}</span>
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索任务、论文、译文" />
      </div>

      <div className="side-hometabs">
        <button className={homeMode === 'tasks' ? 'on' : ''} onClick={() => setMode('tasks')}>
          任务流
        </button>
        <button className={homeMode === 'projects' ? 'on' : ''} onClick={() => setMode('projects')}>
          课题
        </button>
        <span className="side-hometabs-count">{stream.total}</span>
      </div>

      <div className="side-scroll">
        {homeMode === 'tasks' ? (
          <>
            <div className="side-group-head">
              <span>进行中</span>
              <button className="side-mini" onClick={(e) => openNewMenu(e, '')} title="新建任务">
                {ICON.plus}
              </button>
            </div>
            <div className="side-stream">
              {stream.activeRuns.length || stream.running.length ? (
                <>
                  {stream.activeRuns.map(renderRun)}
                  {stream.running.map(renderItem)}
                </>
              ) : (
                <div className="side-blank">没有正在跑的任务</div>
              )}
            </div>
            <div className="side-group-head">
              <span>最近任务</span>
              <span className="side-count">{stream.recentRuns.length}</span>
            </div>
            <div className="side-stream">
              {stream.recentRuns.length ? (
                stream.recentRuns.map(renderRun)
              ) : (
                <div className="side-blank">{query.trim() ? '没有匹配的任务' : '还没有完成任务'}</div>
              )}
            </div>
            <div className="side-group-head">
              <span>最近文稿</span>
              <span className="side-count">{stream.recent.length}</span>
            </div>
            <div className="side-stream">
              {stream.recent.length ? (
                stream.recent.map(renderItem)
              ) : (
                <div className="side-blank">{query.trim() ? '没有匹配的论文或译文' : '还没有论文或译文'}</div>
              )}
            </div>
          </>
        ) : (
          <>
        <div className="side-group-head">
          <span>课题</span>
          <button className="side-mini" onClick={() => setNewProj('')} title="新建课题">
            {ICON.plus}
          </button>
        </div>

        {newProj !== null && (
          <div className="side-newproj">
            <input
              className="side-rename"
              autoFocus
              value={newProj}
              placeholder="课题名称（= 一个课题），回车创建"
              onChange={(e) => setNewProj(e.target.value)}
              onBlur={() => setNewProj(null)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  const name = newProj.trim()
                  if (name) props.onCreateProject(name)
                  setNewProj(null)
                }
                if (e.key === 'Escape') setNewProj(null)
              }}
            />
          </div>
        )}

        {groups.map(({ key, project: p, label, list }) => {
          const shut = !searching && Boolean(collapsed[key])
          const isEditing = p && editing?.kind === 'project' && editing.id === p.id
          return (
            <div className="side-group" key={key} data-project-id={key}>
              <div
                className="side-group-row"
                onClick={() => toggleProject(key)}
                onDoubleClick={p ? () => props.onOpenProject(p) : undefined}
                onContextMenu={p ? (e) => {
                  e.preventDefault()
                  setMenu({ kind: 'project', project: p, x: e.clientX, y: e.clientY })
                } : undefined}
                title={p ? p.workspaceDir || '还没绑定工作目录' : key === '__none__' ? '未归属课题的文稿与任务' : '原课题已归档或不在列表中，内容仍可打开'}
              >
                <span className={`side-caret ${shut ? 'shut' : ''}`}>▾</span>
                {p && <span className="side-folder" style={{ color: p.color }}>{ICON.folder}</span>}
                {isEditing ? (
                  <input
                    className="side-rename"
                    autoFocus
                    value={editing.value}
                    onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                    onBlur={submitEdit}
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') submitEdit()
                      if (e.key === 'Escape') setEditing(null)
                    }}
                  />
                ) : (
                  <span className="side-group-name">{label}</span>
                )}
                <span className="side-count">{list.length}</span>
                {p && <button
                  className="side-mini hover-only"
                  title="打开课题首页"
                  onClick={(e) => {
                    e.stopPropagation()
                    props.onOpenProject(p)
                  }}
                >
                  {ICON.open}
                </button>}
                {key !== '__unavailable__' && <button className="side-mini hover-only" title={p ? '在这个课题里新建' : '新建（不归属课题）'} onClick={(e) => openNewMenu(e, p?.id ?? '')}>
                  {ICON.plus}
                </button>}
              </div>
              {!shut && renderContents(list)}
            </div>
          )
        })}

        {unresolvedRuns.length > 0 && (
          <section className="side-group" aria-label="归属待确认的任务">
            <div className="side-group-head"><span>归属待确认的任务</span><span className="side-count">{unresolvedRuns.length}</span></div>
            <div className="side-blank">来源会话未在列表中，暂无法确认课题。</div>
            <div className="side-items">{unresolvedRuns.map(renderRun)}</div>
          </section>
        )}

        {archivedItems.length > 0 && (
          <div className="side-group">
            <div className="side-group-row" onClick={() => toggleProject('__arch__')}>
              <span className={`side-caret ${!searching && collapsed['__arch__'] ? 'shut' : ''}`}>▾</span>
              <span className="side-group-name muted">已归档</span>
              <span className="side-count">{archivedItems.length}</span>
            </div>
            {(searching || !collapsed['__arch__']) && <div className="side-items">{archivedItems.map((it) => it.type === 'task' ? renderTask(it) : renderDocument(it))}</div>}
          </div>
        )}
          </>
        )}
      </div>

      <button className="side-foot-set" onClick={props.onOpenSettings} title="设置（Ctrl+,）">
        <span className="side-foot-gear">⚙</span>
        设置
        <span className="side-foot-kbd">Ctrl+,</span>
      </button>

      {menu && (
        <div
          className="ctx"
          style={{ left: Math.min(menu.x, window.innerWidth - 220), top: Math.min(menu.y, window.innerHeight - 300) }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {menu.kind === 'new' && (
            <>
              <div className="ctx-label">{menu.projectId ? '在这个课题里新建' : '新建'}</div>
              {[
                { key: 'task', label: TYPE_LABEL.task, icon: TYPE_ICON.task, proposal: false },
                { key: 'doc', label: TYPE_LABEL.doc, icon: TYPE_ICON.doc, proposal: false },
                { key: 'paper', label: TYPE_LABEL.paper, icon: TYPE_ICON.paper, proposal: false },
                { key: 'proposal', label: '开题报告', icon: TYPE_ICON.paper, proposal: true }
              ]
                // 记住上次选过的类型并置顶：入口只有一个，但常用项不用每次找
                .sort((a, b) => Number(b.key === lastNew) - Number(a.key === lastNew))
                .map((k) => (
                  <button
                    key={k.key}
                    className="ctx-item"
                    onClick={() => {
                      localStorage.setItem('xueshu.newKind', k.key)
                      setLastNew(k.key)
                      props.onNew(k.proposal ? 'paper' : (k.key as ItemType), menu.projectId, k.proposal ? 'proposal' : undefined)
                      setMenu(null)
                    }}
                  >
                    <span className="ctx-ico">{k.icon}</span>
                    {k.label}
                  </button>
                ))}
            </>
          )}

          {menu.kind === 'item' && (
            <>
              <button
                className="ctx-item"
                onClick={() => {
                  setEditing({ kind: 'item', id: menu.item.id, value: menu.item.title })
                  setMenu(null)
                }}
              >
                重命名
              </button>
              <button
                className="ctx-item"
                onClick={() => {
                  props.onPinItem(menu.item)
                  setMenu(null)
                }}
              >
                {menu.item.pinned ? '取消置顶' : '置顶'}
              </button>
              <button
                className="ctx-item"
                onClick={() => {
                  props.onArchiveItem(menu.item, !menu.item.archived)
                  setMenu(null)
                }}
              >
                {menu.item.archived ? '取消归档' : '归档'}
              </button>
              {projects.filter((p) => !p.archived).length > 0 && (
                <>
                  <div className="ctx-sep" />
                  <div className="ctx-label">移动到课题</div>
                  {projects
                    .filter((p) => !p.archived && p.id !== menu.item.projectId)
                    .map((p) => (
                      <button
                        key={p.id}
                        className="ctx-item"
                        onClick={() => {
                          props.onMoveItem(menu.item, p.id)
                          setMenu(null)
                        }}
                      >
                        <span className="ctx-dot" style={{ background: p.color }} />
                        {p.name}
                      </button>
                    ))}
                  {menu.item.projectId && (
                    <button
                      className="ctx-item"
                      onClick={() => {
                        props.onMoveItem(menu.item, '')
                        setMenu(null)
                      }}
                    >
                      移出课题（未归属课题）
                    </button>
                  )}
                </>
              )}
              <div className="ctx-sep" />
              <button
                className="ctx-item danger"
                onClick={() => {
                  props.onDeleteItem(menu.item)
                  setMenu(null)
                }}
              >
                删除
              </button>
            </>
          )}

          {menu.kind === 'project' && (
            <>
              <button
                className="ctx-item"
                onClick={() => {
                  props.onOpenProject(menu.project)
                  setMenu(null)
                }}
              >
                打开课题
              </button>
              <div className="ctx-sep" />
              <button
                className="ctx-item"
                onClick={() => {
                  setEditing({ kind: 'project', id: menu.project.id, value: menu.project.name })
                  setMenu(null)
                }}
              >
                重命名课题
              </button>
              <button
                className="ctx-item"
                onClick={() => {
                  props.onBindProjectDir(menu.project)
                  setMenu(null)
                }}
              >
                {menu.project.workspaceDir ? '更换工作目录' : '绑定工作目录'}
              </button>
              <button
                className="ctx-item"
                onClick={() => {
                  setMenu({ kind: 'new', projectId: menu.project.id, x: menu.x, y: menu.y })
                }}
              >
                在此新建
              </button>
              <div className="ctx-sep" />
              <button
                className="ctx-item danger"
                onClick={() => {
                  props.onDeleteProject(menu.project)
                  setMenu(null)
                }}
              >
                删除课题（内容保留）
              </button>
            </>
          )}
        </div>
      )}

      <div className="side-grip" onMouseDown={startResize} title="拖动调整宽度" />
    </aside>
  )
}
