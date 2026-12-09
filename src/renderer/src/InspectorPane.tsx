import { useMemo, useState, useEffect } from 'react'
import type { AppConfig, ModelRef, PermissionMode } from './types'
import ModelPicker from './ModelPicker'
import { contextBreakdown, formatPercent, formatTokenCount, type ContextUsage } from '../../shared/contextUsage'

export interface InspectorTool {
  id: string
  name: string
  args: unknown
  status: 'running' | 'done' | 'error'
  durationMs?: number
}

export interface InspectorMsg {
  id: string
  role: string
  content: string
  tools: InspectorTool[]
  usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number }
}

export interface InspectorProps {
  cfg: AppConfig
  title: string
  projectName: string
  projectColor: string
  workspaceDir: string
  modelRef: ModelRef | null
  permission: PermissionMode
  messages: InspectorMsg[]
  usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number }
  /** 与输入区 CtxMeter 同一份账本，检查器不再自己算 */
  context: ContextUsage
  busy: boolean
  onPickModel: (ref: ModelRef) => void
  onManageModels: () => void
  onOpenPath: (dir: string) => void
  /** 收起检查器，右侧留一个竖条入口 */
  onClose?: () => void
}

const PERM_LABEL: Record<PermissionMode, string> = {
  plan: '计划模式',
  confirm: '变更前确认',
  auto: '自主模式',
  full: '完全访问'
}

const READ_TOOLS = /^(read_file|read_text|list_dir|glob|grep|extract_text|file_read|ocr)/i
const WRITE_TOOLS = /^(write_file|edit_file|replace_in_file|apply_patch|move_file|delete_file|copy_file|mkdir)/i

/** 从工具参数里挖出路径：不同工具字段名不统一，能认的都认 */
function pathOf(args: unknown): string {
  if (!args || typeof args !== 'object') return ''
  const o = args as Record<string, unknown>
  for (const key of ['path', 'file', 'filePath', 'file_path', 'target', 'dir', 'source', 'from']) {
    const v = o[key]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  if (Array.isArray(o.files)) {
    const first = o.files.find((f) => typeof f === 'string')
    if (typeof first === 'string') return first
  }
  return ''
}

function baseName(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? p
}

/** 只留最后两段路径：同一目录下多个同名文件也分得清 */
function tailPath(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean)
  return parts.slice(-2).join('\\') || p
}

