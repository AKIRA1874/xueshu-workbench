import { Select } from './ui'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AppConfig, ModelRef, Provider, ProviderModel } from './types'

export interface ModelPickerProps {
  cfg: AppConfig
  /** 当前任务实际使用的对话模型；null = 跟随默认 */
  value: ModelRef | null
  /** 生图模式下正在用的生图模型 */
  imageValue?: ModelRef | null
  onPick: (ref: ModelRef) => void
  onPickImage?: (ref: ModelRef) => void
  /** 管理模型：跳到设置里的「供应商与模型」 */
  onManage: () => void
  fallback: ModelRef
  onConfig?: (cfg: AppConfig) => void
  thinking?: AppConfig['runtime']['thinkingLevel']
  onThinking?: (level: AppConfig['runtime']['thinkingLevel']) => void
  /** 工具栏里的小号形态 */
  compact?: boolean
}

interface Row {
  provider: Provider
  model: ProviderModel
  kind: 'chat' | 'image'
}

const LEVELS: { key: AppConfig['runtime']['thinkingLevel']; label: string }[] = [
  { key: 'off', label: '关' },
  { key: 'low', label: '低' },
  { key: 'medium', label: '中' },
  { key: 'high', label: '高' }
]

function dotOf(p: Provider): string {
  if (!p.enabled) return 'off'
  if (p.lastCheck?.ok) return 'ok'
  if (p.lastCheck && !p.lastCheck.ok) return 'err'
  return p.apiKey || p.apiFormat === 'ollama' ? 'new' : 'off'
}

/** 自动选择规则：配置顺序里第一个启用的供应商 + 第一个启用的对话模型 */
export function autoModelOf(cfg: AppConfig): { provider: Provider; model: ProviderModel } | null {
  for (const p of cfg.providers ?? []) {
    if (!p.enabled) continue
    const m = (p.models ?? []).find((x) => x.enabled && (x.kind ?? 'chat') === 'chat')
    if (m) return { provider: p, model: m }
  }
  return null
}

function findRef(cfg: AppConfig, ref: ModelRef | null | undefined): { provider: Provider; model: ProviderModel } | null {
  if (!ref?.providerId || !ref?.modelId) return null
  const provider = cfg.providers.find((p) => p.id === ref.providerId)
  const model = provider?.models.find((m) => m.id === ref.modelId)
  return provider && model ? { provider, model } : null
}

/**
 * 唯一的模型选择器：供应商分组 → 模型名。
 * 这里只回答「用哪个模型」，上下文窗口、能力、id 等元信息一律不进来（它们在设置页）。
 */
