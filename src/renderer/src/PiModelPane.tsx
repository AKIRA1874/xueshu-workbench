import { useEffect, useState } from 'react'
import { Select } from './ui'
import type { AppConfig, BuiltinProviderInfo, MediaStatus } from './types'

/** Pi 内置模型中心：43 个 provider 直接读 pi 的目录，Key 存 pi 的凭证仓库 */
export default function PiModelPane(props: { cfg: AppConfig; onChange: (cfg: AppConfig) => void }): React.JSX.Element {
  const [list, setList] = useState<BuiltinProviderInfo[] | null>(null)
  const [providerId, setProviderId] = useState('')
  const [modelId, setModelId] = useState('')
  const [key, setKey] = useState('')
  const [msg, setMsg] = useState('')
  const [media, setMedia] = useState<MediaStatus | null>(null)
  const [imgBusy, setImgBusy] = useState(false)
  const [imgMsg, setImgMsg] = useState('')
  const load = async (): Promise<void> => {
    const data = await window.api.listBuiltin()
    setList(data)
    setMedia(await window.api.mediaStatus())
    const first = data.find((p) => p.configured) ?? data[0]
    if (first) {
      setProviderId((prev) => prev || first.id)
      setModelId((prev) => prev || first.models[0]?.id || '')
    }
  }
  useEffect(() => {
    void load()
  }, [])
  const current = list?.find((p) => p.id === providerId)
  const model = current?.models.find((m) => m.id === modelId) ?? current?.models[0]
  const saveKey = async (): Promise<void> => {
    if (!current) return
    await window.api.saveBuiltinKey(current.id, key)
    setKey('')
    setMsg(key.trim() ? `已保存 ${current.name} 的 Key` : `已清除 ${current.name} 的 Key`)
    await load()
  }
  const useModel = (): void => {
    if (!current || !model) return
    const id = `builtin:${current.id}`
    const apiFormat = model.api === 'anthropic-messages' ? 'anthropic' : model.api === 'google-generative-ai' ? 'openai' : 'openai'
    const entry = {
      id: model.id,
      label: model.name,
      contextWindow: model.contextWindow,
      maxOutput: model.maxTokens,
      vision: model.vision,
      tools: true,
      reasoning: model.reasoning,
      enabled: true,
      source: 'manual' as const,
      addedAt: Date.now()
    }
    const existing = props.cfg.providers.find((p) => p.id === id)
    const providers = existing
      ? props.cfg.providers.map((p) =>
          p.id === id ? { ...p, models: p.models.some((m) => m.id === model.id) ? p.models : [...p.models, entry] } : p
        )
      : [
          ...props.cfg.providers,
          {
            id,
            name: `Pi · ${current.name}`,
            baseUrl: '',
            apiFormat: apiFormat as AppConfig['providers'][number]['apiFormat'],
            apiKey: '',
            enabled: true,
            models: [entry]
          }
        ]
    const ref = { providerId: id, modelId: model.id }
    props.onChange({ ...props.cfg, providers, activeModel: ref, defaults: { ...props.cfg.defaults, chat: ref } })
    setMsg(`已把 ${current.name} / ${model.name} 设为对话默认，保存后生效`)
  }
  if (!list) return <div className="set-hint">正在读取 pi 内置模型目录…</div>
  return (
    <>
      <div className="set-row">
        <div className="set-row-head">
          <div className="set-label">内置 Provider</div>
          <div className="set-hint">共 {list.length} 个，Key 存在 data/pi/credentials.json，和 pi CLI 的凭据仓库分离</div>
        </div>
        <div className="set-control" style={{ display: 'grid', gap: 8 }}>
          <div className="set-inline">
            <button
              className="btn ghost"
              onClick={() => {
                setMsg('正在刷新动态 provider 目录…')
                void window.api.refreshBuiltin().then(async (res) => {
                  setMsg(res.ok ? `目录已刷新：${res.providers} 个 provider / ${res.models} 个模型` : `刷新失败：${res.error ?? '未知错误'}`)
                  await load()
                })
              }}
            >
              刷新模型目录
            </button>
            <span className="set-hint">OpenRouter、Copilot 这类动态目录需要刷新一次</span>
            <button
              className="btn ghost"
              onClick={() => {
                setMsg('正在扫描环境变量…')
                void window.api.importEnvKeys().then(async (res) => {
                  setMsg(res.imported > 0 ? `已导入 ${res.imported} 个 provider：${res.providers.join('、')}` : '没有发现新的环境变量 Key')
                  await load()
                })
              }}
            >
              从环境变量导入
            </button>
            <button
              className="btn ghost"
              onClick={() => {
                setMsg('正在读取 CLI auth.json…')
                void window.api.importCliAuth().then(async (res) => {
                  setMsg(
                    res.imported > 0
                      ? `已从 CLI 导入 ${res.imported} 个 provider：${res.providers.join('、')}`
                      : res.error ?? 'CLI 的 auth.json 里没有可导入的 Key'
                  )
                  await load()
                })
              }}
            >
              从 CLI 导入
            </button>
          </div>
          <Select
            value={providerId}
            onChange={(e) => {
              const next = list.find((p) => p.id === e.target.value)
              setProviderId(e.target.value)
              setModelId(next?.models[0]?.id ?? '')
              setMsg('')
            }}
          >
            {list.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
                {p.configured ? ' · 已配置' : ''}（{p.models.length} 个模型）
              </option>
            ))}
          </Select>
          {current && (
            <div className="set-inline">
              <span className="set-hint">
                {current.apiKey ? '支持 API Key' : '仅支持 OAuth'}
                {current.oauth ? ' / OAuth' : ''}
                {current.models.length === 0 ? '；目录里没有可用模型' : ''}
              </span>
              {current.oauth && (
                <button
                  className="btn ghost"
                  onClick={() => {
                    setMsg('登录窗口已打开…')
                    void window.api.loginBuiltin(current.id).then(async (res) => {
                      if (res.ok) {
                        setMsg(`${current.name} 登录完成`)
                        await load()
                      } else {
                        setMsg(`登录失败：${res.error ?? '未知错误'}`)
                      }
                    })
                  }}
                >
                  OAuth 登录
                </button>
              )}
              {current.configured && (
                <button
                  className="btn ghost"
                  onClick={() => {
                    void window.api.checkBuiltin(current.id).then((r) => {
                      setMsg(r.ok ? `鉴权有效：${r.type} / ${r.source ?? '已配置'}` : `鉴权不可用：${r.error ?? '未知'}`)
                    })
                  }}
                >
                  测活
                </button>
              )}
              {current.configured && (
                <button
                  className="btn ghost"
                  onClick={() => {
                    void window.api.logoutBuiltin(current.id).then(async () => {
                      setMsg(`已退出 ${current.name}`)
                      await load()
                    })
                  }}
                >
                  退出
                </button>
              )}
            </div>
          )}
        </div>
      </div>
      <div className="set-row">
        <div className="set-row-head">
          <div className="set-label">图像 / 分类模型</div>
          <div className="set-hint">供应商里标成「生图」的模型会自动出现在这里；对话里可直接用 generate_image 和 classify_text</div>
        </div>
        <div className="set-control">
          <span className="set-hint">
            {media
              ? `图像 ${media.images.length} 个${media.images[0] ? `（${media.images[0].name}）` : ''}；分类 ${media.classifiers.length} 个${media.classifiers[0] ? `（${media.classifiers[0].name}）` : ''}`
              : '正在读取…'}
          </span>
          {media && media.images.length > 0 && (
            <div className="set-inline" style={{ gap: 8 }}>
              <Select
                style={{ flex: 1 }}
                value={
                  props.cfg.media.imageModel
                    ? `${props.cfg.media.imageModel.providerId}/${props.cfg.media.imageModel.modelId}`
                    : ''
                }
                onChange={(e) => {
                  const hit = media.images.find((m) => `${m.provider}/${m.id}` === e.target.value)
                  props.onChange({
                    ...props.cfg,
                    media: {
                      ...props.cfg.media,
                      imageModel: hit ? { ...props.cfg.media.imageModel, providerId: hit.provider, modelId: hit.id } : undefined
                    }
                  })
                }}
              >
                <option value="">图像模型：自动选第一个</option>
                {media.images.map((m) => (
                  <option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
                    {m.provider} / {m.name}
                  </option>
                ))}
              </Select>
              <button
                className="btn ghost"
                disabled={imgBusy}
                onClick={async () => {
                  setImgBusy(true)
                  setImgMsg('生成中…')
                  const t0 = Date.now()
                  const r = await window.api.generateImageMedia({ prompt: '一只橘猫趴在窗台上晒太阳，写实摄影', size: '1024x1024' })
                  setImgBusy(false)
                  setImgMsg(
                    r.ok
                      ? `出图成功 ${Date.now() - t0}ms：${r.provider ?? ''} / ${r.model ?? ''} → ${r.path ?? ''}`
                      : `出图失败：${r.error ?? '未知错误'}`
                  )
                }}
              >
                {imgBusy ? '生成中…' : '试一张'}
              </button>
            </div>
          )}
          {imgMsg && <div className="set-hint" style={{ marginTop: 6 }}>{imgMsg}</div>}
          {media && media.classifiers.length > 0 && (
            <Select
              value={
                props.cfg.media.classifierModel
                  ? `${props.cfg.media.classifierModel.providerId}/${props.cfg.media.classifierModel.modelId}`
                  : ''
              }
              onChange={(e) => {
                const hit = media.classifiers.find((m) => `${m.provider}/${m.id}` === e.target.value)
                props.onChange({
                  ...props.cfg,
                  media: {
                    ...props.cfg.media,
                    classifierModel: hit
                      ? { ...props.cfg.media.classifierModel, providerId: hit.provider, modelId: hit.id }
                      : undefined
                  }
                })
              }}
            >
              <option value="">分类模型：自动选第一个</option>
              {media.classifiers.map((m) => (
                <option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
                  {m.provider} / {m.name}
                </option>
              ))}
            </Select>
          )}
        </div>
      </div>
      {current && current.apiKey && (
        <div className="set-row">
          <div className="set-row-head">
            <div className="set-label">API Key</div>
            <div className="set-hint">留空点保存会清除已存 Key；有 OAuth 的 provider 直接用上面的「OAuth 登录」</div>
          </div>
          <div className="set-control" style={{ display: 'flex', gap: 8 }}>
            <input
              type="password"
              value={key}
              placeholder={current.configured ? '已配置，输入新 Key 可覆盖' : '粘贴 API Key'}
              onChange={(e) => setKey(e.target.value)}
              style={{ flex: 1, padding: '8px 10px', fontFamily: 'ui-monospace, monospace', fontSize: 12 }}
            />
            <button className="btn ghost" onClick={() => void saveKey()}>
              保存 Key
            </button>
          </div>
        </div>
      )}
      <div className="set-row">
        <div className="set-row-head">
          <div className="set-label">选择模型</div>
          <div className="set-hint">设成对话默认后会写入一个 {'builtin:<provider>'} 供应商条目</div>
        </div>
        <div className="set-control" style={{ display: 'flex', gap: 8 }}>
          <Select value={model?.id ?? ''} onChange={(e) => setModelId(e.target.value)} style={{ flex: 1 }}>
            {(current?.models ?? []).map((m) => (
              <option key={m.id} value={m.id}>
                {m.name} · {Math.round(m.contextWindow / 1000)}k · {m.reasoning ? '推理' : '普通'}
                {m.vision ? ' · 视觉' : ''}
              </option>
            ))}
          </Select>
          <button className="btn ghost" disabled={!model} onClick={useModel}>
            设为对话默认
          </button>
        </div>
        {model && (
          <div className="set-inline" style={{ marginTop: 8, flexWrap: 'wrap', gap: 6 }}>
            <span className="badge">上下文 {Math.round(model.contextWindow / 1000)}k</span>
            <span className="badge">输出 {Math.round(model.maxTokens / 1000)}k</span>
            <span className="badge">{model.reasoning ? '推理' : '非推理'}</span>
            <span className="badge">{model.vision ? '视觉' : '纯文本'}</span>
            <span className="badge">{model.promptCache ? '支持缓存' : '无缓存标记'}</span>
            {model.cost && <span className="badge">${model.cost.input}/${model.cost.output} 每百万</span>}
            <span className="badge">{model.api}</span>
          </div>
        )}
      </div>
      {msg && <div className="set-hint" style={{ padding: '8px 0' }}>{msg}</div>}
    </>
  )
}
