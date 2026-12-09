import { Select } from './ui'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AppConfig, ModelSlot } from './types'

/**
 * 生成工作台：图片 / 视频共用一套布局。
 * 左侧历史、中间画布、右侧参数、底部描述；聊天里只留结果卡，不再把参数塞进输入条。
 */

type Mode = 'image' | 'video'

interface VideoJob {
  id: string
  status: 'queued' | 'running' | 'completed' | 'failed' | 'canceled' | 'expired'
  providerId: string
  modelId: string
  prompt: string
  mode: 'text' | 'keyframe' | 'reference'
  seconds: number
  size: string
  aspectRatio: string
  progress: number
  error?: string
  resultPath?: string
  createdAt: number
  pricePerSecond?: number
  priceCurrency?: string
}

const IMAGE_RATIOS = ['1:1', '4:3', '3:2', '16:9', '9:16', '2:3']
/** Agnes Video 2.5 Flash 的画幅白名单：没有 3:2 / 2:3，多一个 21:9 */
const VIDEO_RATIOS = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16']

function fileUrl(p?: string): string {
  if (!p) return ''
  return encodeURI(`file:///${p.replace(/\\/g, '/')}`)
}

/** IPC 会把主进程错误包成 "Error invoking remote method 'x': Error: ..."，界面只留人话 */
function friendlyError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')
}

/** 模型下拉永远两级：供应商分组 → 模型名，不带别的信息 */
function groupModels<T extends { provider: { id: string; name?: string } }>(list: T[]): { id: string; name: string; items: T[] }[] {
  const map = new Map<string, { id: string; name: string; items: T[] }>()
  for (const m of list) {
    const g = map.get(m.provider.id) ?? { id: m.provider.id, name: m.provider.name || m.provider.id, items: [] }
    g.items.push(m)
    map.set(m.provider.id, g)
  }
  return [...map.values()]
}

