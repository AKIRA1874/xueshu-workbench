import { useEffect, useMemo, useState } from 'react'
import { Select } from './ui'
import type { GlossaryLib, GlossaryUse } from './types'

export type GlossaryItem = { src: string; dst: string }
export type GlossaryLayer = 'project' | 'global' | 'doc'

const LAYER_LABEL: Record<GlossaryLayer, string> = { project: '项目', global: '全局', doc: '文档' }

export interface GlossaryPanelProps {
  tab: GlossaryLayer
  onTab: (t: GlossaryLayer) => void
  layers: Record<GlossaryLayer, GlossaryItem[]>
  libs: GlossaryLib[]
  use: GlossaryUse
  onUse: (next: GlossaryUse) => void
  onLibs: (next: GlossaryLib[]) => void
  projectId: string
  conflicts: { key: string; src: string; dst: string; hits: { layer: string; dst: string }[] }[]
  onSave: (layer: GlossaryLayer, next: GlossaryItem[]) => void
  onClose: () => void
  onManage: () => void
  text: string
  target: string
  getSelection: () => string
}

/** 本文术语面板：管理候选、筛选分页与库操作；文档与共享术语仍由父视图持有。 */
export default function GlossaryPanel(props: GlossaryPanelProps): React.JSX.Element {
  const [src, setSrc] = useState('')
  const [dst, setDst] = useState('')
  const [picking, setPicking] = useState(false)
  const [pickProg, setPickProg] = useState({ done: 0, total: 0 })
  const [cands, setCands] = useState<{ src: string; dst: string; count: number }[]>([])
  const [picked, setPicked] = useState<Record<string, boolean>>({})
  const [hint, setHint] = useState('')
  const [libsOpen, setLibsOpen] = useState(true)
  const [importing, setImporting] = useState(false)
  /** 术语可能上千条：只渲染当前页，不在正文上方铺满 */
  const [termQ, setTermQ] = useState('')
  const [termPage, setTermPage] = useState(0)
  const PAGE = 20
  const { tab, onTab, layers, libs, use, onUse, onLibs, projectId, conflicts, onSave, onClose, onManage, text, target, getSelection } = props
  const items = layers[tab] ?? []
  const filteredItems = useMemo(() => {
    const q = termQ.trim().toLowerCase()
    if (!q) return items
    return items.filter((g) => `${g.src} ${g.dst}`.toLowerCase().includes(q))
  }, [items, termQ])
  const pageCount = Math.max(1, Math.ceil(filteredItems.length / PAGE))
  const page = Math.min(termPage, pageCount - 1)
  const pageItems = filteredItems.slice(page * PAGE, page * PAGE + PAGE)
  const conflictOf = (s: string): (typeof conflicts)[number] | undefined =>
    conflicts.find((c) => c.key === s.trim().toLowerCase())

  useEffect(() => {
    return window.api.onGlossaryProgress((p) => setPickProg({ done: p.done, total: p.total }))
  }, [])

  useEffect(() => {
    setTermPage(0)
  }, [tab])

  const extract = async (): Promise<void> => {
    if (picking) return
    const selected = getSelection()
    const scoped = selected.length >= 20
    const source = scoped ? selected : text
    if (!source.trim()) {
      setHint('先导入或粘贴原文，或者选中要抽取的段落。')
      return
    }
    setPicking(true)
    setHint(scoped ? `按选中片段抽取（${selected.length} 字）` : '')
    setPickProg({ done: 0, total: 0 })
    setCands([])
    setPicked({})
    try {
      const res = await window.api.suggestGlossary({ text: source, target })
      if (!res.ok) {
        setHint(res.error || '抽取失败')
      } else if (res.items.length === 0) {
        setHint('这段原文没有挑出需要固定的术语，可以直接手动添加。')
      } else {
        const all: Record<string, boolean> = {}
        for (const c of res.items) all[c.src] = true
        setCands(res.items)
        setPicked(all)
        setHint(`${scoped ? '选中片段' : '全文'}抽到 ${res.items.length} 条候选，取消勾选不需要的再点加入。`)
      }
    } catch (err) {
      setHint(err instanceof Error ? err.message : String(err))
    }
    setPicking(false)
    setPickProg({ done: 0, total: 0 })
  }

  const addPicked = (): void => {
    const incoming = cands.filter((c) => picked[c.src])
    const have = new Set(items.map((g) => g.src.trim().toLowerCase()))
    const merged = [...items, ...incoming.filter((c) => !have.has(c.src.trim().toLowerCase()))]
    onSave(tab, merged.map((g) => ({ src: g.src, dst: g.dst })))
    setCands([])
    setPicked({})
    setHint(`已加入 ${incoming.length} 条到「${LAYER_LABEL[tab]}」层`)
  }

  /** 冲突裁决：以某一层为准 —— 只保留这一层的译法，其余层删掉同名条目 */
  const resolve = (row: (typeof conflicts)[number], layer: GlossaryLayer): void => {
    const chosen = row.hits.find((h) => h.layer === layer)?.dst ?? row.dst
    const drop = (list: GlossaryItem[]): GlossaryItem[] =>
      list.filter((g) => g.src.trim().toLowerCase() !== row.key)
    const keep = (l: GlossaryLayer): GlossaryItem[] =>
      l === layer ? [...drop(layers[l]), { src: row.src, dst: chosen }] : drop(layers[l])
    onSave('project', keep('project'))
    onSave('global', keep('global'))
    onSave('doc', keep('doc'))
    setHint(`「${row.src}」已统一为「${chosen}」（${LAYER_LABEL[layer]}层）`)
  }

  return (
    <div className="tr-gloss">
      <div className="tr-gloss-head">
        <div className="tr-gloss-tabs">
          {(['project', 'global', 'doc'] as GlossaryLayer[]).map((l) => (
            <button key={l} className={tab === l ? 'on' : ''} onClick={() => onTab(l)}>
              {LAYER_LABEL[l]} {layers[l]?.length ? `· ${layers[l].length}` : ''}
            </button>
          ))}
        </div>
        <div className="tr-gloss-head-acts">
          <button
            className="tr-pill sm"
            disabled={picking || !text.trim()}
            title={text.trim() ? '让模型从原文里挑术语；选中一段就只抽这一段' : '先导入或粘贴原文'}
            onClick={() => void extract()}
          >
            {picking ? (pickProg.total > 1 ? `抽取中 ${pickProg.done}/${pickProg.total}` : '抽取中…') : '从原文抽取'}
          </button>
          <button className="tr-pill sm" onClick={onManage} title="新建/重命名多个自定义术语库，逐条编辑词条">
            管理术语库
          </button>
          <button className="tr-pill sm" onClick={onClose}>
            收起
          </button>
        </div>
      </div>
      <div className="tr-libs">
        <div className="tr-libs-head">
          <button className="tr-libs-toggle" onClick={() => setLibsOpen((v) => !v)}>
            {libsOpen ? '▾' : '▸'} 术语库
          </button>
          <Select
            className="tr-libs-mode"
            value={use.mode}
            onChange={(e) => {
              const mode = e.target.value as GlossaryUse['mode']
              const canPick = libs.filter((l) => l.source === 'imported' && l.enabled).map((l) => l.id)
              onUse({ mode, libIds: mode === 'selected' && !(use.libIds ?? []).length ? canPick : use.libIds })
            }}
            title="本译文用哪些术语库；不影响其他论文/译文"
          >
            <option value="all">全部启用</option>
            <option value="selected">仅勾选</option>
            <option value="off">本译文不用</option>
          </Select>
          <button
            className="tr-pill sm"
            disabled={importing}
            onClick={async () => {
              setImporting(true)
              const res = await window.api.importGlossaryLib(projectId)
              setImporting(false)
              if (res.ok && res.libs) {
                onLibs(res.libs)
                setHint(`已导入「${res.lib?.name ?? ''}」${res.lib?.entries.length ?? 0} 条`)
              } else if (res.error) setHint(res.error)
            }}
          >
            {importing ? '导入中…' : '导入文件'}
          </button>
        </div>
        {libsOpen && (
          <div className="tr-lib-list">
            {libs.length === 0 && <div className="tr-lib-empty">还没有术语库。支持 TBX / TMX / CSV / TSV / XLSX / JSON。</div>}
            {libs.map((lib) => {
              const picked = use.mode === 'selected' ? (use.libIds ?? []).includes(lib.id) : true
              const imported = lib.source === 'imported'
              return (
                <div className={`tr-lib ${lib.enabled ? '' : 'offnd'} ${picked && use.mode === 'selected' ? 'picked' : ''}`} key={lib.id}>
                  <label
                    className="tr-lib-check"
                    title={imported ? (use.mode === 'selected' ? '本译文是否使用这个库' : '库总开关') : '基础术语库，选项里只在「本译文不用」时停用'}
                  >
                    <input
                      type="checkbox"
                      disabled={!imported}
                      checked={imported ? (use.mode === 'selected' ? picked : lib.enabled) : true}
                      onChange={async () => {
                        if (use.mode === 'selected') {
                          const ids = new Set(use.libIds ?? [])
                          if (ids.has(lib.id)) ids.delete(lib.id)
                          else ids.add(lib.id)
                          onUse({ mode: 'selected', libIds: [...ids] })
                          return
                        }
                        const next = libs.map((x) => (x.id === lib.id ? { ...x, enabled: !x.enabled } : x))
                        onLibs(next)
                        if (imported) onLibs(await window.api.saveGlossaryLib(next.find((x) => x.id === lib.id)!))
                      }}
                    />
                  </label>
                  <span className="tr-lib-name" title={lib.origin || lib.name}>
                    {lib.name}
                  </span>
                  {imported ? (
                    <input
                      className="tr-lib-cat"
                      value={lib.category}
                      title="自定义分类"
                      onChange={(e) => onLibs(libs.map((x) => (x.id === lib.id ? { ...x, category: e.target.value } : x)))}
                      onBlur={() => void window.api.saveGlossaryLib(libs.find((x) => x.id === lib.id)!)}
                    />
                  ) : (
                    <span className="tr-lib-cat-ro">{lib.category}</span>
                  )}
                  <span className="tr-lib-n">{lib.entries.length}</span>
                  {imported && (
                    <button
                      className="tr-lib-del"
                      title="删除这个术语库（不影响全局/项目术语）"
                      onClick={async () => {
                        if (!confirm(`删除术语库「${lib.name}」？`)) return
                        onLibs(await window.api.deleteGlossaryLib({ id: lib.id, projectId }))
                      }}
                    >
                      ×
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      <div className="tr-gloss-order">
        生效顺序：项目 → 全局 → 文档，同一术语以靠前的层为准
        {conflicts.length > 0 && <b className="bad"> · {conflicts.length} 条冲突</b>}
      </div>

      {conflicts.length > 0 && (
        <div className="tr-conf-list">
          {conflicts.map((c) => (
            <div className="tr-conf" key={c.key}>
              <span className="tr-conf-src">{c.src}</span>
              <div className="tr-conf-hits">
                {c.hits.map((h) => {
                  const known = h.layer === 'project' || h.layer === 'global' || h.layer === 'doc'
                  const label = known ? LAYER_LABEL[h.layer as GlossaryLayer] : h.layer
                  return known ? (
                    <button key={h.layer} className="tr-conf-hit" onClick={() => resolve(c, h.layer as GlossaryLayer)} title="以这层为准">
                      <em>{label}</em>
                      {h.dst}
                    </button>
                  ) : (
                    <span key={h.layer} className="tr-conf-hit ro" title="导入术语库里的译法">
                      <em>{label}</em>
                      {h.dst}
                    </span>
                  )
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      {hint && <div className="tr-gloss-hint">{hint}</div>}
      {cands.length > 0 && (
        <div className="tr-gloss-cands">
          <div className="tr-cands-bar">
            <span>候选 {cands.length} 条</span>
            <button
              className="tr-pill sm"
              onClick={() => {
                const all: Record<string, boolean> = {}
                const anyOff = cands.some((c) => !picked[c.src])
                for (const c of cands) all[c.src] = anyOff
                setPicked(all)
              }}
            >
              {cands.some((c) => !picked[c.src]) ? '全选' : '全不选'}
            </button>
            <button
              className="tr-pill sm"
              onClick={() => {
                setCands([])
                setPicked({})
              }}
            >
              取消
            </button>
            <button className="tr-go sm" disabled={!Object.values(picked).some(Boolean)} onClick={addPicked}>
              加入「{LAYER_LABEL[tab]}」层
            </button>
          </div>
          <div className="tr-cands-list">
            {cands.map((c) => (
              <label className="tr-cand" key={c.src}>
                <input
                  type="checkbox"
                  checked={!!picked[c.src]}
                  onChange={(e) => setPicked({ ...picked, [c.src]: e.target.checked })}
                />
                <span className="tr-cand-src">{c.src}</span>
                <span className="tr-cand-arrow">→</span>
                <span className="tr-cand-dst">{c.dst}</span>
                <span className="tr-cand-count">{c.count > 0 ? `出现 ${c.count} 次` : '原文未见'}</span>
              </label>
            ))}
          </div>
        </div>
      )}

      <div className="tr-gloss-add">
        <input placeholder="原文术语，如 transformer" value={src} onChange={(e) => setSrc(e.target.value)} />
        <input placeholder="固定译法，如 变换器" value={dst} onChange={(e) => setDst(e.target.value)} />
        <button
          className="tr-go sm"
          disabled={!src.trim() || !dst.trim()}
          onClick={() => {
            onSave(tab, [...items, { src: src.trim(), dst: dst.trim() }])
            setSrc('')
            setDst('')
          }}
        >
          加到{LAYER_LABEL[tab]}层
        </button>
      </div>

      <div className="tr-gloss-filter">
        <input
          value={termQ}
          onChange={(e) => {
            setTermQ(e.target.value)
            setTermPage(0)
          }}
          placeholder={`在「${LAYER_LABEL[tab]}」层搜索 ${items.length} 条术语…`}
        />
        <span>
          {filteredItems.length ? `${page * PAGE + 1}–${Math.min((page + 1) * PAGE, filteredItems.length)} / ${filteredItems.length}` : '0 条'}
        </span>
      </div>
      <div className="tr-gloss-list">
        {filteredItems.length === 0 && (
          <span className="tr-gloss-none">{termQ.trim() ? '没有匹配的术语。' : '这一层还没有术语。'}</span>
        )}
        {pageItems.map((g) => {
          const realIndex = items.findIndex((x) => x.src === g.src && x.dst === g.dst)
          const c = conflictOf(g.src)
          return (
            <div className={`tr-gloss-row ${c ? 'conf' : ''}`} key={`${g.src}-${realIndex}`} title={c ? '同一术语在别层有不同译法' : ''}>
              <span className="tr-gloss-src">{g.src}</span>
              <span className="tr-gloss-arrow">→</span>
              <span className="tr-gloss-dst">{g.dst}</span>
              {c && <em>冲突</em>}
              <button
                onClick={() => onSave(tab, items.filter((_, k) => k !== realIndex))}
                title="删除这条术语"
              >
                ×
              </button>
            </div>
          )
        })}
      </div>
      {pageCount > 1 && (
        <div className="tr-gloss-pager">
          <button className="tr-pill sm" disabled={page <= 0} onClick={() => setTermPage(page - 1)}>
            上一页
          </button>
          <span>{page + 1} / {pageCount}</span>
          <button className="tr-pill sm" disabled={page >= pageCount - 1} onClick={() => setTermPage(page + 1)}>
            下一页
          </button>
        </div>
      )}
    </div>
  )
}