export default function ModelPicker(props: ModelPickerProps): React.JSX.Element {
  const { cfg, value, imageValue, onPick, onPickImage, onManage, fallback, compact } = props
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [hi, setHi] = useState(0)
  const [box, setBox] = useState<{ left: number; top: number; maxH: number } | null>(null)
  const btnRef = useRef<HTMLButtonElement | null>(null)
  const popRef = useRef<HTMLDivElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)

  const img = findRef(cfg, imageValue)
  const picked = findRef(cfg, value)
  const fb = findRef(cfg, fallback)
  const auto = autoModelOf(cfg)
  // 既没显式选、默认槽也是空 → 自动。界面上必须说清楚现在用的是谁。
  const shown = img ?? picked ?? fb ?? auto
  const isAuto = !img && !picked && !fb && Boolean(auto)

  const key = q.trim().toLowerCase()
  const match = (m: ProviderModel): boolean =>
    !key || m.id.toLowerCase().includes(key) || (m.label ?? '').toLowerCase().includes(key)

  /** 按供应商分组；组内只列模型名 */
  const groups = useMemo(() => {
    return (cfg.providers ?? [])
      .filter((p) => p.enabled)
      .map((p) => {
        const all = (p.models ?? []).filter(
          (m) => m.enabled && ((m.kind ?? 'chat') === 'chat' || (imageValue && m.kind === 'image')) && match(m)
        )
        const rows: Row[] = [
          ...all.filter((m) => (m.kind ?? 'chat') === 'chat').map((m) => ({ provider: p, model: m, kind: 'chat' as const })),
          ...all.filter((m) => m.kind === 'image').map((m) => ({ provider: p, model: m, kind: 'image' as const }))
        ]
        return { provider: p, rows }
      })
      .filter((g) => g.rows.length > 0)
  }, [cfg.providers, key, imageValue])

  const rows: Row[] = useMemo(() => groups.flatMap((g) => g.rows), [groups])

  const measure = useCallback(() => {
    const b = btnRef.current?.getBoundingClientRect()
    if (!b) return
    const margin = 12
    const width = 300
    const below = window.innerHeight - b.bottom - margin - 6
    const above = b.top - margin - 6
    const up = below < 260 && above > below
    const maxH = Math.max(180, Math.min(420, up ? above : below))
    setBox({
      left: Math.max(margin, Math.min(b.right - width, window.innerWidth - width - margin)),
      top: Math.max(margin, up ? b.top - 6 - maxH : b.bottom + 6),
      maxH
    })
  }, [])

  useEffect(() => {
    if (!open) return
    setQ('')
    setHi(0)
    measure()
    setTimeout(() => searchRef.current?.focus(), 30)
    const onDoc = (e: MouseEvent): void => {
      const t = e.target as Node
      if (btnRef.current?.contains(t) || popRef.current?.contains(t)) return
      setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    window.addEventListener('resize', measure)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      window.removeEventListener('resize', measure)
    }
  }, [open, measure])

  const apply = (row: Row): void => {
    if (row.kind === 'image') onPickImage?.({ providerId: row.provider.id, modelId: row.model.id })
    else onPick({ providerId: row.provider.id, modelId: row.model.id })
    setOpen(false)
  }

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      setOpen(false)
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setHi((v) => Math.min(rows.length - 1, v + 1))
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      setHi((v) => Math.max(0, v - 1))
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      const row = rows[hi]
      if (row) apply(row)
    }
  }

  const label = shown ? shown.model.label || shown.model.id : '选择模型'
  let cursor = 0

  return (
    <div className={`mp${compact ? ' mp-compact' : ''}`}>
      <button
        ref={btnRef}
        className={`mp-btn ${open ? 'on' : ''} ${img ? 'img' : ''}`}
        onClick={() => setOpen((v) => !v)}
        title={
          img
            ? `生图：${img.provider.name} / ${img.model.id}`
            : shown
              ? `${isAuto ? '自动：' : ''}${shown.provider.name} / ${shown.model.id}`
              : '还没有可用模型'
        }
      >
        <span className={`mp-dot ${shown ? dotOf(shown.provider) : 'off'}`} />
        {isAuto && <span className="mp-kind">自动</span>}
        {img && <span className="mp-kind">生图</span>}
        <span className="mp-name">{label}</span>
        <span className="mp-caret">▾</span>
      </button>

      {open &&
        box &&
        createPortal(
          <div className="mp-pop" ref={popRef} onKeyDown={onKeyDown} style={{ left: box.left, top: box.top, height: box.maxH }}>
            <div className="mp-search">
              <input
                ref={searchRef}
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="搜索模型"
                onKeyDown={(e) => {
                  if (e.key === '/') e.preventDefault()
                }}
              />
            </div>

            <div className="mp-list">
              {rows.length === 0 && <div className="mp-empty">没有可用模型</div>}
              {groups.map((g) => (
                <div className="mp-group" key={g.provider.id}>
                  <div className="mp-sec">
                    <span className={`mp-dot ${dotOf(g.provider)}`} />
                    <span className="mp-sec-name">{g.provider.name}</span>
                  </div>
                  {g.rows.map((row) => {
                    const i = cursor++
                    const on = img
                      ? img.provider.id === row.provider.id && img.model.id === row.model.id
                      : picked?.provider.id === row.provider.id && picked.model.id === row.model.id
                    return (
                      <button
                        key={`${row.kind}:${row.provider.id}/${row.model.id}`}
                        className={`mp-item ${i === hi ? 'hi' : ''} ${on ? 'on' : ''}`}
                        onMouseEnter={() => setHi(i)}
                        onClick={() => apply(row)}
                      >
                        <span className="mp-item-name">{row.model.label || row.model.id}</span>
                        {on && <span className="mp-tick">✓</span>}
                      </button>
                    )
                  })}
                </div>
              ))}
            </div>

            <div className="mp-foot2">
              <button onClick={onManage}>配置供应商与模型</button>
            </div>
          </div>,
          document.body
        )}

      {/* 思考档只对支持推理的模型出现；和选哪个模型是两件事，放在按钮右侧 */}
      {!img && shown?.model.reasoning && props.onThinking && (
        <Select
          className="mp-think"
          title="本任务的思考强度"
          value={props.thinking ?? cfg.defaults.chat.thinking ?? 'off'}
          onChange={(e) => props.onThinking?.(e.target.value as AppConfig['runtime']['thinkingLevel'])}
        >
          {LEVELS.map((l) => (
            <option key={l.key} value={l.key}>
              思考·{l.label}
            </option>
          ))}
        </Select>
      )}
    </div>
  )
}


