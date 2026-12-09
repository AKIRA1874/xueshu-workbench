import { Select } from './ui'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { AppConfig, AppInfo, ChatResult, PermissionMode, SelfTestItem } from './types'
import ProvidersPane from './ProvidersPane'
import TrashSection from './TrashSection'
import LangSelect from './LangSelect'
import PiModelPane from './PiModelPane'
import TracePane from './TracePane'
import McpPane from './McpPane'
import UsagePane from './UsagePane'
import DiagPane from './DiagPane'

/** 各功能的模型分配：功能 → 该功能用的模型 */
const SLOTS: { key: 'chat' | 'translate' | 'paper' | 'vision'; label: string; desc: string }[] = [
  { key: 'chat', label: '对话', desc: '聊天任务默认用这个，任务里还能临时换' },
  { key: 'translate', label: '翻译', desc: '长文分段翻译，建议便宜、快、稳的模型' },
  { key: 'paper', label: '论文写作', desc: '长上下文和较强的中文表达' },
  { key: 'vision', label: '读图 / OCR', desc: '扫描件识别走这里，必须是视觉模型' }
]

/** 悬空引用记录里的位置名：把 defaults.chat 这类机器字段翻成人话 */
const LEGACY_WHERE: Record<string, string> = {
  'defaults.chat': '对话默认',
  'defaults.translate': '翻译默认',
  'defaults.paper': '论文写作默认',
  'defaults.vision': '读图 / OCR 默认',
  activeModel: '对话当前模型'
}

const THINK_LABEL: Record<AppConfig['runtime']['thinkingLevel'], string> = {  off: '思考：关',
  low: '思考：低',
  medium: '思考：中',
  high: '思考：高'
}

const PERMISSIONS: { key: PermissionMode; label: string; desc: string }[] = [
  { key: 'plan', label: '计划模式', desc: '只出方案，不动本机文件' },
  { key: 'confirm', label: '变更前确认', desc: '改文件、跑命令前先问我' },
  { key: 'auto', label: '自主模式', desc: '自行推进，遇到风险再问' },
  { key: 'full', label: '完全访问', desc: '不打断，任意目录直接执行' }
]

const STYLES = [
  { key: 'academic', label: '学术书面' },
  { key: 'literal', label: '逐句直译' },
  { key: 'plain', label: '通俗平实' }
] as const
const TRANS_EXPORTS = [
  { key: 'mono', label: '单语 Markdown', desc: '只出译文' },
  { key: 'dual', label: '双语对照 Markdown', desc: '原文与译文成对' },
  { key: 'txt', label: '纯文本 TXT', desc: '贴到别处用' }
] as const
const PAPER_EXPORTS = [
  { key: 'gbt', label: 'GB/T 7714' },
  { key: 'apa', label: 'APA 7' },
  { key: 'mla', label: 'MLA 9' },
  { key: 'chicago', label: 'Chicago' },
  { key: 'ieee', label: 'IEEE' },
  { key: 'latex', label: 'LaTeX + BibTeX' },
  { key: 'bib', label: '仅 BibTeX' }
] as const

const SHORTCUTS: { keys: string; what: string }[] = [
  { keys: 'Ctrl + K', what: '命令面板：搜条目、开设置、新建' },
  { keys: 'Ctrl + ,', what: '打开 / 返回设置' },
  { keys: 'Esc', what: '关设置、关预览、关弹层' },
  { keys: 'Ctrl + B / I', what: '论文编辑：加粗 / 斜体' },
  { keys: 'Ctrl + Shift + C', what: '论文编辑：插入引用' },
  { keys: 'Ctrl + Enter', what: '翻译卡片：保存这一段' }
]

const GROUPS = ['通用', '外观', '模型与供应商', '写作与翻译', '数据', '诊断', '高级']

interface Section {
  id: string
  title: string
  group: string
  desc: string
  body: React.JSX.Element
}

export interface SettingsProps {
  cfg: AppConfig
  info: AppInfo | null
  onChange: (cfg: AppConfig) => void
  onSave: () => Promise<boolean>
  saved: boolean
  saveError?: string
  testing: boolean
  testResult: ChatResult | null
  onTest: () => void
  onPickProject: () => void
  onOpenData: () => void
  onIndexChanged?: () => void
  /** 返回工作台，回到进来时的那个模块 */
  onBack?: () => void
  /** 打开时落在哪个分区（外部跳转用，如模型选择器的「配置自定义模型」） */
  section?: string
  onSection?: (id: string) => void
  /** 资源管理独立于配置草稿，直接使用 preload 的资源 API。 */
  taskResources?: React.JSX.Element
}