export default function GenWorkbench(props: {
  cfg: AppConfig
  onCfg: (cfg: AppConfig) => void
  onClose: () => void
  onSettings: () => void
}): React.JSX.Element {
  const { cfg, onCfg, onClose, onSettings } = props
  const imageModels = useMemo(
    () =>
      cfg.providers
        .filter((p) => p.enabled)
        .flatMap((p) => p.models.filter((m) => m.enabled && m.kind === 'image').map((m) => ({ provider: p, model: m }))),
    [cfg.providers]
  )
  const videoModels = useMemo(
    () =>
      cfg.providers
        .filter((p) => p.enabled)
        .flatMap((p) => p.models.filter((m) => m.enabled && m.kind === 'video').map((m) => ({ provider: p, model: m }))),
    [cfg.providers]
  )

  const [mode, setMode] = useState<Mode>(videoModels.length > 0 ? 'video' : 'image')
  const [prompt, setPrompt] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [image, setImage] = useState<{ path: string; ms?: number } | null>(null)
  const [jobs, setJobs] = useState<VideoJob[]>([])
  const [activeId, setActiveId] = useState('')

  const [imageModelKey, setImageModelKey] = useState(() => {
    const s = cfg.media.imageModel
    return s?.providerId && s.modelId ? `${s.providerId}|${s.modelId}` : ''
  })
  const [videoModelKey, setVideoModelKey] = useState(() => {
    const s = cfg.media.videoModel
    return s?.providerId && s.modelId ? `${s.providerId}|${s.modelId}` : ''
  })
  const [ratio, setRatio] = useState(cfg.video.aspectRatio || '16:9')
  const [imageSize, setImageSize] = useState<'1K' | '2K'>('1K')
  const [seconds, setSeconds] = useState(cfg.video.seconds || 5)
  const [videoSize, setVideoSize] = useState(cfg.video.size || '720P')
  const [videoMode, setVideoMode] = useState<'text' | 'keyframe' | 'reference'>(cfg.video.mode || 'text')
  const [firstFrame, setFirstFrame] = useState('')
  const [lastFrame, setLastFrame] = useState('')
  const [refImages, setRefImages] = useState('')
  const promptRef = useRef<HTMLTextAreaElement>(null)

  const activeJob = jobs.find((j) => j.id === activeId) ?? null
  const activeVideoModel = videoModels.find((m) => `${m.provider.id}|${m.model.id}` === videoModelKey) ?? videoModels[0]
  const flash = /flash/i.test(activeVideoModel?.model.id ?? '')
  const maxSeconds = flash ? 12 : 30
  const minSeconds = flash ? 4 : 1

  const loadJobs = useCallback(async () => {
    const list = (await window.api.listVideos(30)) as VideoJob[]
    setJobs(Array.isArray(list) ? list : [])
    setActiveId((cur) => cur || list?.[0]?.id || '')
  }, [])

  useEffect(() => {
    void loadJobs()
    const off = window.api.onVideoUpdate((raw: unknown) => {
      const job = raw as VideoJob
      if (!job?.id) return
      setJobs((prev) => {
        const hit = prev.findIndex((j) => j.id === job.id)
        if (hit < 0) return [job, ...prev]
        const next = [...prev]
        next[hit] = job
        return next
      })
      setActiveId((cur) => cur || job.id)
    })
    return off
  }, [loadJobs])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  useEffect(() => {
    if (mode === 'image') setRatio(cfg.video.aspectRatio || '1:1')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode])

  const persist = (patch: Partial<AppConfig>): void => {
    const next = { ...cfg, ...patch }
    onCfg(next)
    // 只提交这次改的字段，避免把设置页里别的改动整份覆盖
    void window.api.saveConfig(patch as never)
  }

  const pickSlot = (key: string, kind: 'image' | 'video'): ModelSlot => {
    const [providerId, modelId] = key.split('|')
    const current = kind === 'image' ? cfg.media.imageModel : cfg.media.videoModel
    return { ...current, providerId, modelId }
  }

  const submit = async (): Promise<void> => {
    const text = prompt.trim()
    if (!text || busy) return
    setError('')
    setBusy(true)
    try {
      if (mode === 'image') {
        const slot = imageModelKey ? pickSlot(imageModelKey, 'image') : cfg.media.imageModel
        const r = await window.api.generateImageMedia({
          prompt: text,
          size: imageSize === '1K' ? '1024x1024' : '2048x2048',
          aspectRatio: ratio,
          providerId: slot?.providerId || undefined,
          modelId: slot?.modelId || undefined
        })
        if (!r?.ok) throw new Error(r?.error || '生成失败')
        setImage({ path: r.path ?? '', ms: r.ms })
      } else {
        const slot = videoModelKey ? pickSlot(videoModelKey, 'video') : cfg.media.videoModel
        const images = refImages
          .split(/\s+/)
          .map((s) => s.trim())
          .filter(Boolean)
        const job = (await window.api.generateVideo({
          prompt: text,
          providerId: slot?.providerId || undefined,
          modelId: slot?.modelId || undefined,
          mode: videoMode,
          seconds,
          size: videoSize,
          aspectRatio: ratio,
          firstFrame: videoMode === 'keyframe' ? firstFrame.trim() || undefined : undefined,
          lastFrame: videoMode === 'keyframe' ? lastFrame.trim() || undefined : undefined,
          images: videoMode === 'reference' ? images : undefined
        })) as VideoJob
        setJobs((prev) => [job, ...prev])
        setActiveId(job.id)
      }
    } catch (err) {
      setError(friendlyError(err))
    } finally {
      setBusy(false)
    }
  }

  const cancel = async (): Promise<void> => {
    if (!activeJob) return
    await window.api.cancelVideo(activeJob.id)
    await loadJobs()
  }

  const retry = async (): Promise<void> => {
    if (!activeJob) return
    setBusy(true)
    try {
      await window.api.retryVideo(activeJob.id)
      await loadJobs()
    } catch (err) {
      setError(friendlyError(err))
    } finally {
      setBusy(false)
    }
  }

  const statusText = (j: VideoJob): string => {
    if (j.status === 'queued') return '排队中'
    if (j.status === 'running') return `生成中 ${Math.round(j.progress)}%`
    if (j.status === 'completed') return '已完成'
    if (j.status === 'canceled') return '已停止'
    if (j.status === 'expired') return '超时'
    return '失败'
  }

  const cost =
    activeVideoModel?.model.pricePerSecond && activeJob
      ? `${activeJob.seconds}s × ${activeVideoModel.model.priceCurrency ?? '¥'}${activeVideoModel.model.pricePerSecond} ≈ ${
          activeVideoModel.model.priceCurrency ?? '¥'
        }${(activeJob.seconds * activeVideoModel.model.pricePerSecond).toFixed(2)}`
      : ''

  return (
    <div className="genwb" role="dialog" aria-label="生成工作台">
      <div className="genwb-bar">
        <div className="genwb-tabs">
          <button className={mode === 'image' ? 'on' : ''} onClick={() => setMode('image')}>
            图片
          </button>
          <button className={mode === 'video' ? 'on' : ''} onClick={() => setMode('video')}>
            视频
          </button>
        </div>
        <span className="genwb-title">生成工作台</span>
        <div className="genwb-bar-right">
          <button className="genwb-ghost" onClick={onSettings}>
            模型设置
          </button>
          <button className="genwb-close" onClick={onClose} title="关闭（Esc）">
            ✕
          </button>
        </div>
      </div>

      <div className="genwb-body">
        <aside className="genwb-history">
          <div className="genwb-h-head">最近任务</div>
          {mode === 'image' ? (
            <div className="genwb-empty-small">图片结果在画布中查看；切换回来会保留本次会话的最后一张。</div>
          ) : jobs.length === 0 ? (
            <div className="genwb-empty-small">还没有视频任务。写好描述，点「生成」。</div>
          ) : (
            jobs.map((j) => (
              <button key={j.id} className={`genwb-h-item ${j.id === activeId ? 'on' : ''}`} onClick={() => setActiveId(j.id)}>
                <span className={`genwb-h-dot ${j.status}`} />
                <span className="genwb-h-text">
                  <span className="genwb-h-prompt">{j.prompt}</span>
                  <span className="genwb-h-meta">
                    {statusText(j)} · {j.seconds}s · {j.size}
                  </span>
                </span>
              </button>
            ))
          )}
        </aside>

        <main className="genwb-canvas">
          {mode === 'image' ? (
            image ? (
              <figure className="genwb-media" style={{ aspectRatio: ratio.replace(':', '/') }}>
                <img src={fileUrl(image.path)} alt={prompt || '生成结果'} />
              </figure>
            ) : (
              <div className="genwb-placeholder">
                <div className="genwb-ph-mark">✦</div>
                <p>描述越具体，出图越稳。</p>
                <p className="genwb-dim">比例、清晰度和模型在右侧调整。</p>
              </div>
            )
          ) : activeJob ? (
            <div className="genwb-video-wrap">
              {activeJob.status === 'completed' && activeJob.resultPath ? (
                <video className="genwb-media" src={fileUrl(activeJob.resultPath)} controls preload="metadata" />
              ) : (
                <div className={`genwb-progress ${activeJob.status}`}>
                  <div className="genwb-p-ring">{Math.round(activeJob.progress)}%</div>
                  <div className="genwb-p-text">{statusText(activeJob)}</div>
                  <div className="genwb-p-bar">
                    <span style={{ width: `${Math.max(2, activeJob.progress)}%` }} />
                  </div>
                  {activeJob.error && <div className="genwb-p-err">{activeJob.error}</div>}
                  {activeJob.status === 'running' || activeJob.status === 'queued' ? (
                    <button className="genwb-ghost" onClick={() => void cancel()}>
                      停止等待
                    </button>
                  ) : (
                    <button className="genwb-ghost" onClick={() => void retry()}>
                      原参数重试
                    </button>
                  )}
                </div>
              )}
              <div className="genwb-video-meta">
                <span>{activeJob.prompt}</span>
                <span className="genwb-dim">
                  {activeJob.seconds}s · {activeJob.size} · {activeJob.aspectRatio}
                  {cost ? ` · ${cost}` : ''}
                </span>
              </div>
            </div>
          ) : (
            <div className="genwb-placeholder">
              <div className="genwb-ph-mark">▶</div>
              <p>视频任务会在这里播放。</p>
              <p className="genwb-dim">提交后可以离开，任务在后台继续，重启也会续跑。</p>
            </div>
          )}
          {error && <div className="genwb-error">{error}</div>}
        </main>

        <aside className="genwb-params">
          <div className="genwb-p-title">{mode === 'image' ? '图片参数' : '视频参数'}</div>

          {mode === 'image' ? (
            <>
              <label className="genwb-field">
                <span>模型</span>
                <Select
                  value={imageModelKey}
                  onChange={(e) => {
                    const key = e.target.value
                    setImageModelKey(key)
                    persist({
                      media: {
                        ...cfg.media,
                        imageModel: key ? pickSlot(key, 'image') : { providerId: '', modelId: '' }
                      }
                    })
                  }}
                >
                  <option value="">自动（第一个可用）</option>
                  {groupModels(imageModels).map((g) => (
                    <optgroup key={g.id} label={g.name}>
                      {g.items.map((m) => (
                        <option key={`${m.provider.id}|${m.model.id}`} value={`${m.provider.id}|${m.model.id}`}>
                          {m.model.label || m.model.id}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </Select>
                <button className="genwb-linkbtn" onClick={onSettings} title="去设置里添加自定义模型">
                  自定义 / 管理模型
                </button>
              </label>
              <label className="genwb-field">
                <span>清晰度</span>
                <Select value={imageSize} onChange={(e) => setImageSize(e.target.value as '1K' | '2K')}>
                  <option value="1K">1K · 1024</option>
                  <option value="2K">2K · 2048</option>
                </Select>
              </label>
            </>
          ) : (
            <>
              <label className="genwb-field">
                <span>模型</span>
                <Select
                  value={videoModelKey}
                  onChange={(e) => {
                    const key = e.target.value
                    setVideoModelKey(key)
                    persist({
                      media: {
                        ...cfg.media,
                        videoModel: key ? pickSlot(key, 'video') : { providerId: '', modelId: '' }
                      }
                    })
                  }}
                >
                  <option value="">自动（第一个可用）</option>
                  {groupModels(videoModels).map((g) => (
                    <optgroup key={g.id} label={g.name}>
                      {g.items.map((m) => (
                        <option key={`${m.provider.id}|${m.model.id}`} value={`${m.provider.id}|${m.model.id}`}>
                          {m.model.label || m.model.id}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </Select>
                <button className="genwb-linkbtn" onClick={onSettings} title="去设置里添加自定义模型">
                  自定义 / 管理模型
                </button>
              </label>
              <label className="genwb-field">
                <span>生成方式</span>
                <Select
                  value={videoMode}
                  onChange={(e) => {
                    const next = e.target.value as typeof videoMode
                    setVideoMode(next)
                    persist({ video: { ...cfg.video, mode: next } })
                  }}
                >
                  <option value="text">纯文本</option>
                  <option value="keyframe">首尾帧</option>
                  <option value="reference">参考素材</option>
                </Select>
              </label>
              {videoMode === 'keyframe' && (
                <>
                  <label className="genwb-field">
                    <span>首帧 URL</span>
                    <input value={firstFrame} onChange={(e) => setFirstFrame(e.target.value)} placeholder="https://…" />
                  </label>
                  <label className="genwb-field">
                    <span>尾帧 URL</span>
                    <input value={lastFrame} onChange={(e) => setLastFrame(e.target.value)} placeholder="可选 https://…" />
                  </label>
                </>
              )}
              {videoMode === 'reference' && (
                <label className="genwb-field">
                  <span>参考图 URL（一行一个）</span>
                  <textarea
                    rows={3}
                    value={refImages}
                    onChange={(e) => setRefImages(e.target.value)}
                    placeholder={'https://…\nhttps://…'}
                  />
                </label>
              )}
              {videoMode !== 'text' && (
                <div className="genwb-note">该端点只接受公网可访问的 URL，本地文件无法直接上传；不会静默上传你的素材。</div>
              )}
              <label className="genwb-field">
                <span>时长（秒）</span>
                <input
                  type="number"
                  min={minSeconds}
                  max={maxSeconds}
                  value={seconds}
                  onChange={(e) => {
                    const n = Number(e.target.value)
                    setSeconds(n)
                    persist({ video: { ...cfg.video, seconds: n } })
                  }}
                />
              </label>
              <label className="genwb-field">
                <span>分辨率</span>
                <Select
                  value={videoSize}
                  onChange={(e) => {
                    setVideoSize(e.target.value)
                    persist({ video: { ...cfg.video, size: e.target.value } })
                  }}
                  disabled={flash}
                >
                  {(flash ? ['720P'] : ['480P', '720P', '1080P']).map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </Select>
              </label>
            </>
          )}

          <label className="genwb-field">
            <span>比例</span>
            <Select
              value={ratio}
              onChange={(e) => {
                setRatio(e.target.value)
                if (mode === 'video') persist({ video: { ...cfg.video, aspectRatio: e.target.value } })
              }}
            >
              {(mode === 'video' ? VIDEO_RATIOS : IMAGE_RATIOS).map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </Select>
          </label>

          {mode === 'video' && activeVideoModel?.model.pricePerSecond ? (
            <div className="genwb-cost">
              预估 {activeVideoModel.model.priceCurrency ?? '¥'}
              {(seconds * activeVideoModel.model.pricePerSecond).toFixed(2)}
            </div>
          ) : null}

          <div className="genwb-save-hint">参数改动即时保存；模型不支持的能力会自动禁用。</div>
        </aside>
      </div>

      <div className="genwb-composer">
        <textarea
          ref={promptRef}
          rows={2}
          value={prompt}
          placeholder={mode === 'image' ? '描述画面：主体、光线、构图、风格…' : '描述镜头：场景、动作、光线、运镜…'}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void submit()
            }
          }}
        />
        <button className="genwb-go" disabled={busy || !prompt.trim()} onClick={() => void submit()}>
          {busy ? '提交中…' : mode === 'image' ? '生成图片' : '生成视频'}
        </button>
      </div>
    </div>
  )
}


