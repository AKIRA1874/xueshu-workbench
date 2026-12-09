import { useEffect, useMemo, useState } from 'react'
import type { GlossaryLib } from './types'

export interface GlossaryManagerProps {
  libs: GlossaryLib[]
  projectId?: string
  onLibs: (libs: GlossaryLib[]) => void
  onClose: () => void
  title?: string
}

const PAGE = 20

/** 术语库中心：可以建多个自定义库，逐条增删改；论文与翻译共用同一份数据。 */
export default function GlossaryManager({
  libs,
  projectId,
  onLibs,
  onClose,
  title = '术语库'
}: GlossaryManagerProps): React.JSX.Element {
  const [sid, setSid] = useState('')
  const [q, setQ] = useState('')
  const [page, setPage] = useState(0)
  const [newName, setNewName] = useState('')
  const [creating, setCreating] = useState(false)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [adding, setAdding] = useState({ src: '', dst: '' })
  const selected = libs.find((l) => l.id === sid) ?? libs[0]

  useEffect(() => {
    if (!sid && libs.length) setSid(libs[0].id)
  }, [libs, sid])

  useEffect(() => {
    setPage(0)
    setQ('')
  }, [sid])

  const entries = selected?.entries ?? []
  const filtered = useMemo(() => {
    const key = q.trim().toLowerCase()
    if (!key) return entries
    return entries.filter((e) => `${e.src} ${e.dst}`.toLowerCase().includes(key))
  }, [entries, q])
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE))
  const curPage = Math.min(page, pageCount - 1)
  const rows = filtered.slice(curPage * PAGE, curPage * PAGE + PAGE)
  const editable = Boolean(selected)

  const save = async (next: GlossaryLib): Promise<void> => {
    setBusy(true)
    try {
      const saved = await window.api.saveGlossaryLib(next)
      onLibs(saved)
      setMsg('已保存')
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const patch = (next: Partial<GlossaryLib>): void => {
    if (!selected) return
    void save({ ...selected, ...next, updatedAt: Date.now() })
  }

  const create = async (): Promise<void> => {
    const name = newName.trim()
    if (!name || busy) return
    const lib: GlossaryLib = {
      id: `g-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      name,
      category: '自定义',
      enabled: true,
      entries: [],
      source: 'imported',
      updatedAt: Date.now()
    }
    setBusy(true)
    try {
      const saved = await window.api.saveGlossaryLib(lib)
      onLibs(saved)
      setSid(lib.id)
      setNewName('')
      setCreating(false)
      setMsg(`已建立「${name}」`)
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const importFile = async (): Promise<void> => {
    setBusy(true)
    try {
      const res = await window.api.importGlossaryLib(projectId ?? '')
      if (res.ok && res.libs) {
        onLibs(res.libs)
        if (res.lib?.id) setSid(res.lib.id)
        setMsg(`已导入「${res.lib?.name ?? ''}」${res.lib?.entries.length ?? 0} 条`)
      } else if (res.error) setMsg(res.error)
    } finally {
      setBusy(false)
    }
  }

  const removeLib = async (): Promise<void> => {
    if (!selected || selected.source !== 'imported') return
    if (!confirm(`删除术语库「${selected.name}」？里面的词条会一起删除。`)) return
    setBusy(true)
    try {
      const saved = await window.api.deleteGlossaryLib({ id: selected.id, projectId })
      onLibs(saved)
      setSid('')
      setMsg('已删除')
    } finally {
      setBusy(false)
    }
  }

  const addEntry = async (): Promise<void> => {
    if (!selected) return
    const src = adding.src.trim()
    const dst = adding.dst.trim()
    if (!src || !dst) return
    const next = [...selected.entries, { src, dst }]
    setAdding({ src: '', dst: '' })
    await save({ ...selected, entries: next, updatedAt: Date.now() })
  }

  const patchEntry = async (index: number, field: 'src' | 'dst', value: string): Promise<void> => {
    if (!selected) return
    const next = selected.entries.map((e, i) => (i === index ? { ...e, [field]: value } : e))
    await save({ ...selected, entries: next, updatedAt: Date.now() })
  }

  const removeEntry = async (index: number): Promise<void> => {
    if (!selected) return
    await save({
      ...selected,
      entries: selected.entries.filter((_, i) => i !== index),
      updatedAt: Date.now()
    })
  }

  return (
    <div className="glm-mask" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="glm-modal" role="dialog" aria-label={title}>
        <header className="glm-head">
          <div>
            <b>{title}</b>
            <span>可以建多个自定义库；写论文、翻译都从这些库里取词</span>
          </div>
          <div className="glm-head-acts">
            <button onClick={() => setCreating((v) => !v)} disabled={busy}>
              ＋ 新建术语库
            </button>
            <button onClick={() => void importFile()} disabled={busy}>
              导入文件
            </button>
            <button className="glm-x" onClick={onClose} title="关闭">
              ×
            </button>
          </div>
        </header>

        {creating && (
          <div className="glm-create">
            <input
              autoFocus
              value={newName}
              placeholder="新术语库名称，如 机器学习术语"
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void create()
                if (e.key === 'Escape') setCreating(false)
              }}
            />
            <button onClick={() => void create()} disabled={!newName.trim() || busy}>
              建立
            </button>
            <button onClick={() => setCreating(false)}>取消</button>
          </div>
        )}

        <div className="glm-body">
          <aside className="glm-libs">
            <div className="glm-libs-head">
              <span>全部术语库</span>
              <em>{libs.length}</em>
            </div>
            {libs.length === 0 && <div className="glm-empty">还没有库。点「新建术语库」或导入文件。</div>}
            {libs.map((lib) => (
              <button
                key={lib.id}
                className={`glm-lib ${selected?.id === lib.id ? 'on' : ''}`}
                onClick={() => setSid(lib.id)}
              >
                <span className="glm-lib-name">{lib.name}</span>
                <span className="glm-lib-meta">
                  {lib.source === 'global' ? '全局' : lib.source === 'project' ? '项目' : lib.category || '自定义'}
                  {' · '}
                  {lib.entries.length}
                </span>
                <span className={`glm-dot ${lib.enabled ? 'on' : ''}`} title={lib.enabled ? '参与写作/翻译' : '已停用'} />
              </button>
            ))}
          </aside>

          <main className="glm-main">
            {!selected ? (
              <div className="glm-empty big">左边选一个术语库，或新建一个。</div>
            ) : (
              <>
                <div className="glm-lib-head">
                  <input
                    key={`${selected.id}-name`}
                    className="glm-name"
                    defaultValue={selected.name}
                    disabled={selected.source !== 'imported' || busy}
                    onBlur={(e) => e.target.value.trim() && e.target.value !== selected.name && patch({ name: e.target.value.trim() })}
                    title={selected.source === 'imported' ? '点击改名' : '内置库名称固定'}
                  />
                  <input
                    key={`${selected.id}-cat`}
                    className="glm-cat"
                    defaultValue={selected.category}
                    disabled={selected.source !== 'imported' || busy}
                    onBlur={(e) => e.target.value !== selected.category && patch({ category: e.target.value })}
                    title="分类"
                  />
                  <label className="glm-toggle">
                    <input type="checkbox" checked={selected.enabled} onChange={(e) => patch({ enabled: e.target.checked })} />
                    参与写作 / 翻译
                  </label>
                  {selected.source === 'imported' && (
                    <button className="glm-del" onClick={() => void removeLib()} disabled={busy}>
                      删除库
                    </button>
                  )}
                </div>

                <div className="glm-add">
                  <input
                    value={adding.src}
                    placeholder="原文术语"
                    onChange={(e) => setAdding({ ...adding, src: e.target.value })}
                  />
                  <span>→</span>
                  <input
                    value={adding.dst}
                    placeholder="固定译法"
                    onChange={(e) => setAdding({ ...adding, dst: e.target.value })}
                    onKeyDown={(e) => e.key === 'Enter' && void addEntry()}
                  />
                  <button onClick={() => void addEntry()} disabled={!editable || !adding.src.trim() || !adding.dst.trim()}>
                    添加
                  </button>
                </div>

                <div className="glm-filter">
                  <input
                    value={q}
                    onChange={(e) => {
                      setQ(e.target.value)
                      setPage(0)
                    }}
                    placeholder={`在「${selected.name}」里搜索 ${entries.length} 条`}
                  />
                  <span>
                    {filtered.length ? `${curPage * PAGE + 1}–${Math.min((curPage + 1) * PAGE, filtered.length)} / ${filtered.length}` : '0 条'}
                  </span>
                </div>

                <div className="glm-table">
                  <div className="glm-tr head">
                    <span>原文</span>
                    <span>固定译法</span>
                    <span />
                  </div>
                  {rows.length === 0 && <div className="glm-empty">这个库里还没有词条。</div>}
                  {rows.map((e) => {
                    const index = selected.entries.findIndex((x) => x.src === e.src && x.dst === e.dst)
                    return (
                      <div className="glm-tr" key={`${e.src}-${index}`}>
                        <input
                          defaultValue={e.src}
                          onBlur={(ev) => ev.target.value !== e.src && void patchEntry(index, 'src', ev.target.value)}
                        />
                        <input
                          defaultValue={e.dst}
                          onBlur={(ev) => ev.target.value !== e.dst && void patchEntry(index, 'dst', ev.target.value)}
                        />
                        <button onClick={() => void removeEntry(index)} title="删除这条">
                          ×
                        </button>
                      </div>
                    )
                  })}
                </div>

                {pageCount > 1 && (
                  <div className="glm-pager">
                    <button disabled={curPage <= 0} onClick={() => setPage(curPage - 1)}>
                      上一页
                    </button>
                    <span>
                      {curPage + 1} / {pageCount}
                    </span>
                    <button disabled={curPage >= pageCount - 1} onClick={() => setPage(curPage + 1)}>
                      下一页
                    </button>
                  </div>
                )}
              </>
            )}
          </main>
        </div>

        <footer className="glm-foot">
          <span>{busy ? '保存中…' : msg}</span>
          <span>{selected ? `当前库共 ${selected.entries.length} 条` : ''}</span>
        </footer>
      </div>
    </div>
  )
}