export default function SettingsView(props: SettingsProps): React.JSX.Element {
  const { cfg, info, onChange, onSave, saved, testing, testResult, onTest, onPickProject, onOpenData } = props
  const [active, setActive] = useState(props.section ?? 'general')
  // 外部指定分区（如从模型选择器跳供应商页）时跟着切
  useEffect(() => {
    if (props.section) setActive(props.section)
  }, [props.section])
  const [q, setQ] = useState('')
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [stRunning, setStRunning] = useState(false)
  const [stItems, setStItems] = useState<SelfTestItem[] | null>(null)
  const [backup, setBackup] = useState<{ ok: boolean; text: string } | null>(null)
  const [pathAudit, setPathAudit] = useState<{
    installRoot: string
    dataRoot: string
    cacheRoot: string
    workspaceRoot: string
    pointer: string
    violations: string[]
    legacy: { path: string; exists: boolean; hint: string }[]
  } | null>(null)
  const [migrateMsg, setMigrateMsg] = useState('')

  useEffect(() => {
    void window.api.pathsAudit().then(setPathAudit)
  }, [])

  const doMigrate = async (): Promise<void> => {
    setMigrateMsg('复制中…只复制、不删除')
    const r = await window.api.migratePaths()
    setMigrateMsg(
      r.ok
        ? `已复制 ${r.files} 个文件到 ${r.to}，原目录保留；重启后生效`
        : `迁移失败：${r.error ?? '未知错误'}`
    )
  }

  const runSelfTest = async (): Promise<void> => {
    if (stRunning) return
    setStRunning(true)
    setStItems(null)
    try {
      setStItems(await window.api.runSelfTest('paper'))
    } finally {
      setStRunning(false)
    }
  }

  const doBackup = async (): Promise<void> => {
    setBackup({ ok: true, text: '备份中…' })
    const res = await window.api.backupData()
    setBackup(res.ok ? { ok: true, text: `已备份到 ${res.path}` } : { ok: false, text: `备份失败：${res.error}` })
  }

  // 改完停手 700ms 自动存；首次进页面不写盘，避免把内存里过期的配置回灌
  const firstRun = useRef(true)
  useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false
      return
    }
    const timer = setTimeout(() => { void onSave() }, 700)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cfg])

  /** 功能模型下拉的候选：对话 / 生图 / 视频 */
  const optionsOf = (
    kind: 'chat' | 'image' | 'video'
  ): { providerId: string; modelId: string; label: string; vision: boolean; reasoning: boolean }[] =>
    cfg.providers
      .filter((p) => p.enabled)
      .flatMap((p) =>
        (p.models ?? [])
          .filter((m) => m.enabled && (m.kind ?? 'chat') === kind)
          .map((m) => ({
            providerId: p.id,
            modelId: m.id,
            label: `${p.name} / ${m.label || m.id}`,
            vision: !!m.vision,
            reasoning: !!m.reasoning
          }))
      )
  const chatOptions = optionsOf('chat')
  const imageOptions = optionsOf('image')
  const videoOptions = optionsOf('video')
  const modelOf = (providerId?: string, modelId?: string) =>
    cfg.providers.flatMap((p) => p.models).find((m) => m.id === modelId) ?? null

  const row = (label: string, hint: string, control: React.JSX.Element): React.JSX.Element => (    <div className="set-row" key={label}>
      <div className="set-row-head">
        <div className="set-label">{label}</div>
        {hint && <div className="set-hint">{hint}</div>}
      </div>
      <div className="set-control">{control}</div>
    </div>
  )

  const sections: Section[] = useMemo(() => {
    return [
      ...(props.taskResources ? [{
        id: 'task-resources',
        group: '通用',
        title: '任务资源',
        desc: '管理技能、受信扩展与提示模板；显式使用资源命令，确认后再发送。',
        body: props.taskResources
      }] : []),
      {
        id: 'general',
        group: '通用',
        title: '常规',
        desc: '语言、默认工作目录与网络。这些对所有模块生效。',
        body: (
          <>
            {row(
              '界面语言',
              '当前只有简体中文，后续跟随系统语言',
              <Select value="zh" disabled>
                <option value="zh">简体中文</option>
              </Select>
            )}
            {row(
              '当前项目目录',
              '对话工具默认以这个目录为根，但不再限制绝对路径访问',
              <div className="set-inline">
                <span className="set-mono">{cfg.project || '未选择'}</span>
                <button className="btn ghost" onClick={onPickProject}>
                  选择目录
                </button>
              </div>
            )}
            {row(
              '默认工作目录',
              '只设置一条；未指定具体工作目录的任务都落到这里。默认使用系统文档目录下的黑猫工作区。',
              <div className="set-path-row">
                <input
                  className="set-input"
                  value={cfg.workspace.defaultRoot}
                  placeholder="输入工作目录，或使用选择目录按钮"
                  onChange={(e) => {
                    const value = e.target.value
                    onChange({ ...cfg, workspace: { defaultRoot: value, roots: value.trim() ? [value.trim()] : [] } })
                  }}
                  style={{ flex: 1, minWidth: 0, padding: '8px 10px', fontFamily: 'ui-monospace, monospace', fontSize: 12 }}
                />
                <button
                  className="btn ghost sm"
                  onClick={async () => {
                    const dir = await window.api.pickDir()
                    if (dir) onChange({ ...cfg, workspace: { defaultRoot: dir, roots: [dir] } })
                  }}
                >
                  选择目录
                </button>
                <button
                  className="btn ghost sm"
                  onClick={() =>
                    onChange({
                      ...cfg,
                      workspace: { defaultRoot: '', roots: [] }
                    })
                  }
                >
                  恢复默认
                </button>
              </div>
            )}
            {row(
              '网络代理',
              '只支持 HTTP/HTTPS 代理，留空直连；保存后立即生效，影响所有模型请求',
              <input
                value={cfg.network.proxyUrl}
                placeholder="http://127.0.0.1:7890"
                onChange={(e) => onChange({ ...cfg, network: { ...cfg.network, proxyUrl: e.target.value } })}
                style={{ width: '100%', padding: '8px 10px', fontFamily: 'ui-monospace, monospace', fontSize: 12 }}
              />
            )}
            {row(
              '思考档位',
              '支持推理的模型生效；工具失败会自动升到 high',
              <Select
                value={cfg.runtime.thinkingLevel}
                onChange={(e) => onChange({ ...cfg, runtime: { ...cfg.runtime, thinkingLevel: e.target.value as AppConfig['runtime']['thinkingLevel'] } })}
              >
                <option value="off">关闭</option>
                <option value="low">低</option>
                <option value="medium">中</option>
                <option value="high">高</option>
              </Select>
            )}
            {row(
              '新任务默认权限',
              '也能在对话页底部随时切换',
              <div className="perm-grid tight">
                {PERMISSIONS.map((p) => (
                  <button
                    key={p.key}
                    className={`perm-card ${cfg.permission === p.key ? 'on' : ''}`}
                    onClick={() => onChange({ ...cfg, permission: p.key })}
                  >
                    <span className="menu-title">{p.label}</span>
                    <span className="menu-desc">{p.desc}</span>
                  </button>
                ))}
              </div>
            )}
            {row(
              '快捷键',
              '常用几组，记不住就回来看',
              <div className="set-keys">
                {SHORTCUTS.map((s) => (
                  <div key={s.keys} className="set-key-row">
                    <kbd>{s.keys}</kbd>
                    <span>{s.what}</span>
                  </div>
                ))}
              </div>
            )}
          </>
        )
      },
      {
        id: 'appearance',
        group: '外观',
        title: '外观与布局',
        desc: '侧栏宽度、主题与字号。深色适合长时间写作，浅色适合白天与投影，也可跟随系统。',
        body: (
          <>
            {row(
              '侧栏宽度',
              '也可以在侧栏右边缘直接拖动',
              <div className="set-inline">
                <input
                  type="range"
                  min={208}
                  max={420}
                  value={cfg.ui.sidebarWidth}
                  onChange={(e) => onChange({ ...cfg, ui: { ...cfg.ui, sidebarWidth: Number(e.target.value) } })}
                />
                <span className="set-mono">{cfg.ui.sidebarWidth}px</span>
              </div>
            )}
            {row(
              '主题',
              '深色 / 浅色 / 跟随系统。浅色为转换后的整站浅色，图表与图片不受影响',
              <Select
                className="pv-fn-select"
                style={{ maxWidth: 180 }}
                value={cfg.ui.theme ?? 'dark'}
                onChange={(e) => {
                  const next = { ...cfg, ui: { ...cfg.ui, theme: e.target.value as 'dark' | 'light' | 'system' } }
                  onChange(next)
                  void onSave()
                }}
              >
                <option value="dark">深色</option>
                <option value="light">浅色</option>
                <option value="system">跟随系统</option>
              </Select>
            )}
            {row(
              '界面字号',
              '整体放大，不是只放大标题；标准 = 原来的观感，特大再往上加',
              <div className="set-inline">
                <Select
                  className="pv-fn-select"
                  style={{ maxWidth: 180 }}
                  value={String(cfg.ui.fontScale ?? 1.12)}
                  onChange={(e) => {
                    const next = { ...cfg, ui: { ...cfg.ui, fontScale: Number(e.target.value) } }
                    onChange(next)
                    void onSave()
                  }}
                >
                  <option value="1.02">小</option>
                  <option value="1.12">标准</option>
                  <option value="1.2">大</option>
                  <option value="1.28">特大</option>
                </Select>
              </div>
            )}
            {row('滚动条', '统一为 8px 悬浮细条，鼠标移上去才变亮', <span className="set-mono">全局生效</span>)}
          </>
        )
      },
      {
        id: 'model',
        group: '模型与供应商',
        title: '供应商与模型',
        desc: '一个供应商 = 一个端点 + 一把 Key + 一组模型。下面再定各工序的默认值。',
        body: (
          <>
            <ProvidersPane cfg={cfg} onChange={onChange} onCommit={onSave} />
            <div className="pv-defaults">
              <div className="pv-models-head">
                <span>功能模型</span>
                <span className="set-hint">每个功能单独指定模型和思考档，不再共用一套默认</span>
              </div>
              {SLOTS.map((s) => {
                const slot = cfg.defaults[s.key]
                const cur = `${slot.providerId}|${slot.modelId}`
                const value = chatOptions.some((o) => `${o.providerId}|${o.modelId}` === cur) ? cur : ''
                const canThink = chatOptions.find((o) => `${o.providerId}|${o.modelId}` === cur)?.reasoning ?? false
                return (
                  <div className="pv-default-row" key={s.key}>
                    <div className="pv-default-text">
                      <span className="set-label">{s.label}</span>
                      <span className="set-hint">{s.desc}</span>
                      {/* 上下文/输出这类信息从聊天选择器挪到这里：只在设置页展示，选模型时不打扰 */}
                      {(() => {
                        const m = slot.modelId ? modelOf(slot.providerId, slot.modelId) : null
                        if (!m) return null
                        return (
                          <span className="set-hint set-caps">
                            上下文 {Math.round((m.contextWindow ?? 0) / 1000)}k · 输出{' '}
                            {Math.round((m.maxOutput ?? 0) / 1000)}k
                            {m.reasoning ? ' · 推理' : ''}
                            {m.vision ? ' · 视觉' : ''}
                          </span>
                        )
                      })()}
                    </div>
                    <div className="pv-default-controls">
                      <Select
                        className="pv-fn-select"
                        value={value}
                        onChange={(e) => {
                          const [providerId, modelId] = e.target.value.split('|')
                          // 空 = 自动：显式写空串，主进程不会再用旧值把它填回来
                          if (!providerId) {
                            onChange({
                              ...cfg,
                              defaults: { ...cfg.defaults, [s.key]: { ...slot, providerId: '', modelId: '' } }
                            })
                            return
                          }
                          onChange({
                            ...cfg,
                            defaults: { ...cfg.defaults, [s.key]: { ...slot, providerId, modelId } }
                          })
                        }}
                      >
                        <option value="">自动（排序第一个可用模型）</option>
                        {cfg.providers
                          .filter((p) => p.enabled)
                          .map((p) => {
                            const models = p.models.filter((m) => m.enabled && (m.kind ?? 'chat') === 'chat')
                            if (!models.length) return null
                            return (
                              <optgroup key={p.id} label={p.name || p.id}>
                                {models.map((m) => (
                                  <option key={m.id} value={`${p.id}|${m.id}`}>
                                    {m.label || m.id}
                                    {s.key === 'vision' && !m.vision ? '（未标视觉）' : ''}
                                  </option>
                                ))}
                              </optgroup>
                            )
                          })}
                      </Select>
                      <Select
                        className="pv-fn-think"
                        disabled={!canThink}
                        title={canThink ? '本功能的思考档，不影响其他功能' : '该模型未声明推理能力'}
                        value={canThink ? (slot.thinking ?? cfg.runtime.thinkingLevel) : 'off'}
                        onChange={(e) =>
                          onChange({
                            ...cfg,
                            defaults: {
                              ...cfg.defaults,
                              [s.key]: { ...slot, thinking: e.target.value as AppConfig['runtime']['thinkingLevel'] }
                            }
                          })
                        }
                      >
                        {canThink ? (
                          (['off', 'low', 'medium', 'high'] as const).map((k) => (
                            <option key={k} value={k}>
                              {THINK_LABEL[k]}
                            </option>
                          ))
                        ) : (
                          <option value="off">不适用</option>
                        )}
                      </Select>
                    </div>
                  </div>
                )
              })}
              {(cfg.legacyRefs?.length ?? 0) > 0 && (
                <div className="pv-legacy">
                  <div className="pv-models-head">
                    <span>曾被引用、现已不存在</span>
                    <span className="set-hint">这些槽位已自动改为「自动」，这里只读备查，不能改回去</span>
                  </div>
                  {(cfg.legacyRefs ?? []).map((r) => (
                    <div className="pv-default-row" key={`${r.where}-${r.providerId}-${r.modelId}`}>
                      <div className="pv-default-text">
                        <span className="set-label">{LEGACY_WHERE[r.where] ?? r.where}</span>
                        <span className="set-hint set-mono">
                          {r.providerId} / {r.modelId}
                        </span>
                      </div>
                      <div className="pv-default-controls">
                        <span className="set-mono">已不存在 · 只读</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              <div className="pv-default-row">
                <div className="pv-default-text">
                  <span className="set-label">生图</span>
                  <span className="set-hint">生成工作台默认的生图模型，只列用途=生图的模型</span>
                </div>
                <div className="pv-default-controls">
                  <Select
                    className="pv-fn-select"
                    value={
                      cfg.media?.imageModel
                        ? `${cfg.media.imageModel.providerId}|${cfg.media.imageModel.modelId}`
                        : ''
                    }
                    onChange={(e) => {
                      const [providerId, modelId] = e.target.value.split('|')
                      onChange({
                        ...cfg,
                        media: {
                          ...cfg.media,
                          imageModel: providerId ? { ...cfg.media.imageModel, providerId, modelId } : undefined
                        }
                      })
                    }}
                  >
                    <option value="">自动选第一个可用</option>
                    {imageOptions.map((o) => (
                      <option key={`${o.providerId}|${o.modelId}`} value={`${o.providerId}|${o.modelId}`}>
                        {o.label}
                      </option>
                    ))}
                  </Select>
                  <Select className="pv-fn-think" disabled title="生成模型不适用思考档">
                    <option>不适用</option>
                  </Select>
                </div>
              </div>
              <div className="pv-default-row">
                <div className="pv-default-text">
                  <span className="set-label">视频</span>
                  <span className="set-hint">生成工作台默认的视频模型；必须在供应商里把用途改成「视频」</span>
                </div>
                <div className="pv-default-controls">
                  <Select
                    className="pv-fn-select"
                    value={
                      cfg.media?.videoModel
                        ? `${cfg.media.videoModel.providerId}|${cfg.media.videoModel.modelId}`
                        : ''
                    }
                    onChange={(e) => {
                      const [providerId, modelId] = e.target.value.split('|')
                      onChange({
                        ...cfg,
                        media: {
                          ...cfg.media,
                          videoModel: providerId ? { ...cfg.media.videoModel, providerId, modelId } : undefined
                        }
                      })
                    }}
                  >
                    <option value="">自动选第一个可用</option>
                    {videoOptions.map((o) => (
                      <option key={`${o.providerId}|${o.modelId}`} value={`${o.providerId}|${o.modelId}`}>
                        {o.label}
                      </option>
                    ))}
                  </Select>
                  <Select className="pv-fn-think" disabled title="生成模型不适用思考档">
                    <option>不适用</option>
                  </Select>
                </div>
              </div>
            </div>
            <div className="pv-selftest">
              <div className="pv-models-head">
                <span>AI 自检</span>
                <span className="set-hint">对「论文」默认模型跑四项：连通、JSON、长上下文、流式</span>
              </div>
              <div className="st-actions">
                <button className="btn ghost sm" disabled={stRunning} onClick={() => void runSelfTest()}>
                  {stRunning ? '自检中，最长约两分钟…' : '运行自检'}
                </button>
                {stItems && (
                  <span className={`st-sum ${stItems.every((i) => i.ok) ? 'ok' : 'bad'}`}>
                    {stItems.filter((i) => i.ok).length}/{stItems.length} 通过
                  </span>
                )}
              </div>
              {stItems && (
                <div className="st-grid">
                  {stItems.map((it) => (
                    <div key={it.key} className={`st-card ${it.ok ? 'ok' : 'bad'}`}>
                      <div className="st-head">
                        <span>{it.label}</span>
                        <span>
                          {it.ok ? '通过' : '未过'} · {it.ms}ms
                        </span>
                      </div>
                      <div className="st-detail">{it.detail}</div>
                    </div>
                  ))}
                </div>
              )}
              {!stItems && !stRunning && (
                <div className="set-hint">
                  自检会真的发四次请求（含一次约 8k 字的长上下文），不占用论文内容；四项都过再开始写作更稳。
                </div>
              )}
            </div>
          </>
        )
      },
      {
        id: 'runtime',
        group: '高级',
        title: '运行与请求',
        desc: '面向排障与定制的工程参数；不确定时保留默认值。采样与请求头必须是有效 JSON。',
        body: (
          <>
            {row(
              '缓存保留',
              'Anthropic 等支持 prompt cache 的端点生效：none / short / long',
              <Select
                value={cfg.runtime.cacheRetention}
                onChange={(e) => onChange({ ...cfg, runtime: { ...cfg.runtime, cacheRetention: e.target.value as AppConfig['runtime']['cacheRetention'] } })}
              >
                <option value="none">不缓存</option>
                <option value="short">短缓存</option>
                <option value="long">长缓存</option>
              </Select>
            )}
            {row(
              '传输',
              '支持多传输的 provider 生效：auto / SSE / WebSocket',
              <Select
                value={cfg.runtime.transport}
                onChange={(e) => onChange({ ...cfg, runtime: { ...cfg.runtime, transport: e.target.value as AppConfig['runtime']['transport'] } })}
              >
                <option value="auto">自动</option>
                <option value="sse">SSE</option>
                <option value="websocket">WebSocket</option>
                <option value="websocket-cached">WebSocket 缓存</option>
              </Select>
            )}
            {row(
              '采样参数',
              'JSON 对象，直接透传给 pi Models，例如 {"top_p":0.9,"frequency_penalty":0.2}',
              <textarea
                value={cfg.runtime.sampling}
                rows={3}
                onChange={(e) => onChange({ ...cfg, runtime: { ...cfg.runtime, sampling: e.target.value } })}
                style={{ width: '100%', padding: '8px 10px', fontFamily: 'ui-monospace, monospace', fontSize: 12 }}
              />
            )}
            {row(
              '按思考档采样',
              'JSON 对象，键是 off/low/medium/high，值为该档位的采样参数',
              <textarea
                value={cfg.runtime.samplingByThinking}
                rows={3}
                placeholder={'{"high":{"top_p":0.8}}'}
                onChange={(e) => onChange({ ...cfg, runtime: { ...cfg.runtime, samplingByThinking: e.target.value } })}
                style={{ width: '100%', padding: '8px 10px', fontFamily: 'ui-monospace, monospace', fontSize: 12 }}
              />
            )}
            {row(
              '单轮回合上限',
              '达到后主动收束，避免无人值守空转',
              <input
                type="number"
                min={1}
                max={200}
                value={cfg.runtime.maxTurns}
                onChange={(e) => onChange({ ...cfg, runtime: { ...cfg.runtime, maxTurns: Math.max(1, Number(e.target.value) || 30) } })}
                style={{ width: 100 }}
              />
            )}
            {row(
              '单任务 token 预算',
              '输入 + 输出超过后收束',
              <input
                type="number"
                min={10000}
                step={10000}
                value={cfg.runtime.tokenBudget}
                onChange={(e) => onChange({ ...cfg, runtime: { ...cfg.runtime, tokenBudget: Math.max(10000, Number(e.target.value) || 2000000) } })}
                style={{ width: 140 }}
              />
            )}
            {row(
              '插话 / 追加队列',
              'one-at-a-time 一次只注入一条，all 一次全部注入',
              <div className="set-inline">
                <Select
                  value={cfg.runtime.steeringMode}
                  onChange={(e) => onChange({ ...cfg, runtime: { ...cfg.runtime, steeringMode: e.target.value as AppConfig['runtime']['steeringMode'] } })}
                >
                  <option value="one-at-a-time">插话：逐条</option>
                  <option value="all">插话：全部</option>
                </Select>
                <Select
                  value={cfg.runtime.followUpMode}
                  onChange={(e) => onChange({ ...cfg, runtime: { ...cfg.runtime, followUpMode: e.target.value as AppConfig['runtime']['followUpMode'] } })}
                >
                  <option value="one-at-a-time">追加：逐条</option>
                  <option value="all">追加：全部</option>
                </Select>
              </div>
            )}
            {row(
              '遥测',
              '关闭后仍写成本账本，但不写运行 trace',
              <label className="set-inline">
                <input
                  type="checkbox"
                  checked={cfg.runtime.telemetry}
                  onChange={(e) => onChange({ ...cfg, runtime: { ...cfg.runtime, telemetry: e.target.checked } })}
                />
                <span className="set-hint">记录每轮 span</span>
              </label>
            )}
            {row(
              '缓存预热',
              '后台预热暂不可用：当前无法计入任务预算与费用。正常请求仍可使用缓存。',
              <label className="set-inline">
                <input type="checkbox" checked={false} disabled />
                <span className="set-hint">后台预热已停用</span>
              </label>
            )}
            {row(
              '附加请求头',
              'JSON 对象，每个请求都会带上；用于企业网关、追踪或路由',
              <textarea
                value={cfg.runtime.headers}
                rows={3}
                placeholder={'{"x-gateway-key":"..."}'}
                onChange={(e) => onChange({ ...cfg, runtime: { ...cfg.runtime, headers: e.target.value } })}
                style={{ width: '100%', padding: '8px 10px', fontFamily: 'ui-monospace, monospace', fontSize: 12 }}
              />
            )}
            {row(
              '远程运行时',
              '把模型请求转发到自建 proxy；本机只做 UI 与工具',
              <div className="set-inline" style={{ flexWrap: 'wrap', gap: 8 }}>
                <label className="set-inline">
                  <input
                    type="checkbox"
                    checked={cfg.runtime.remoteMode}
                    onChange={(e) => onChange({ ...cfg, runtime: { ...cfg.runtime, remoteMode: e.target.checked } })}
                  />
                  <span className="set-hint">启用</span>
                </label>
                <input
                  value={cfg.runtime.remoteUrl}
                  placeholder="https://proxy.example.com"
                  onChange={(e) => onChange({ ...cfg, runtime: { ...cfg.runtime, remoteUrl: e.target.value } })}
                  style={{ flex: 1, minWidth: 220 }}
                />
                <input
                  value={cfg.runtime.remoteToken}
                  placeholder="auth token"
                  type="password"
                  onChange={(e) => onChange({ ...cfg, runtime: { ...cfg.runtime, remoteToken: e.target.value } })}
                  style={{ width: 180 }}
                />
              </div>
            )}
          </>
        )
      },
      {
        id: 'pi-models',
        group: '高级',
        title: 'Pi 模型中心',
        desc: 'pi 内置的 43 家 provider 与模型目录，填 Key 后可直接设为默认。',
        body: <PiModelPane cfg={cfg} onChange={onChange} />
      },
      {
        id: 'mcp',
        group: '高级',
        title: 'MCP 服务器',
        desc: '接入外部工具服务器，连上后工具自动出现在对话里，可被模型直接调用。',
        body: <McpPane cfg={cfg} onChange={onChange} />
      },
      {
        id: 'writing',
        group: '写作与翻译',
        title: '写作与翻译',
        desc: '论文与翻译的默认值，打开对应页面时直接用，不必每次调。',
        body: (
          <>
            {row(
              '默认目标字数',
              '分节写作时的默认档位，写作前还能改',
              <Select
                value={cfg.paper.words}
                onChange={(e) => onChange({ ...cfg, paper: { ...cfg.paper, words: Number(e.target.value) } })}
              >
                {[300, 600, 900, 1200].map((n) => (
                  <option key={n} value={n}>
                    {n} 字
                  </option>
                ))}
              </Select>
            )}
            {row(
              '默认引用样式',
              '导出面板的默认选项',
              <Select
                value={cfg.paper.exportStyle}
                onChange={(e) =>
                  onChange({ ...cfg, paper: { ...cfg.paper, exportStyle: e.target.value as AppConfig['paper']['exportStyle'] } })
                }
              >
                {PAPER_EXPORTS.map((x) => (
                  <option key={x.key} value={x.key}>
                    {x.label}
                  </option>
                ))}
              </Select>
            )}
            {row(
              '翻译目标语言',
              '新建翻译时的默认译文语言，可下拉选常用语言或自定义输入',
              <LangSelect
                value={cfg.translate.target}
                label=""
                onChange={(lang) => onChange({ ...cfg, translate: { ...cfg.translate, target: lang } })}
              />
            )}
            {row(
              '翻译风格',
              '学术书面适合论文，逐句直译适合对照校读',
              <Select
                value={cfg.translate.style}
                onChange={(e) =>
                  onChange({ ...cfg, translate: { ...cfg.translate, style: e.target.value as AppConfig['translate']['style'] } })
                }
              >
                {STYLES.map((s) => (
                  <option key={s.key} value={s.key}>
                    {s.label}
                  </option>
                ))}
              </Select>
            )}
            {row(
              '并发路数',
              '同时翻译的段落数，端点限流时调低',
              <Select
                value={cfg.translateConcurrency}
                onChange={(e) => onChange({ ...cfg, translateConcurrency: Number(e.target.value) })}
              >
                {[1, 2, 3, 4, 5, 6, 8].map((n) => (
                  <option key={n} value={n}>
                    {n} 路
                  </option>
                ))}
              </Select>
            )}
            {row(
              '翻译导出格式',
              '导出按钮的默认项，导出时仍可临时改',
              <Select
                value={cfg.translate.exportFormat}
                onChange={(e) =>
                  onChange({
                    ...cfg,
                    translate: { ...cfg.translate, exportFormat: e.target.value as AppConfig['translate']['exportFormat'] }
                  })
                }
              >
                {TRANS_EXPORTS.map((x) => (
                  <option key={x.key} value={x.key}>
                    {x.label}
                  </option>
                ))}
              </Select>
            )}
            {row(
              '术语层优先级',
              '同一术语在多层出现时按这个顺序取；翻译页术语库里也能逐条裁决',
              <span className="set-mono">项目 → 全局 → 文档</span>
            )}
          </>
        )
      },
      {
        id: 'data',
        group: '数据',
        title: '数据与备份',
        desc: '安装目录只读；运行时缓存、业务数据、工作区分开存放。迁移只复制、不删除。',
        body: (
          <>
            {row('版本', '', <span className="set-mono">v{info?.version ?? '-'}</span>)}
            {row(
              '安装目录（只读）',
              '程序文件在这里；应用、Agent、迁移都不会写入或删除这里的任何东西',
              <span className="set-mono">{pathAudit?.installRoot ?? info?.installRoot ?? '-'}</span>
            )}
            {row(
              '数据目录',
              '会话、论文、翻译文档、术语库、图片、视频、任务都在这里',
              <div className="set-inline">
                <span className="set-mono">{pathAudit?.dataRoot ?? info?.dataDir ?? '-'}</span>
                <button className="btn ghost" onClick={onOpenData}>
                  打开目录
                </button>
              </div>
            )}
            {row(
              '缓存目录',
              'Chromium 运行时、日志、崩溃转储；可随时清理，不影响业务数据',
              <span className="set-mono">{pathAudit?.cacheRoot ?? '-'}</span>
            )}
            {row('数据指针', '记录数据目录的绝对路径；换安装位置也回到同一份数据', <span className="set-mono">{pathAudit?.pointer ?? '-'}</span>)}
            {pathAudit?.violations.length ? (
              row(
                '路径自检',
                '发现不符合边界的位置，先迁移再继续使用',
                <span className="set-hint bad">{pathAudit.violations.join('；')}</span>
              )
            ) : (
              row('路径自检', '安装目录内没有数据目录', <span className="diag-pill ok">通过</span>)
            )}
            {pathAudit?.legacy.some((x) => x.exists) &&
              row(
                '旧目录（保留）',
                '旧版本留下的数据；已复制到新位置，原目录未删除',
                <div className="set-col">
                  {pathAudit.legacy
                    .filter((x) => x.exists)
                    .map((x) => (
                      <span className="set-mono" key={x.path}>
                        {x.path} — {x.hint}
                      </span>
                    ))}
                </div>
              )}
            {row(
              '迁移数据',
              '把当前数据复制到标准位置，校验后切换指针；源目录保留，不删除',
              <div className="set-inline">
                <button className="btn ghost" onClick={() => void doMigrate()}>
                  复制并切换
                </button>
                {migrateMsg && <span className="set-hint">{migrateMsg}</span>}
              </div>
            )}
            {row(
              '一键备份',
              '把数据目录复制到其中的 backups/时间戳，不压缩、可直接拷走',
              <div className="set-inline">
                <button className="btn ghost" onClick={() => void doBackup()}>
                  立即备份
                </button>
                <button className="btn ghost" onClick={() => void window.api.openBackups()}>
                  打开备份目录
                </button>
                {backup && <span className={`diag-pill ${backup.ok ? 'ok' : 'bad'}`}>{backup.text}</span>}
              </div>
            )}
            <TrashSection onChanged={() => props.onIndexChanged?.()} />
          </>
        )
      },
      {
        id: 'usage',
        group: '数据',
        title: '用量与成本',
        desc: '每次请求的 token 与估算花费，按任务和模型拆开看。',
        body: <UsagePane />
      },
      {
        id: 'traces',
        group: '高级',
        title: '运行 Trace',
        desc: '看每轮对话的工具调用、错误和耗时，排查慢在哪里。',
        body: <TracePane />
      },
      {
        id: 'diag',
        group: '诊断',
        title: '诊断',
        desc: '出问题时先看这里：连通性、最近失败、日志尾。',
        body: <DiagPane info={info} testing={testing} testResult={testResult} onTest={onTest} />
      }
    ]
  }, [cfg, info, testResult, testing, onChange, onOpenData, onPickProject, onTest, onSave, stItems, stRunning, backup, props.taskResources])

  const filtered = useMemo(() => {
    const key = q.trim().toLowerCase()
    if (!key) return sections
    return sections.filter(
      (s) => s.title.toLowerCase().includes(key) || s.desc.toLowerCase().includes(key) || s.group.toLowerCase().includes(key)
    )
  }, [sections, q])

  const current = filtered.find((s) => s.id === active) ?? filtered[0] ?? sections[0]

  return (
    <div className="mod">
      <aside className="set-side">
        <div className="set-side-head">
          {props.onBack && (
            <button type="button" className="set-back" onClick={props.onBack}>
              <span aria-hidden="true">←</span> 返回工作台
            </button>
          )}
          <div className="set-side-title">设置</div>
        </div>
        <div className="side-search">
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索设置" />
        </div>
        <div className="set-nav">
          {GROUPS.map((g) => {
            const list = filtered.filter((s) => s.group === g)
            if (list.length === 0) return null
            const items = list.map((s) => (
              <button
                key={s.id}
                className={`set-nav-item ${current?.id === s.id ? 'on' : ''}`}
                onClick={() => {
                  setActive(s.id)
                  props.onSection?.(s.id)
                }}
              >
                {s.title}
              </button>
            ))
            if (g === '高级') {
              const autoOpen = Boolean(q.trim()) || list.some((s) => s.id === active)
              const expanded = advancedOpen || autoOpen
              return (
                <details
                  key={g}
                  className="set-nav-group set-nav-advanced"
                  open={expanded}
                  onToggle={(event) => {
                    if (!autoOpen) setAdvancedOpen(event.currentTarget.open)
                  }}
                >
                  <summary className="set-nav-advanced-trigger">
                    <span>高级</span>
                    <span className="set-nav-advanced-count">{list.length}</span>
                  </summary>
                  {expanded ? items : null}
                </details>
              )
            }
            return (
              <div key={g} className="set-nav-group">
                <div className="set-nav-label">{g}</div>
                {items}
              </div>
            )
          })}
          {filtered.length === 0 && <div className="set-hint">没有匹配的设置项</div>}
        </div>
        <div className="set-side-foot status-indicator" data-status-kind="save" data-state={props.saveError ? 'error' : saved ? 'saved' : 'idle'} role="status" aria-live="polite">
          {props.saveError || (saved ? '保存状态：已自动保存' : '保存状态：改动会自动保存')}
        </div>
      </aside>
      <section className="main set-main">
        <div className="set-body scroll">
          {current && (
            <>
              <h1>{current.title}</h1>
              <p className="set-desc">{current.desc}</p>
              <div className="set-card">{current.body}</div>
            </>
          )}
        </div>
      </section>
    </div>
  )
}