export default function InspectorPane(props: InspectorProps): React.JSX.Element {
  const { cfg, title, projectName, projectColor, workspaceDir, modelRef, permission, messages, usage, context, busy } = props
  const [copied, setCopied] = useState('')

  const stats = useMemo(() => {
    let toolCalls = 0
    let failed = 0
    const read = new Map<string, number>()
    const write = new Map<string, number>()
    const recent: InspectorTool[] = []
    for (const m of messages) {
      for (const t of m.tools) {
        toolCalls += 1
        if (t.status === 'error') failed += 1
        const p = pathOf(t.args)
        if (p) {
          if (WRITE_TOOLS.test(t.name)) write.set(p, (write.get(p) ?? 0) + 1)
          else if (READ_TOOLS.test(t.name)) read.set(p, (read.get(p) ?? 0) + 1)
        }
        recent.push(t)
      }
    }
    return {
      rounds: messages.filter((m) => m.role === 'user').length,
      toolCalls,
      failed,
      read: [...read.entries()],
      write: [...write.entries()],
      recent: recent.slice(-8).reverse()
    }
  }, [messages])

  const total = usage.input + usage.output + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
  const tokenText = total >= 10000 ? formatTokenCount(total) : String(total)

  const [tree, setTree] = useState<Record<string, { name: string; path: string; dir: boolean }[]>>({})

  useEffect(() => {
    // 工作目录树（6-15）：先列一层，展开时再列子目录，避免一次扫全盘
    if (!workspaceDir) return
    let alive = true
    void window.api.workspaceList(workspaceDir).then((r) => {
      if (alive) setTree((t) => ({ ...t, [workspaceDir]: r.entries }))
    })
    return () => {
      alive = false
    }
  }, [workspaceDir])

  const expandDir = async (p: string): Promise<void> => {
    if (tree[p]) {
      setTree((t) => {
        const next = { ...t }
        delete next[p]
        return next
      })
      return
    }
    const r = await window.api.workspaceList(p)
    setTree((t) => ({ ...t, [p]: r.entries }))
  }

  const renderTree = (dir: string, depth: number): React.JSX.Element => {
    const entries = tree[dir] ?? []
    if (entries.length === 0) return <div className="insp-hint">空目录</div>
    return (
      <>
        {entries.map((e) =>
          e.dir ? (
            <div key={e.path}>
              <button className="insp-file" onClick={() => void expandDir(e.path)} title={e.path}>
                <span className="insp-file-name">
                  {'　'.repeat(depth)}
                  {tree[e.path] ? '▾' : '▸'} {e.name}
                </span>
              </button>
              {tree[e.path] && depth < 2 ? renderTree(e.path, depth + 1) : null}
            </div>
          ) : (
            <button key={e.path} className="insp-file" onClick={() => void copy(e.path)} title={e.path}>
              <span className="insp-file-name">
                {'　'.repeat(depth)}
                {e.name}
              </span>
              <span className="insp-file-act">{copied === e.path ? '已复制' : '复制路径'}</span>
            </button>
          )
        )}
      </>
    )
  }

  const copy = async (text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(text)
      setTimeout(() => setCopied(''), 1400)
    } catch {
      /* 剪贴板不可用时静默失败，不影响阅读 */
    }
  }

  return (
    <aside className="insp">
      <div className="insp-head">
        <span className="insp-title">{title || '未命名任务'}</span>
        <span className={`insp-state ${busy ? 'run' : ''}`}>{busy ? '运行中' : '待命'}</span>
        {props.onClose && (
          <button className="insp-close" title="收起检查器" onClick={props.onClose}>
            »
          </button>
        )}
      </div>

      <div className="insp-scroll">
        <div className="insp-sec">
          <div className="insp-sec-title">运行位置</div>
          <div className="insp-row">
            <span className="insp-k">课题</span>
            <span className="insp-v">
              {projectName ? (
                <>
                  <span className="ctx-dot" style={{ background: projectColor }} />
                  {projectName}
                </>
              ) : (
                '未归类任务'
              )}
            </span>
          </div>
          <div className="insp-row">
            <span className="insp-k">目录</span>
            <span className="insp-v mono ellipsis" title={workspaceDir || cfg.project}>
              {workspaceDir ? baseName(workspaceDir) : baseName(cfg.project) || '默认目录'}
            </span>
          </div>
          <div className="insp-row">
            <span className="insp-k">路径</span>
            <button className="insp-link" onClick={() => props.onOpenPath(workspaceDir || cfg.project)}>
              打开文件夹
            </button>
          </div>
          <div className="insp-row">
            <span className="insp-k">权限</span>
            <span className="insp-v">{PERM_LABEL[permission]}</span>
          </div>
        </div>

        <div className="insp-sec">
          <div className="insp-sec-title">
            工作目录
            <span className="insp-count">{(tree[workspaceDir] ?? []).length} 项</span>
          </div>
          {workspaceDir ? renderTree(workspaceDir, 0) : <div className="insp-hint">这条任务还没有工作目录</div>}
          {workspaceDir && (
            <div className="insp-hint">点文件夹展开（两层），点文件复制绝对路径；改过的文件在下方向「文件足迹」里带 diff 预览。</div>
          )}
        </div>

        <div className="insp-sec">
          <div className="insp-sec-title">当前模型</div>
          <div className="insp-model">
            <ModelPicker
              cfg={cfg}
              value={modelRef}
              fallback={cfg.defaults.chat}
              onPick={props.onPickModel}
              onManage={props.onManageModels}
            />
          </div>
          <div className="insp-hint">{modelRef ? '本任务单独指定，不影响默认' : '跟随「对话」默认模型'}</div>
        </div>

        <div className="insp-sec">
          <div className="insp-sec-title">
            Pi 上下文
            <span className="insp-count">{context.promptTokens > 0 ? formatPercent(context.percent) : '—'}</span>
          </div>
          <div className="ctx-bar">
            <i
              style={{
                width: `${context.promptTokens > 0 ? Math.max(context.percent, 1) : 0}%`
              }}
            />
          </div>
          <div className="insp-hint">
            {context.promptTokens > 0
              ? `已用 ${context.promptTokens.toLocaleString()} / ${context.window.toLocaleString()} tokens · 历史 ${messages.length} 条`
              : `等待本轮请求 · 窗口 ${context.window.toLocaleString()} tokens · 历史 ${messages.length} 条`}
          </div>
          {context.promptTokens > 0 && (
            <div className="insp-hint">{contextBreakdown(context)}</div>
          )}
        </div>

        <div className="insp-sec">
          <div className="insp-sec-title">本次任务</div>
          <div className="insp-grid">
            <div className="insp-stat">
              <span className="insp-num">{stats.rounds}</span>
              <span className="insp-cap">轮提问</span>
            </div>
            <div className="insp-stat">
              <span className="insp-num">{stats.toolCalls}</span>
              <span className="insp-cap">次工具</span>
            </div>
            <div className="insp-stat">
              <span className={`insp-num ${stats.failed > 0 ? 'warn' : ''}`}>{stats.failed}</span>
              <span className="insp-cap">次失败</span>
            </div>
            <div className="insp-stat">
              <span className="insp-num">{tokenText}</span>
              <span className="insp-cap">token</span>
            </div>
          </div>
        </div>

        <div className="insp-sec">
          <div className="insp-sec-title">
            文件足迹
            <span className="insp-count">
              {stats.read.length} 读 / {stats.write.length} 写
            </span>
          </div>
          {stats.read.length === 0 && stats.write.length === 0 && (
            <div className="insp-hint">这个任务还没碰过文件。读过和改过的东西会列在这里，方便回头核对。</div>
          )}
          {stats.write.length > 0 && (
            <>
              <div className="insp-sub">改动过</div>
              {stats.write.map(([p, n]) => (
                <button key={p} className="insp-file" onClick={() => copy(p)} title={p}>
                  <span className="insp-file-name">{tailPath(p)}</span>
                  {n > 1 && <span className="insp-file-n">×{n}</span>}
                  <span className="insp-file-act">{copied === p ? '已复制' : '复制路径'}</span>
                </button>
              ))}
            </>
          )}
          {stats.read.length > 0 && (
            <>
              <div className="insp-sub">读过</div>
              {stats.read.map(([p, n]) => (
                <button key={p} className="insp-file" onClick={() => copy(p)} title={p}>
                  <span className="insp-file-name">{tailPath(p)}</span>
                  {n > 1 && <span className="insp-file-n">×{n}</span>}
                  <span className="insp-file-act">{copied === p ? '已复制' : '复制路径'}</span>
                </button>
              ))}
            </>
          )}
        </div>

        <div className="insp-sec">
          <div className="insp-sec-title">最近动作</div>
          {stats.recent.length === 0 && <div className="insp-hint">还没有工具调用。</div>}
          {stats.recent.map((t) => (
            <div key={t.id} className="insp-tool">
              <span className={`insp-dot ${t.status}`} />
              <span className="insp-tool-name">{t.name}</span>
              <span className="insp-tool-meta">{t.durationMs ? `${t.durationMs}ms` : ''}</span>
            </div>
          ))}
        </div>
      </div>
    </aside>
  )
}

