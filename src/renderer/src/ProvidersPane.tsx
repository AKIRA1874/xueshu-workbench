import { Select } from './ui'
import { useMemo, useRef, useState } from 'react'
import type { AppConfig, Provider, ProviderModel } from './types'
import { PRESETS, fmtContext } from '../../shared/modelCatalog'

export interface ProvidersPaneProps {
  cfg: AppConfig
  onChange: (next: AppConfig) => void
  /** 失焦/回车立即落盘，不等 700ms 自动保存 */
  onCommit?: () => void | Promise<unknown>
}

const FORMATS: { key: Provider['apiFormat']; label: string; hint: string }[] = [
  { key: 'openai', label: 'OpenAI 兼容', hint: '/chat/completions' },
  { key: 'anthropic', label: 'Anthropic Messages', hint: '/messages' },
  { key: 'ollama', label: 'Ollama 本机', hint: '/api/chat' }
]

let seq = 0
function newId(): string {
  seq += 1
  return `pv-${Date.now().toString(36)}-${seq}`
}

/** 把拉取到的模型并进已有列表：老模型保留用户改过的设置，只补新增的。
 *  refresh=true 时顺带用接口字段刷新老模型的能力（手改过的、以及接口没给能力字段的都不动）。 */
function mergeModels(existing: ProviderModel[], fetched: ProviderModel[], refresh = false): ProviderModel[] {
  const ids = new Map(existing.map((m) => [m.id, m]))
  const idx = new Map(existing.map((m, i) => [m.id, i]))
  const out = existing.map((m) => ({ ...m }))
  for (const f of fetched) {
    if (ids.has(f.id)) {
      if (!refresh || f.capsSource !== 'api') continue
      const i = idx.get(f.id)
      if (i === undefined) continue
      const cur = out[i]
      if (cur.capsSource === 'manual') continue
      out[i] = {
        ...cur,
        contextWindow: f.contextWindow || cur.contextWindow,
        maxOutput: f.maxOutput || cur.maxOutput,
        vision: f.vision,
        tools: f.tools,
        reasoning: f.reasoning,
        capsSource: 'api'
      }
      continue
    }
    out.push({ ...f, enabled: true, source: 'fetched', addedAt: Date.now() })
  }
  return out
}

export default function ProvidersPane({ cfg, onChange, onCommit }: ProvidersPaneProps): React.JSX.Element {
  const providers = cfg.providers
  const [activeId, setActiveId] = useState(providers[0]?.id ?? '')
  const [adding, setAdding] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const [busy, setBusy] = useState('')
  const pingRunRef = useRef(0)
  const [msg, setMsg] = useState<{ ok: boolean; text: string; hint?: string } | null>(null)
  /** 正在改上下文窗口的模型 id */
  const [ctxEdit, setCtxEdit] = useState<string | null>(null)
  /** 手动新增一个接口没返回的模型 id */
  const [newModelId, setNewModelId] = useState('')

  const current = useMemo(() => providers.find((p) => p.id === activeId) ?? providers[0], [providers, activeId])

  const patchProvider = (id: string, patch: Partial<Provider>): void => {
    onChange({
      ...cfg,
      providers: cfg.providers.map((p) => (p.id === id ? { ...p, ...patch } : p))
    })
  }

  /** 接口没返回、但自己知道模型 id：允许手动补一个，所有模块立刻可选 */
  const addCustomModel = (): void => {
    if (!current) return
    const id = newModelId.trim()
    if (!id) return
    if (current.models.some((m) => m.id === id)) {
      setMsg({ ok: false, text: `模型 ${id} 已在列表里` })
      return
    }
    patchProvider(current.id, {
      models: [
        ...current.models,
        {
          id,
          label: id,
          kind: 'chat',
          enabled: true,
          source: 'manual',
          addedAt: Date.now(),
          contextWindow: 0,
          maxOutput: 0,
          vision: false,
          tools: true,
          reasoning: false,
          reasoningDialect: 'none',
          capsSource: 'manual'
        }
      ]
    })
    setNewModelId('')
    setMsg({ ok: true, text: `已添加 ${id}，现在可以在任意模块的模型下拉里选它` })
  }

  /** 改单个模型的用途：对话 / 生图 / 视频 */
  const patchModelKind = (providerId: string, modelId: string, kind: 'chat' | 'image' | 'video'): void => {
    onChange({
      ...cfg,
      providers: cfg.providers.map((p) =>
        p.id === providerId
          ? { ...p, models: p.models.map((m) => (m.id === modelId ? { ...m, kind, capsSource: 'manual' as const } : m)) }
          : p
      )
    })
  }

  /** 自定义上下文窗口（传 undefined 恢复自动推断） */
  const patchContext = (providerId: string, modelId: string, contextWindow?: number): void => {
    onChange({
      ...cfg,
      providers: cfg.providers.map((p) =>
        p.id === providerId
          ? { ...p, models: p.models.map((m) => (m.id === modelId ? { ...m, contextWindow: contextWindow ?? m.contextWindow, capsSource: contextWindow ? 'manual' : 'inferred', source: contextWindow ? 'manual' : 'fetched' } : m)) }
          : p
      )
    })
  }

  const addProvider = (presetKey: string): void => {
    const preset = PRESETS.find((x) => x.key === presetKey) ?? PRESETS[0]
    const id = newId()
    const dup = providers.filter((p) => p.baseUrl === preset.baseUrl && preset.baseUrl).length
    const provider: Provider = {
      id,
      name: dup > 0 ? `${preset.name} ${dup + 1}` : preset.name,
      baseUrl: preset.baseUrl,
      apiFormat: preset.apiFormat,
      apiKey: '',
      enabled: true,
      models: []
    }
    onChange({ ...cfg, providers: [...cfg.providers, provider] })
    setActiveId(id)
    setAdding(false)
    setMsg(null)
  }

  const removeProvider = (id: string): void => {
    const left = cfg.providers.filter((p) => p.id !== id)
    // 删除不受限制：被引用就把引用降级成「自动」，绝不用「还被引用」拦住用户
    const blank = (slot: { providerId: string; modelId: string }) =>
      slot.providerId === id ? { ...slot, providerId: '', modelId: '' } : slot
    onChange({
      ...cfg,
      providers: left,
      activeModel: cfg.activeModel.providerId === id ? { providerId: '', modelId: '' } : cfg.activeModel,
      defaults: {
        chat: blank(cfg.defaults.chat),
        translate: blank(cfg.defaults.translate),
        paper: blank(cfg.defaults.paper),
        vision: blank(cfg.defaults.vision)
      }
    })
    setActiveId(left[0]?.id ?? '')
    setMsg(null)
  }

  const pull = async (refresh = false): Promise<void> => {
    if (!current) return
    setBusy(refresh ? 'reid' : 'pull')
    setMsg(null)
    const res = await window.api.fetchProviderModels(current)
    setBusy('')
    if (!res.ok) {
      setMsg({ ok: false, text: res.error ?? '拉取失败', hint: res.hint })
      return
    }
    const merged = mergeModels(current.models, res.models, refresh)
    const added = merged.length - current.models.length
    const changed = refresh ? merged.filter((m, i) => m.contextWindow !== current.models[i]?.contextWindow || m.vision !== current.models[i]?.vision).length : 0
    patchProvider(current.id, { models: merged })
    setMsg({
      ok: true,
      text: refresh
        ? `重新识别完成：接口返回 ${res.models.length} 个模型${added > 0 ? `，新增 ${added} 个` : ''}${changed ? `，更新 ${changed} 个能力` : '，能力值没有变化'}${res.models.some((m) => m.capsSource === 'api') ? '' : '（该端点未提供能力字段，仍按名称推断）'}`
        : `拿到 ${res.models.length} 个模型${added > 0 ? `，新增 ${added} 个` : '，没有新增'}`
    })
  }

  const ping = async (model: ProviderModel): Promise<void> => {
    if (!current || busy) return
    const run = ++pingRunRef.current
    setBusy(model.id)
    setMsg(null)
    try {
      const res = await window.api.testProviderModel({ provider: current, modelId: model.id })
      const reason = res.message || res.error || '未知原因'
      if (res.ok) {
        patchProvider(current.id, {
          lastCheck: { at: Date.now(), ok: true, ms: res.ms, message: res.message || '流式文本验证通过' }
        })
        setMsg({ ok: true, text: `${model.id} 流式文本验证通过 · ${res.ms}ms` })
      } else {
        patchProvider(current.id, { lastCheck: { at: Date.now(), ok: false, ms: res.ms, message: reason } })
        setMsg({ ok: false, text: `${model.id} 流式文本验证失败`, hint: reason })
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      const text = reason || '未知原因'
      patchProvider(current.id, { lastCheck: { at: Date.now(), ok: false, ms: 0, message: text } })
      setMsg({ ok: false, text: `${model.id} 流式文本验证失败`, hint: text })
    } finally {
      if (pingRunRef.current === run) setBusy('')
    }
  }

  const toggleModel = (modelId: string): void => {
    if (!current) return
    patchProvider(current.id, {
      models: current.models.map((m) => (m.id === modelId ? { ...m, enabled: !m.enabled } : m))
    })
  }

  const dropModel = (modelId: string): void => {
    if (!current) return
    const providerId = current.id
    const hit = (ref?: { providerId: string; modelId: string } | null): boolean =>
      Boolean(ref && ref.providerId === providerId && ref.modelId === modelId)
    // 删模型也不受限制：指向它的引用一律降级成「自动」，绝不留悬空引用、也不偷偷换成别的模型
    onChange({
      ...cfg,
      providers: cfg.providers.map((p) =>
        p.id === providerId ? { ...p, models: p.models.filter((m) => m.id !== modelId) } : p
      ),
      activeModel: hit(cfg.activeModel) ? { providerId: '', modelId: '' } : cfg.activeModel,
      defaults: {
        chat: hit(cfg.defaults.chat) ? { ...cfg.defaults.chat, providerId: '', modelId: '' } : cfg.defaults.chat,
        translate: hit(cfg.defaults.translate)
          ? { ...cfg.defaults.translate, providerId: '', modelId: '' }
          : cfg.defaults.translate,
        paper: hit(cfg.defaults.paper) ? { ...cfg.defaults.paper, providerId: '', modelId: '' } : cfg.defaults.paper,
        vision: hit(cfg.defaults.vision) ? { ...cfg.defaults.vision, providerId: '', modelId: '' } : cfg.defaults.vision
      }
    })
  }

  const dotOf = (p: Provider): string => {
    if (!p.enabled) return 'off'
    if (p.lastCheck?.ok) return 'ok'
    if (p.lastCheck && !p.lastCheck.ok) return 'err'
    return p.apiKey || p.apiFormat === 'ollama' ? 'new' : 'off'
  }

  return (
    <div className="pv-wrap">
      <aside className="pv-list">
        <div className="pv-list-head">
          <span>供应商</span>
          <button className="pv-add" onClick={() => setAdding((v) => !v)} title="添加供应商">
            +
          </button>
        </div>
        {adding && (
          <div className="pv-presets">
            {PRESETS.map((p) => (
              <button key={p.key} className="pv-preset" onClick={() => addProvider(p.key)}>
                <span className="menu-title">{p.name}</span>
                <span className="menu-desc">{p.hint}</span>
              </button>
            ))}
          </div>
        )}
        <div className="pv-items">
          {providers.map((p) => (
            <button
              key={p.id}
              className={`pv-item ${current?.id === p.id ? 'on' : ''}`}
              onClick={() => {
                setActiveId(p.id)
                setMsg(null)
              }}
            >
              <span className={`pv-dot ${dotOf(p)}`} />
              <span className="pv-item-main">
                <span className="pv-item-name">{p.name || '未命名供应商'}</span>
                <span className="pv-item-sub">
                  {p.models.filter((m) => m.enabled).length} 个启用 / {p.models.length} 个已知
                </span>
              </span>
              {p.apiFormat !== 'openai' && <span className="pv-tag">{p.apiFormat === 'anthropic' ? 'MSG' : 'OLL'}</span>}
            </button>
          ))}
          {providers.length === 0 && <div className="pv-empty">还没有供应商，点右上角 + 从预设开始</div>}
        </div>
      </aside>

      <section className="pv-detail">
        {!current && (
          <div className="pv-blank">
            <p>一个供应商 = 一个端点 + 一把 Key + 一组模型。</p>
            <p>先把 Key 贴进来，再「拉取模型」，之后对话里就能按供应商选模型了。</p>
          </div>
        )}
        {current && (
          <>
            <div className="set-row">
              <div className="set-row-head">
                <div className="set-label">名称</div>
                <div className="set-hint">只用于你自己分辨，比如「实验室内网」</div>
              </div>
              <div className="set-control">
                <input value={current.name} onChange={(e) => patchProvider(current.id, { name: e.target.value })} />
              </div>
            </div>

            <div className="set-row">
              <div className="set-row-head">
                <div className="set-label">Base URL</div>
                <div className="set-hint">填到域名即可，会自动补 /v1（Ollama 除外）</div>
              </div>
              <div className="set-control">
                <input
                  value={current.baseUrl}
                  placeholder="https://api.deepseek.com/v1"
                  onChange={(e) => patchProvider(current.id, { baseUrl: e.target.value.trim() })}
                />
              </div>
            </div>

            <div className="set-row">
              <div className="set-row-head">
                <div className="set-label">协议</div>
                <div className="set-hint">同一个地址走错协议会 404，这是最常见的坑</div>
              </div>
              <div className="set-control">
                <Select
                  value={current.apiFormat}
                  onChange={(e) => patchProvider(current.id, { apiFormat: e.target.value as Provider['apiFormat'] })}
                >
                  {FORMATS.map((f) => (
                    <option key={f.key} value={f.key}>
                      {f.label} · {f.hint}
                    </option>
                  ))}
                </Select>
              </div>
            </div>

            <div className="set-row">
              <div className="set-row-head">
                <div className="set-label">API Key</div>
                <div className="set-hint">落盘时按本机密钥加密，不写明文；失焦或回车立即保存</div>
              </div>
              <div className="set-control">
                <div className="set-inline">
                  <input
                    type={showKey ? 'text' : 'password'}
                    value={current.apiKey}
                    placeholder={current.apiFormat === 'ollama' ? '本机服务可留空' : 'sk-...'}
                    onChange={(e) => patchProvider(current.id, { apiKey: e.target.value.trim() })}
                    onBlur={onCommit}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        e.currentTarget.blur()
                      }
                    }}
                  />
                  <button className="btn ghost" onClick={() => setShowKey((v) => !v)}>
                    {showKey ? '隐藏' : '显示'}
                  </button>
                  <button className="btn ghost" onClick={onCommit} title="立即保存到本机（加密）">
                    保存
                  </button>
                </div>
              </div>
            </div>

            <div className="pv-actions">
              <button className="btn" onClick={() => void pull(false)} disabled={busy === 'pull'}>
                {busy === 'pull' ? '拉取中…' : '拉取模型'}
              </button>
              <button
                className="btn ghost"
                onClick={() => void pull(true)}
                disabled={busy === 'reid'}
                title="重新向接口要一遍：上下文窗口、视觉、工具、推理，能拿到就覆盖名称推断"
              >
                {busy === 'reid' ? '识别中…' : '重新识别能力'}
              </button>
              <span className="set-hint">
                {current.models.length > 0 ? `已知 ${current.models.length} 个模型` : '还没有模型列表'}
              </span>
            </div>

            {msg && (
              <div className={`pv-msg ${msg.ok ? 'ok' : 'err'}`}>
                <div>{msg.text}</div>
                {msg.hint && <div className="pv-msg-hint">{msg.hint}</div>}
              </div>
            )}

            {(
              <div className="pv-models">
                <div className="pv-models-head">
                  <span>模型</span>
                  <span className="set-hint">能力来源：接口字段 &gt; 名称推断；点「重新识别能力」刷新</span>
                </div>
                <div className="pv-model-add">
                  <input
                    value={newModelId}
                    onChange={(e) => setNewModelId(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') addCustomModel()
                    }}
                    placeholder="手动添加模型 id，如 deepseek-v4.1-flash"
                  />
                  <button className="btn ghost sm" disabled={!newModelId.trim()} onClick={addCustomModel}>
                    添加自定义模型
                  </button>
                </div>
                {current.models.map((m) => (
                  <div key={m.id} className={`pv-model ${m.enabled ? '' : 'off'}`}>
                    <div className="pv-model-main">
                      <span className="pv-model-id" title={m.id}>{m.id}</span>
                      <span className="pv-model-tags">
                        <button
                          className="pv-cap pv-cap-edit"
                          title="点一下改上下文窗口（留空恢复自动推断）"
                          onClick={() => setCtxEdit(ctxEdit === m.id ? null : m.id)}
                        >
                          {fmtContext(m.contextWindow)} ✎
                        </button>
                        <span
                          className={`pv-cap-src ${m.capsSource ?? 'inferred'}`}
                          title={
                            m.capsSource === 'api'
                              ? '上下文等能力来自接口返回的字段'
                              : m.capsSource === 'manual'
                                ? '你手动改过，重新识别不会覆盖'
                                : '接口没给能力字段，按模型名称推断'
                          }
                        >
                          {m.capsSource === 'api' ? '接口' : m.capsSource === 'manual' ? '手改' : '推断'}
                        </span>
                        <button
                          className={`pv-cap pv-cap-toggle ${m.reasoning ? 'on' : ''}`}
                          title="点一下切换推理能力：开启后，所有选模型的地方才会出现可用的思考档"
                          onClick={() =>
                            onChange({
                              ...cfg,
                              providers: cfg.providers.map((p) =>
                                p.id === current.id
                                  ? {
                                      ...p,
                                      models: p.models.map((x) =>
                                        x.id === m.id
                                          ? {
                                              ...x,
                                              reasoning: !x.reasoning,
                                              reasoningDialect: !x.reasoning ? 'openai' : 'none',
                                              capsSource: 'manual'
                                            }
                                          : x
                                      )
                                    }
                                  : p
                              )
                            })
                          }
                        >
                          {m.reasoning ? '推理' : '无推理'}
                        </button>
                        <button
                          className={`pv-cap pv-cap-toggle ${m.vision ? 'on' : ''}`}
                          title="点一下切换视觉能力：读图 / OCR 要用带视觉的模型"
                          onClick={() =>
                            onChange({
                              ...cfg,
                              providers: cfg.providers.map((p) =>
                                p.id === current.id
                                  ? {
                                      ...p,
                                      models: p.models.map((x) =>
                                        x.id === m.id ? { ...x, vision: !x.vision, capsSource: 'manual' } : x
                                      )
                                    }
                                  : p
                              )
                            })
                          }
                        >
                          {m.vision ? '视觉' : '无视觉'}
                        </button>
                        {!m.tools && <span className="pv-cap warn">非对话</span>}
                      </span>
                      {ctxEdit === m.id && (
                        <span className="pv-ctx-edit">
                          <input
                            type="number"
                            min={4}
                            max={4000}
                            step={4}
                            placeholder="如 256"
                            defaultValue={Math.round((m.contextWindow ?? 128000) / 1000)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                const k = Number((e.target as HTMLInputElement).value)
                                patchContext(current.id, m.id, k > 0 ? k * 1000 : undefined)
                                setCtxEdit(null)
                              }
                              if (e.key === 'Escape') setCtxEdit(null)
                            }}
                          />
                          <span className="set-hint">K</span>
                          <button
                            className="pv-mini"
                            onClick={() => {
                              const input = document.querySelector<HTMLInputElement>('.pv-ctx-edit input')
                              const k = Number(input?.value ?? 0)
                              patchContext(current.id, m.id, k > 0 ? k * 1000 : undefined)
                              setCtxEdit(null)
                            }}
                          >
                            保存
                          </button>
                        </span>
                      )}
                    </div>
                    <div className="pv-model-act">
                      <Select
                        className="pv-kind"
                        title="这个模型拿来干什么：对话 / 生图 / 视频"
                        value={m.kind ?? 'chat'}
                        onChange={(e) =>
                          patchModelKind(current.id, m.id, e.target.value as 'chat' | 'image' | 'video')
                        }
                      >
                        <option value="chat">对话</option>
                        <option value="image">生图</option>
                        <option value="video">视频</option>
                      </Select>
                      <button className="pv-mini" onClick={() => ping(m)} disabled={busy === m.id}>
                        {busy === m.id ? '测速中' : '测速'}
                      </button>
                      <button
                        className={`pv-switch ${m.enabled ? 'on' : ''}`}
                        title={m.enabled ? '在模型选择器里可见' : '已隐藏'}
                        onClick={() => toggleModel(m.id)}
                      >
                        <span />
                      </button>
                      <button className="pv-mini ghost" title="从这个列表移除" onClick={() => dropModel(m.id)}>
                        ×
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="pv-foot">
              <button className="btn danger ghost" onClick={() => removeProvider(current.id)}>
                删除这个供应商
              </button>
            </div>
          </>
        )}
      </section>
    </div>
  )
}


