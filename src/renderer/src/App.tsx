import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type {
  AgentEvent,
  AppConfig,
  AppInfo,
  ChatResult,
  ItemType,
  ModelRef,
  PermissionMode,
  Project,
  QueueSnapshot,
  SessionSnapshot,
  Snippet,
  Usage,
  WorkItem
} from './types'
import TranslateView from './TranslateView'
import PaperView from './PaperView'
import SettingsView from './SettingsView'
import { uuidv7 } from '@earendil-works/pi-ai/utils/uuid'
import ModelPicker from './ModelPicker'
import InspectorPane from './InspectorPane'
import StreamText from './StreamText'
import ProjectHome from './ProjectHome'
import CommandPalette from './CommandPalette'
import logoSrc from './assets/logo.svg'
import JobsPanel from './JobsPanel'
import Sidebar from './Sidebar'
import CtxMeter from './CtxMeter'
import GenWorkbench from './GenWorkbench'
import TaskConsole, { RunTrace } from './TaskConsole'
import InstructionQueue from './InstructionQueue'
import SessionTree from './SessionTree'
import SessionNodeTree from './SessionNodeTree'
import SessionCompactionControl from './SessionCompactionControl'
import type { SessionCompaction } from './types'
import SessionMigration from './SessionMigration'
import type { SessionTreeNavigationRequest } from './types'
import TaskResourcesPanel from './TaskResourcesPanel'
import ConfirmChangePreview from './ConfirmChangePreview'
import { appendRunningInstruction, commitHistoryRewind, withdrawInstruction } from './taskControls'
import { contentTitle, currentWorkItem, hasChatModel, isPlaceholderTitle, nameWorkItems, taskWorkItem } from './navigation'
import type { TaskRun } from '../../shared/taskRun'
import { diffConfig } from '../../shared/configDiff'
import { classifyError } from '../../shared/errors'
import { activeMention, applyMention, stripTokens, usedRefs, type MentionRef } from '../../shared/mentions'
import { contextUsage, formatPercent, formatTokenCount } from '../../shared/contextUsage'
import type { ChangeSet } from '../../shared/changeSet'
import { changeSetSummary } from '../../shared/changeSet'
import type { Hunk } from '../../shared/hunks'

type View = 'chat' | 'tasks' | 'settings' | 'translate' | 'paper' | 'project'

interface ToolRun {
  id: string
  sdkEntryId?: string
  requestId?: string
  taskRunId?: string
  name: string
  args: unknown
  status: 'running' | 'done' | 'error'
  preview?: string
  durationMs?: number
  /** 写/改/移的结构化变更，A-06 用它展开 diff 与撤销 */
  change?: ChangeSet
  undoed?: boolean
  undoError?: string
  /** 已逐块撤销的块数 */
  hunksUndone?: number
}

interface ConfirmRequest {
  id: string
  name: string
  args: Record<string, unknown>
  sessionId?: string
  taskRunId?: string
}

interface Msg {
  id: string
  entryId?: string
  role: 'user' | 'assistant'
  content: string
  tools: ToolRun[]
  /** 生图结果：直接内联展示，不进对话模型 */
  images?: { dataUrl?: string; path: string }[]
  streaming?: boolean
  error?: string
  elapsedMs?: number
  usage?: Usage
  /** 这一轮对应的 TaskRun：A-11 运行 trace 只读它 */
  run?: TaskRun
  /** 保留实际发送的文本与图片路径，历史重试不丢已展开引用。 */
  request?: { text: string; images: string[]; context?: string }
}

export function settleTaskRunOnDone(run: TaskRun | undefined, event: Extract<AgentEvent, { type: 'done' }>): TaskRun | undefined {
  if (!run || run.status !== 'running') return run
  const status: TaskRun['status'] = event.error || event.finishReason === 'error'
    ? 'failed' : event.finishReason === 'abort' ? 'paused' : 'done'
  return { ...run, status, ...(event.error ? { error: event.error } : {}) }
}

const PERMISSIONS: { key: PermissionMode; label: string; desc: string; icon: React.JSX.Element }[] = [
  {
    key: 'plan',
    label: '计划模式',
    desc: '只出方案，不动本机文件',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
        <path d="M7 4h7l4 4v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z" strokeLinejoin="round" />
        <path d="M9 12h6M9 16h4" strokeLinecap="round" />
      </svg>
    )
  },
  {
    key: 'confirm',
    label: '变更前确认',
    desc: '改文件、跑命令前先问我',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
        <path d="M12 3.5 19 6v6c0 4.2-2.9 7.4-7 8.5-4.1-1.1-7-4.3-7-8.5V6l7-2.5Z" strokeLinejoin="round" />
        <path d="M9.5 12.2l1.8 1.8 3.4-3.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  },
  {
    key: 'auto',
    label: '自主模式',
    desc: '自行推进，遇到风险再问',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
        <circle cx="12" cy="12" r="8" />
        <path d="M12 8v4l2.5 2.5" strokeLinecap="round" />
      </svg>
    )
  },
  {
    key: 'full',
    label: '完全访问',
    desc: '不打断，任意目录直接执行',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
        <circle cx="12" cy="12" r="8" />
        <path d="M8.5 12.3l2.4 2.4 4.6-5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
]

const ICON = {
  plus: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M12 5v14M5 12h14" strokeLinecap="round" />
    </svg>
  ),
  chat: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
      <path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7a2.5 2.5 0 0 1-2.5 2.5H9l-4 3.5V6.5Z" strokeLinejoin="round" />
    </svg>
  ),
  translate: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
      <path d="M4 5h8M8 5c0 4-1.6 7-4 9M5.5 9.5c1.2 2.2 3 3.6 5 4.5" strokeLinecap="round" />
      <path d="M13 19l3-7.5 3 7.5M14.2 16.5h3.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  paper: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
      <path d="M7 3.5h7l4 4V20a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" strokeLinejoin="round" />
      <path d="M14 3.5V8h4M9 12.5h6M9 16h4" strokeLinecap="round" />
    </svg>
  ),
  settings: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
      <circle cx="12" cy="12" r="3" />
      <path d="M12 3.5v2M12 18.5v2M4.9 7.8l1.7 1M17.4 15.2l1.7 1M4.9 16.2l1.7-1M17.4 8.8l1.7-1" strokeLinecap="round" />
    </svg>
  ),
  panel: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
      <rect x="3.5" y="5" width="17" height="14" rx="2" />
      <path d="M15 5v14" strokeLinecap="round" />
    </svg>
  ),
  tasks: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
      <path d="M9 6h10M9 12h10M9 18h10" strokeLinecap="round" />
      <path d="M4.5 6.2l1 1 1.5-2M4.5 12.2l1 1 1.5-2M4.5 18.2l1 1 1.5-2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  send: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M12 19V5M6 11l6-6 6 6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  stop: (
    <svg viewBox="0 0 24 24" fill="currentColor">
      <rect x="7" y="7" width="10" height="10" rx="2" />
    </svg>
  ),
  paperclip: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
      <path d="M20 11.5 11.5 20a4.2 4.2 0 0 1-6-6l8-8a2.8 2.8 0 0 1 4 4l-8 8a1.4 1.4 0 0 1-2-2l7-7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  arrow: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
      <path d="M9 6l6 6-6 6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  down: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
      <path d="M6 9l6 6 6-6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  check: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M5 12.5l4.5 4.5L19 7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  folder: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
      <path d="M3.5 7.5A1.5 1.5 0 0 1 5 6h4l2 2.5h6.5A1.5 1.5 0 0 1 19 10v7.5A1.5 1.5 0 0 1 17.5 19H5a1.5 1.5 0 0 1-1.5-1.5v-10Z" strokeLinejoin="round" />
    </svg>
  ),
  search: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
      <circle cx="11" cy="11" r="6" />
      <path d="M16 16l4 4" strokeLinecap="round" />
    </svg>
  ),
  cpu: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
      <rect x="7" y="7" width="10" height="10" rx="2" />
      <path d="M10 3.5V6M14 3.5V6M10 18v2.5M14 18v2.5M3.5 10H6M3.5 14H6M18 10h2.5M18 14h2.5" strokeLinecap="round" />
    </svg>
  ),
  mic: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
      <rect x="9" y="3.5" width="6" height="10" rx="3" />
      <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v2.5" strokeLinecap="round" />
    </svg>
  )
}

const RATIOS = ['1:1', '4:3', '3:4', '16:9', '9:16']
const QUALITIES = ['1K', '2K', '4K']
function uid(): string {
  return uuidv7()
}

/** 本地媒体路径 → 渲染进程可加载的 file URL */
function mediaFileUrl(p?: string): string {
  if (!p) return ''
  return encodeURI(`file:///${p.replace(/\\/g, '/')}`)
}

function fileName(p?: string): string {
  if (!p) return ''
  const parts = p.split(/[\\/]/)
  return parts[parts.length - 1] || p
}

/** 落盘前把内联图片的 base64 摘掉：只留路径，否则会话文件会被撑到几 MB */
function stripMedia(list: Msg[]): Msg[] {
  return list.map((m) => (m.images?.length ? { ...m, images: m.images.map((i) => ({ path: i.path })) } : m))
}

function argSummary(args: unknown): string {
  if (!args || typeof args !== 'object') return ''
  const entries = Object.entries(args as Record<string, unknown>)
  if (entries.length === 0) return ''
  const [k, v] = entries[0]
  return `${k}: ${String(typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 72)}`
}

function fmtTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

/** 会话恢复时累计历史用量；四项都加，不能只加 input/output。 */
function sumMessageUsage(messages: { usage?: Usage }[]): Usage {
  return messages.reduce<Usage>(
    (sum, m) => ({
      input: sum.input + (m.usage?.input ?? 0),
      output: sum.output + (m.usage?.output ?? 0),
      cacheRead: (sum.cacheRead ?? 0) + (m.usage?.cacheRead ?? 0),
      cacheWrite: (sum.cacheWrite ?? 0) + (m.usage?.cacheWrite ?? 0)
    }),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  )
}

function baseName(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? p
}

function relTime(ts: number): string {
  if (!ts) return ''
  const diff = Date.now() - ts
  const min = Math.round(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hour = Math.round(min / 60)
  if (hour < 24) return `${hour} 小时前`
  const day = Math.round(hour / 24)
  if (day < 30) return `${day} 天前`
  return new Date(ts).toLocaleDateString('zh-CN')
}

const TOOL_READONLY = new Set(['read_file', 'read_image', 'list_dir', 'search_text', 'search'])

/** diff 原文按行染 -/+，文件头 +++/--- 不染成增删 */
function DiffBody({ text }: { text: string }): React.JSX.Element {
  return (
    <pre className="tool-diff">
      {text.split('\n').map((line, i) => {
        const kind = line.startsWith('+++') || line.startsWith('---') ? 'meta' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'ctx'
        return (
          <span key={i} className={`diff-line ${kind}`}>
            {line || ' '}
            {'\n'}
          </span>
        )
      })}
    </pre>
  )
}

/** 一块 hunk 的逐行显示 */
function HunkLines({ hunk }: { hunk: Hunk }): React.JSX.Element {
  return (
    <div className="hunk">
      <div className="hunk-head">
        @@ -{hunk.oldStart},{hunk.oldLines.length} +{hunk.newStart},{hunk.newLines.length} @@
      </div>
      {hunk.lines.map((line, i) => (
        <span key={i} className={`diff-line ${line.kind === '+' ? 'add' : line.kind === '-' ? 'del' : 'ctx'}`}>
          {line.kind === ' ' ? '  ' : line.kind} {line.text || ' '}
          {'\n'}
        </span>
      ))}
    </div>
  )
}

/** A-06：diff 审查。多块时逐块勾选撤销；单块直接显示。 */
function ChangeReview({
  t,
  onUndo,
  onRevert
}: {
  t: ToolRun
  onUndo?: (t: ToolRun) => void
  onRevert?: (t: ToolRun, indexes: number[]) => void
}): React.JSX.Element | null {
  const change = t.change
  const [selected, setSelected] = useState<number[]>([])
  useEffect(() => {
    setSelected([])
  }, [change?.id])
  if (!change) return null
  const hunks = change.hunks ?? []
  const toggle = (i: number): void =>
    setSelected((prev) => (prev.includes(i) ? prev.filter((x) => x !== i) : [...prev, i]))

  return (
    <div className="tool-change">
      <div className="tool-change-head">
        <span className="tool-change-title">变更审查</span>
        <span className="tool-change-sum">{changeSetSummary(change)}</span>
        {t.undoed ? (
          <span className="tool-change-done">已撤销</span>
        ) : (
          <>
            {hunks.length > 1 && (
              <button
                className="sn-mini"
                disabled={selected.length === 0}
                onClick={() => onRevert?.(t, selected)}
                title="只撤销勾选的块，其余改动保留"
              >
                撤销选中（{selected.length}）
              </button>
            )}
            <button className="sn-mini" onClick={() => onUndo?.(t)} disabled={!onUndo}>
              全部撤销
            </button>
          </>
        )}
      </div>
      {t.undoError && <div className="tool-change-err">{t.undoError}</div>}
      {t.hunksUndone ? <div className="tool-change-done-note">已逐块撤销 {t.hunksUndone} 块，剩余改动仍可继续处理。</div> : null}
      {hunks.length > 0 ? (
        <div className="hunk-list">
          {hunks.map((h, i) => (
            <div key={i} className={`hunk-block ${hunks.length > 1 && selected.includes(i) ? 'selected' : ''}`}>
              {hunks.length > 1 && (
                <label className="hunk-pick">
                  <input type="checkbox" checked={selected.includes(i)} onChange={() => toggle(i)} />
                  第 {i + 1} 块
                </label>
              )}
              <HunkLines hunk={h} />
            </div>
          ))}
        </div>
      ) : change.diff ? (
        <DiffBody text={change.diff} />
      ) : (
        <div className="tool-change-empty">这条变更没有文本差异（例如移动文件）。</div>
      )}
    </div>
  )
}

/** 工具调用行（6-11）：耗时、失败原因、点开看全文、只读工具可单条重试 */
function ToolList({
  tools,
  onRetry,
  onUndo,
  onRevert
}: {
  tools: ToolRun[]
  onRetry?: (t: ToolRun) => void
  onUndo?: (t: ToolRun) => void
  onRevert?: (t: ToolRun, indexes: number[]) => void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState<string | null>(null)
  const many = tools.length > 3
  const shown = many && !open ? tools.slice(0, 2) : tools
  return (
    <div className="tools">
      {shown.map((t) => (
        <div key={t.id} className={`tool ${t.status} ${expanded === t.id ? 'expanded' : ''}`}>
          <div className="tool-line" onClick={() => setExpanded((v) => (v === t.id ? null : t.id))} title="点开看完整输出">
            {t.status === 'running' ? (
              <span className="spinner" />
            ) : (
              <span className={`dot ${t.status === 'error' ? 'err' : 'ok'}`} />
            )}
            <span className="tool-name">{t.name}</span>
            <span className="tool-args">{argSummary(t.args)}</span>
            {t.change && (
              <span className={`tool-change-badge${t.undoed ? ' undo' : ''}`}>
                {t.undoed ? '已撤销' : `改动 +${t.change.addedLines} −${t.change.removedLines}`}
              </span>
            )}
            {typeof t.durationMs === 'number' && <span className="tool-time">{t.durationMs}ms</span>}
            {t.status === 'error' && <span className="tool-bad">失败</span>}
            <span className="tool-caret">{expanded === t.id ? '▾' : '▸'}</span>
          </div>
          {t.status === 'error' && !expanded && t.preview && <div className="tool-msg">{t.preview.slice(0, 160)}</div>}
          {expanded === t.id && (
            <div className="tool-full">
              <pre>{t.preview || (t.status === 'running' ? '正在执行…' : '（无输出）')}</pre>
              {t.change && <ChangeReview t={t} onUndo={onUndo} onRevert={onRevert} />}
              <div className="tool-full-acts">
                {t.status === 'error' && TOOL_READONLY.has(t.name) && onRetry && (
                  <button className="sn-mini" onClick={() => onRetry(t)}>
                    重试这条
                  </button>
                )}
                {t.status === 'error' && !TOOL_READONLY.has(t.name) && <span className="tool-hint">写操作重试会绕过确认，请重发请求</span>}
              </div>
            </div>
          )}
        </div>
      ))}
      {many && (
        <button className="tool-more" onClick={() => setOpen((v) => !v)}>
          {open ? '收起' : `另有 ${tools.length - 2} 次工具调用`}
        </button>
      )}
    </div>
  )
}

export default function App(): React.JSX.Element {
  const [view, setView] = useState<View>('tasks')
  const [cfg, setCfg] = useState<AppConfig | null>(null)
  const [info, setInfo] = useState<AppInfo | null>(null)
  const [messages, setMessages] = useState<Msg[]>([])
  /** 正在就地编辑的用户消息 id 与草稿 */
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editText, setEditText] = useState('')
  /** 是否贴在底部：不贴底时浮出「回到底部」 */
  const [atBottom, setAtBottom] = useState(true)
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [canContinue, setCanContinue] = useState(false)
  const [queueMode, setQueueMode] = useState<'steer' | 'follow'>('steer')
  const [queued, setQueued] = useState(0)
  const [usage, setUsage] = useState<Usage>({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
  const [notice, setNotice] = useState('')
  // 会话内搜索（6-7）与消息大纲（6-8）
  const [findOpen, setFindOpen] = useState(false)
  const [findQ, setFindQ] = useState('')
  const [findAt, setFindAt] = useState(0)
  const [findHit, setFindHit] = useState('')
  const findInputRef = useRef<HTMLInputElement>(null)
  const [outlineOpen, setOutlineOpen] = useState(false)
  /** 最近一次上下文压缩的账面（6-18）：常驻在上下文计量旁，不随 toast 消失 */
  const [compactInfo, setCompactInfo] = useState<{ dropped: number; chars: number; kept: number } | null>(null)
  // @ 引用（6-9）
  const [mentionQ, setMentionQ] = useState<{ start: number; q: string } | null>(null)
  const [mentionRefs, setMentionRefs] = useState<MentionRef[]>([])
  const [mentionFiles, setMentionFiles] = useState<{ name: string; path: string; dir: boolean }[]>([])
  const [mentionDocs, setMentionDocs] = useState<{ id: string; name: string }[]>([])
  const [mentionPapers, setMentionPapers] = useState<{ id: string; title: string }[]>([])
  /** 待办清单（6-12），由 todo_write 工具推进 */
  const [todos, setTodos] = useState<{ text: string; done: boolean }[]>([])
  const [testResult, setTestResult] = useState<ChatResult | null>(null)
  const [testing, setTesting] = useState(false)
  const [attachments, setAttachments] = useState<string[]>([])
  const [items, setItems] = useState<WorkItem[]>([])
  const [taskRuns, setTaskRuns] = useState<TaskRun[]>([])
  const [projects, setProjects] = useState<Project[]>([])
  const [savedCfg, setSavedCfg] = useState(false)
  const [cfgSaveError, setCfgSaveError] = useState('')
  const [activeId, setActiveId] = useState<string | null>(null)
  const [activeProjectId, setActiveProjectId] = useState('')
  const [homeProjectId, setHomeProjectId] = useState('')
  const [workspaceDir, setWorkspaceDir] = useState('')
  const [modelRef, setModelRef] = useState<ModelRef | null>(null)
  /** 生图模式：选中一个「用途=生图」的模型后，发送即在聊天里出图，不走对话 */
  const [genOpen, setGenOpen] = useState(false)
  const [inspOpen, setInspOpen] = useState(() => localStorage.getItem('insp.open') !== '0')
  /** 左侧栏折叠：只留一条窄轨 */
  const [sideCollapsed, setSideCollapsed] = useState(() => localStorage.getItem('side.collapsed') === '1')
  const [palette, setPalette] = useState(false)
  const [settingsFrom, setSettingsFrom] = useState<View>('chat')
  /** 打开设置时落在哪个分区：模型选择器的「配置自定义模型」要直接到供应商页 */
  const [settingsSection, setSettingsSection] = useState('general')

  useEffect(() => {
    localStorage.setItem('insp.open', inspOpen ? '1' : '0')
  }, [inspOpen])
  useEffect(() => {
    localStorage.setItem('side.collapsed', sideCollapsed ? '1' : '0')
  }, [sideCollapsed])
  /** 界面字号：交给 Electron 的页面缩放，弹层定位才不会偏 */
  useEffect(() => {
    if (cfg?.ui.fontScale) void window.api.setZoom(cfg.ui.fontScale)
  }, [cfg?.ui.fontScale])

  // 主题：dark / light / system；浅色用整站反色转换实现，图片与视频二次反色还原
  useEffect(() => {
    const pref = cfg?.ui.theme ?? 'dark'
    const mq = window.matchMedia('(prefers-color-scheme: light)')
    const apply = (): void => {
      const light = pref === 'light' || (pref === 'system' && mq.matches)
      document.documentElement.dataset.theme = light ? 'light' : 'dark'
      document.documentElement.style.colorScheme = light ? 'light' : 'dark'
      // 同时切 Windows 原生窗口底色与右上角系统按钮，否则页面变白、右上角仍是黑块
      void window.api?.setTheme?.(light ? 'light' : 'dark')
    }
    apply()
    if (pref !== 'system') return
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [cfg?.ui.theme])
  const [openDocId, setOpenDocId] = useState('')
  /** 论文页跳译文时定位的段号；换文档要清掉，避免跳到别的文档同一段 */
  const [translateFocus, setTranslateFocus] = useState<number | undefined>(undefined)
  const [openPaperId, setOpenPaperId] = useState('')
  const [snippets, setSnippets] = useState<Snippet[]>([])
  const [title, setTitle] = useState('新任务')
  const [permission, setPermission] = useState<PermissionMode>('full')
  const [menu, setMenu] = useState<'perm' | 'project' | null>(null)
  const [projName, setProjName] = useState('')
  const [query, setQuery] = useState('')
  const [ready, setReady] = useState(false)
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest | null>(null)
  /** 上次生成中断留下的会话草稿 */
  const [draftUi, setDraftUi] = useState<{ ui: Msg[]; at: number } | null>(null)
  const [queueSnapshot, setQueueSnapshot] = useState<QueueSnapshot>({ queued: 0, preview: '', items: [] })
  const [queuePending, setQueuePending] = useState(false)
  const [historyBusy, setHistoryBusy] = useState(false)
  const [sdkCompaction, setSdkCompaction] = useState<{ sessionId: string; info: SessionCompaction } | null>(null)
  const [compactionPending, setCompactionPending] = useState(false)
  const [activationRevision, setActivationRevision] = useState(0)
  const submissionRef = useRef(false)
  const historyOperationRef = useRef(false)

  const scrollRef = useRef<HTMLDivElement | null>(null)
  /** 磁盘上那份配置的快照：保存时只提交相对它的差异，绝不整份回灌 */
  const savedCfgRef = useRef<AppConfig | null>(null)
  /** 最新草稿同步保存在 ref，离开设置时不依赖尚未刷新的 React 闭包 */
  const cfgDraftRef = useRef<AppConfig | null>(cfg)
  cfgDraftRef.current = cfg
  if (cfg && !savedCfgRef.current) savedCfgRef.current = cfg
  /** 配置写盘串行化：旧请求完成后再提交它之后产生的最新草稿 */
  const configSaveInFlightRef = useRef<Promise<AppConfig> | null>(null)
  const flushSettingsRef = useRef<() => Promise<boolean>>(async () => true)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  /** 流式增量缓冲：按动画帧合并，避免每个 token 都触发一次整页渲染 */
  const deltaQ = useRef<Map<string, string>>(new Map())
  const deltaRaf = useRef(0)
  const activeRef = useRef<string | null>(null)
  const startedRef = useRef<number>(0)
  const messagesRef = useRef<Msg[]>([])
  /** 当前会话 id：用来丢弃上一个任务的流式事件 */
  const sessionIdRef = useRef<string>('')
  const busyRef = useRef(false)
  /** 当前轮次的序号：小于它的增量直接丢（迟到、重排、上一轮残留） */
  const chatSeqRef = useRef(0)
  const chatSeqSessionRef = useRef('')
  /** Committed projection order is session-bound and independent of delta delivery. */
  const projectionOrderRef = useRef(new Map<string, { seq: number; turnRevision: number }>())
  /** Only the latest local turn's done event may authorize its settled projection. */
  const projectionOwnerRef = useRef<{ sessionId: string; minSeq: number; settledSeq?: number } | null>(null)
  const beginProjectionTurn = useCallback((sessionId: string): void => {
    projectionOwnerRef.current = { sessionId, minSeq: Math.max(
      chatSeqSessionRef.current === sessionId ? chatSeqRef.current : 0,
      projectionOrderRef.current.get(sessionId)?.seq ?? 0
    ) }
    activeTaskRunIdRef.current = null
    setConfirmReq(null)
  }, [])
  const composerDraftRef = useRef({ input, attachments })
  composerDraftRef.current = { input, attachments }
  /** 恢复IPC返回前先缓冲事件，等权威历史就绪后回放，避免覆盖已完成结果。 */
  const resumingRef = useRef<{ sessionId: string; taskRunId: string; events: AgentEvent[] } | null>(null)
  const activeTaskRunIdRef = useRef<string | null>(null)
  const agentEventRef = useRef<((event: AgentEvent) => void) | null>(null)
  const taskRunsRef = useRef(taskRuns)
  /** 事件与磁盘快照共用同一版本检查，迟到的读取不能回退已经收到的任务状态。 */
  const mergeTaskRuns = useCallback((incoming: TaskRun[]): boolean => {
    const byId = new Map(taskRunsRef.current.map((run) => [run.id, run]))
    let accepted = false
    for (const run of incoming) {
      if (!run || typeof run.id !== 'string' || !run.id || typeof run.sessionId !== 'string') continue
      const previous = byId.get(run.id)
      if (previous && (previous.sessionId !== run.sessionId ||
          (run.eventCount ?? 0) < (previous.eventCount ?? 0) ||
          ((run.eventCount ?? 0) === (previous.eventCount ?? 0) && (run.updatedAt ?? 0) < (previous.updatedAt ?? 0)))) continue
      byId.set(run.id, run)
      accepted = true
    }
    if (accepted) {
      taskRunsRef.current = [...byId.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      setTaskRuns(taskRunsRef.current)
    }
    return accepted
  }, [])

  useEffect(() => {
    messagesRef.current = messages
  }, [messages])

  useEffect(() => {
    if ((activeId ?? '') !== sessionIdRef.current) activeTaskRunIdRef.current = null
    sessionIdRef.current = activeId ?? ''
  }, [activeId])

  useEffect(() => {
    busyRef.current = busy
  }, [busy])

  const visibleItem = currentWorkItem(view, items, openDocId, openPaperId)
  const visibleTitle = view === 'settings' ? '设置' : view === 'tasks' ? '工作台' : view === 'project'
    ? projects.find((p) => p.id === homeProjectId)?.name ?? '课题'
    : view === 'translate' ? visibleItem?.title ?? '新译文'
    : view === 'paper' ? visibleItem?.title ?? '新论文' : title
  const documentProject = projects.find((p) => p.id === visibleItem?.projectId)
  const needsModel = ready && !hasChatModel(cfg)

  useEffect(() => {
    document.title = visibleTitle && visibleTitle !== '新任务' ? `黑猫 · ${visibleTitle}` : '黑猫'
  }, [visibleTitle])

  useEffect(() => {
    const el = composerRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`
  }, [input])

  const refreshIndex = useCallback(async () => {
    const idx = await window.api.workbenchIndex()
    setProjects(idx.projects)
    setItems(await nameWorkItems(idx.items, window.api))
  }, [])

  // 任务流首页读真实 TaskRun 账本：进行中/暂停与最近结束都从主进程来
  useEffect(() => {
    let alive = true
    void window.api
      .listTasks()
      .then((list) => {
        if (alive) mergeTaskRuns(list)
      })
      .catch(() => {
        /* 账本读失败不挡侧栏 */
      })
    return () => {
      alive = false
    }
  }, [items, activeId, busy, mergeTaskRuns])

  /** 主进程写盘后推一条变更通知：合并成一次刷新，避免连续写盘时抖动 */
  useEffect(() => {
    let timer = 0
    const off = window.api.onWorkbenchChanged(() => {
      if (timer) return
      timer = window.setTimeout(() => {
        timer = 0
        void refreshIndex()
      }, 120)
    })
    return () => {
      off()
      if (timer) clearTimeout(timer)
    }
  }, [refreshIndex])

  const refreshSnippets = useCallback(async () => {
    setSnippets(await window.api.listSnippets())
  }, [])

  /** 存一条素材：任何入口都走这里，顺手刷一下素材列 */
  const saveSnippet = useCallback(
    async (input: Partial<Snippet>): Promise<Snippet | null> => {
      const res = await window.api.saveSnippet(input)
      if (!res.ok) {
        setNotice(res.error || '存素材失败')
        return null
      }
      await refreshSnippets()
      setNotice('已存为素材')
      return res.item ?? null
    },
    [refreshSnippets]
  )

  useEffect(() => {
    void (async () => {
      const c = await window.api.getConfig()
      savedCfgRef.current = c
      cfgDraftRef.current = c
      setCfg(c)
      setPermission(c.permission)
      setInfo(await window.api.appInfo())
      const idx = await window.api.workbenchIndex()
      setProjects(idx.projects)
      setItems(await nameWorkItems(idx.items, window.api))
      const first = idx.items.find((i) => i.type === 'task')
      if (first) {
        const rec = await window.api.activateSession(first.id)
        if (rec) {
          // 首屏落地在底部；正文异步长高时由恢复逻辑补两帧
          pendingScroll.current = { id: first.id, top: -1, until: Date.now() + 3000 }
          setActiveId(first.id)
          setMessages(rec.ui as Msg[])
          setDraftUi(rec.draft ? { ui: rec.draft.ui as Msg[], at: rec.draft.at } : null)
          setTitle(rec.title)
          setActiveProjectId(rec.projectId)
          setWorkspaceDir(rec.workspaceDir)
          setModelRef(rec.model)
          setCanContinue(Boolean(rec.resumeAvailable))
          setUsage(rec.usage ?? sumMessageUsage(rec.ui as Msg[]))
        }
      } else {
        // 空启动不再预建会话：不写盘就不会在列表里堆一串"新任务"。
        // 真正的会话在第一条消息发出前由 send() 惰性创建。
        setActiveId(null)
        setWorkspaceDir('')
        setModelRef(null)
        setTitle('新任务')
      }
      setReady(true)
      void refreshSnippets()
    })()
  }, [refreshIndex, refreshSnippets])

  const applySessionSnapshot = useCallback((rec: SessionSnapshot, id?: string, preserveDraft = false, taskRunId?: string) => {
    const sessionId = id ?? rec.id
    if (sessionId) {
      setActiveId(sessionId)
      sessionIdRef.current = sessionId
      activeIdRef.current = sessionId
      // A navigation/reopen snapshot supersedes any still-in-flight settled projection.
      projectionOwnerRef.current = { sessionId, minSeq: chatSeqSessionRef.current === sessionId ? chatSeqRef.current : 0 }
      activeTaskRunIdRef.current = taskRunId ?? null
      // Resume may already have received an approval. Keep only its current owner;
      // never replay a request that a close event or user reply has already cleared.
      setConfirmReq((current) => taskRunId && current?.sessionId === sessionId && current.taskRunId === taskRunId ? current : null)
    }
    setMessages(rec.ui as Msg[])
    setDraftUi(rec.draft ? { ui: rec.draft.ui as Msg[], at: rec.draft.at } : null)
    setTitle(rec.title)
    setActiveProjectId(rec.projectId)
    setWorkspaceDir(rec.workspaceDir)
    setModelRef(rec.model)
    setUsage(rec.usage ?? sumMessageUsage(rec.ui as Msg[]))
    setCanContinue(Boolean(rec.resumeAvailable))
    if (!preserveDraft) {
      setInput('')
      setAttachments([])
      setMentionRefs([])
    }
    setTodos([])
    setCompactInfo(null)
    setQueueSnapshot({ queued: 0, preview: '', items: [] })
    setQueued(0)
  }, [])

  useEffect(() => {
    if (!activeId) return
    let alive = true
    const pull = (): void => {
      void window.api.queueStatus().then((snapshot) => {
        if (!alive) return
        setQueueSnapshot(snapshot)
        setQueued(snapshot.queued)
      }).catch((e) => { if (alive) setNotice(`指令队列读取失败：${String(e?.message ?? e)}`) })
    }
    pull()
    const timer = busy ? window.setInterval(pull, 1200) : undefined
    return () => { alive = false; if (timer !== undefined) window.clearInterval(timer) }
  }, [activeId, busy])

  /** 设置：记住从哪儿来；返回前同步等待最新草稿写盘成功 */
  const toggleSettings = useCallback(async (): Promise<void> => {
    if (view === 'settings') {
      const flushed = await flushSettingsRef.current()
      if (!flushed) return
      setView(settingsFrom === 'settings' ? 'chat' : settingsFrom)
      return
    }
    setSettingsFrom(view)
    setView('settings')
  }, [view, settingsFrom])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const mod = e.ctrlKey || e.metaKey
      if (mod && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault()
        setPalette((v) => !v)
        return
      }
      if (mod && (e.key === ',' || e.code === 'Comma')) {
        e.preventDefault()
        toggleSettings()
        return
      }
      if (e.key === 'Escape') {
        // 命令面板压在最上层，先收它，再撤设置
        if (palette) {
          setPalette(false)
          return
        }
        if (view === 'settings') toggleSettings()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [toggleSettings, view, palette])

  useEffect(() => {
    const handle = (event: AgentEvent): void => {
      if (event.type === 'run') {
        // 全局任务账不依赖当前会话或 assistant；身份/版本不合法的事件也不能修改聊天状态。
        if (!event.run || (event.sessionId !== undefined && event.sessionId !== event.run.sessionId) ||
            !mergeTaskRuns([event.run])) return
        if (event.run.sessionId !== sessionIdRef.current) return
      }
      const pending = resumingRef.current
      if (pending && (!event.sessionId || event.sessionId === pending.sessionId)) {
        pending.events.push(event)
        return
      }
      // 别的任务还在跑时，它的事件不要灌进当前界面
      if (event.sessionId && sessionIdRef.current && event.sessionId !== sessionIdRef.current) return
      if (event.type === 'run') activeTaskRunIdRef.current = event.run.id
      if (event.sessionId && event.sessionId !== chatSeqSessionRef.current) {
        chatSeqSessionRef.current = event.sessionId
        chatSeqRef.current = 0
      }
      if (event.type === 'ui_projection') {
        // The host publishes once after SDK commit and onDone. A new submission
        // owns its draft immediately, before React's busy state has committed.
        if (event.sessionId !== sessionIdRef.current || activeRef.current || submissionRef.current || historyOperationRef.current ||
            !Number.isSafeInteger(event.seq) || event.seq < chatSeqRef.current ||
            !Number.isSafeInteger(event.turnRevision) || event.turnRevision < 0) return
        const owner = projectionOwnerRef.current
        if (owner && (owner.sessionId !== event.sessionId || owner.settledSeq !== event.seq || event.seq <= owner.minSeq)) return
        const previousOrder = projectionOrderRef.current.get(event.sessionId)
        if (previousOrder && (event.seq <= previousOrder.seq || event.turnRevision < previousOrder.turnRevision)) return
        const legacyProjection = event.backend === 'legacy'
        const projected = event.ui as Msg[]
        if (!Array.isArray(projected) || !projected.every((row) => row && typeof row.id === 'string' && row.id &&
            (legacyProjection || (typeof row.entryId === 'string' && row.entryId)) && typeof row.content === 'string' && ['user', 'assistant'].includes(row.role) && Array.isArray(row.tools) &&
            row.tools.every((tool) => tool && typeof tool.id === 'string' && tool.id && (!tool.sdkEntryId || tool.sdkEntryId === row.entryId)) &&
            (row.request === undefined || (row.role === 'user' && row.request && typeof row.request.text === 'string' && Array.isArray(row.request.images) &&
              row.request.images.every((path) => typeof path === 'string') && (row.request.context === undefined || typeof row.request.context === 'string'))))) return
        if ((!legacyProjection && new Set(projected.map((row) => row.entryId)).size !== projected.length) ||
            new Set(projected.map((row) => row.id)).size !== projected.length ||
            projected.some((row) => new Set(row.tools.map((tool) => tool.id)).size !== row.tools.length)) return
        chatSeqRef.current = event.seq
        projectionOrderRef.current.set(event.sessionId, { seq: event.seq, turnRevision: event.turnRevision })
        if (event.usage) setUsage(event.usage)
        setMessages((previous) => {
          // Duplicate owners are ambiguous; never move an attachment or undo annotation by text or position.
          const byIdentity = new Map<string, Msg | null>()
          const byTool = new Map<string, ToolRun | null>()
          for (const row of previous) {
            const identity = legacyProjection ? row.id : row.entryId
            if (identity) byIdentity.set(identity, byIdentity.has(identity) ? null : row)
            for (const tool of row.tools) {
              if (!tool.sdkEntryId) continue
              const key = JSON.stringify([tool.sdkEntryId, tool.id])
              byTool.set(key, byTool.has(key) ? null : tool)
            }
          }
          return projected.map((row) => {
            const identity = legacyProjection ? row.id : row.entryId!
            const matched = byIdentity.get(identity)
            const existing = matched?.role === row.role ? matched : undefined
            return { ...existing, ...row,
              ...(Object.hasOwn(row, 'request')
                ? { request: row.request, images: row.request?.images.map((path) => ({ path })) }
                : row.images !== undefined ? { images: row.images } : existing?.images ? { images: existing.images } : {}),
              streaming: false,
              tools: row.tools.map((tool) => {
                const entryTools = existing?.tools.filter((old) => old.id === tool.id && (!old.sdkEntryId || old.sdkEntryId === row.entryId))
                return { ...byTool.get(JSON.stringify([row.entryId, tool.id])),
                  ...(entryTools?.length === 1 ? entryTools[0] : undefined), ...tool }
              }) }
          })
        })
        return
      }
      // SDK lifecycle events also arrive during idle manual compaction, without an assistant row.
      if (event.type === 'compact' && event.lifecycle) {
        const sid = event.sessionId ?? sessionIdRef.current
        if (sid) setSdkCompaction({ sessionId: sid, info: event.lifecycle })
        return
      }
      // 先取 id：React 的函数式更新是延迟执行的，done 分支会把 ref 置空
      const id = activeRef.current ?? ''
      if (!id && event.type !== 'done') return

      if (event.type === 'delta') {
        // 按帧合并：端点一秒能推几十个 delta，逐个 setState 会挤爆渲染。
        // 先攒进队列，下一帧一次性拼接。
        const text = event.text ?? ''
        if (!text) return
        const seq = Number(event.seq ?? 0)
        if (seq > 0) {
          if (seq < chatSeqRef.current) return
          if (seq > chatSeqRef.current) {
            // 新一轮开始：上一轮没来得及消费的增量作废
            chatSeqRef.current = seq
            deltaQ.current.delete(id)
          }
        }
        deltaQ.current.set(id, (deltaQ.current.get(id) ?? '') + text)
        if (!deltaRaf.current) {
          deltaRaf.current = requestAnimationFrame(() => {
            deltaRaf.current = 0
            const batch = deltaQ.current
            deltaQ.current = new Map()
            if (!batch.size) return
            setMessages((prev) => {
              const next = prev.slice()
              let touched = false
              for (const [mid, add] of batch) {
                const idx = next.findIndex((m) => m.id === mid)
                if (idx < 0) continue
                next[idx] = { ...next[idx], content: next[idx].content + add }
                touched = true
              }
              return touched ? next : prev
            })
          })
        }
        return
      }

      if (event.type === 'tool_start') {
        setMessages((prev) => {
          const idx = prev.findIndex((m) => m.id === id)
          if (idx < 0) return prev
          const next = prev.slice()
          const msg = next[idx]
          next[idx] = {
            ...msg,
            tools: [...msg.tools, { id: event.id ?? uid(), name: event.name ?? 'tool', args: event.args, status: 'running',
              ...(event.sdkEntryId ? { sdkEntryId: event.sdkEntryId } : {}),
              ...(event.requestId ? { requestId: event.requestId } : {}),
              ...(event.taskRunId ? { taskRunId: event.taskRunId } : {}) }]
          }
          return next
        })
        return
      }

      if (event.type === 'tool_update') {
        setMessages((prev) => {
          const idx = prev.findIndex((m) => m.id === id)
          if (idx < 0) return prev
          const next = prev.slice()
          const msg = next[idx]
          next[idx] = {
            ...msg,
            tools: msg.tools.map((t) => (t.id === event.id ? { ...t, preview: event.preview } : t))
          }
          return next
        })
        return
      }

      if (event.type === 'tool_end') {
        setMessages((prev) => {
          const idx = prev.findIndex((m) => m.id === id)
          if (idx < 0) return prev
          const next = prev.slice()
          const msg = next[idx]
          next[idx] = {
            ...msg,
            tools: msg.tools.map((t) =>
              t.id === event.id
                ? {
                    ...t,
                    status: event.isError ? 'error' : 'done',
                    preview: event.preview,
                    durationMs: event.durationMs,
                    ...(event.sdkEntryId ? { sdkEntryId: event.sdkEntryId } : {}),
                    ...(event.requestId ? { requestId: event.requestId } : {}),
                    ...(event.taskRunId ? { taskRunId: event.taskRunId } : {}),
                    ...(event.change ? { change: event.change } : {})
                  }
                : t
            )
          }
          return next
        })
        return
      }

      if (event.type === 'run') {
        setConfirmReq((current) => current?.taskRunId && current.taskRunId !== event.run.id ? null : current)
        const terminal = ['done', 'failed', 'cancelled', 'paused'].includes(event.run.status)
        setMessages((prev) => {
          const idx = prev.findIndex((m) => m.id === id)
          if (idx < 0) return prev
          const next = prev.slice()
          next[idx] = { ...next[idx], run: event.run, ...(terminal ? { streaming: false } : {}) }
          return next
        })
        if (terminal) {
          setBusy(false)
          setCanContinue(event.run.status === 'paused' || event.run.status === 'failed')
        }
        return
      }

      if (event.type === 'compact') {
        // 上下文压缩说明：说清压掉了多少条/多少字，避免用户以为消息凭空消失
        const dropped = Math.max(0, event.before - event.after)
        const chars = Math.max(0, event.chars)
        setCompactInfo({ dropped, chars, kept: event.after })
        setNotice(
          dropped > 0
            ? `上下文压缩：压掉较早 ${dropped} 条消息、约 ${fmtTokens(chars)} 字，保留最近 ${event.after} 条`
            : `上下文压缩：工具长结果收到约 ${fmtTokens(chars)} 字，消息一条没删`
        )
        setTimeout(() => setNotice(''), 4000)
        return
      }

      if (event.type === 'todo') {
        setTodos(event.items)
        return
      }

      if (event.type === 'done') {
        const seq = Number(event.seq ?? 0)
        const owner = projectionOwnerRef.current
        if (seq > 0 && (seq < chatSeqRef.current || (owner?.sessionId === sessionIdRef.current && seq <= owner.minSeq))) return
        if (seq > 0) {
          chatSeqRef.current = seq
          if (owner?.sessionId === sessionIdRef.current) owner.settledSeq = seq
        }
        const elapsed = startedRef.current ? Date.now() - startedRef.current : undefined
        const activeRun = taskRunsRef.current.find((run) =>
          run.id === activeTaskRunIdRef.current && run.sessionId === sessionIdRef.current)
        const settledActiveRun = settleTaskRunOnDone(activeRun, event)
        setMessages((prev) => {
          let idx = id ? prev.findIndex((message) => message.id === id) : -1
          if (idx < 0) {
            for (let i = prev.length - 1; i >= 0; i--) {
              const message = prev[i]
              if (message.role === 'assistant' &&
                  (message.streaming || (activeTaskRunIdRef.current && message.run?.id === activeTaskRunIdRef.current))) {
                idx = i
                break
              }
            }
          }
          if (idx < 0) return prev
          const next = prev.slice()
          // done 带全文：以它为准对齐，渲染端丢过的增量在这里补齐
          const full = typeof event.text === 'string' && event.text ? event.text : next[idx].content
          const run = settledActiveRun ?? settleTaskRunOnDone(next[idx].run, event)
          next[idx] = {
            ...next[idx],
            content: full,
            streaming: false,
            error: event.error,
            elapsedMs: elapsed,
            usage: event.usage,
            ...(run ? { run } : {})
          }
          return next
        })
        if (event.sessionUsage) setUsage(event.sessionUsage)
        else if (event.usage) {
          setUsage((u) => ({
            input: u.input + (event.usage?.input ?? 0),
            output: u.output + (event.usage?.output ?? 0),
            cacheRead: (u.cacheRead ?? 0) + (event.usage?.cacheRead ?? 0),
            cacheWrite: (u.cacheWrite ?? 0) + (event.usage?.cacheWrite ?? 0)
          }))
        }
        activeRef.current = null
        deltaQ.current.delete(id)
        setBusy(false)
        setQueued(0)
        // 断点可续：报错、token 上限、主动停止都保留「继续」
        if (event.error || event.finishReason === 'length' || event.finishReason === 'abort') setCanContinue(true)
      }
    }
    agentEventRef.current = handle
    const off = window.api.onAgentEvent(handle)
    return () => {
      agentEventRef.current = null
      off()
      if (deltaRaf.current) cancelAnimationFrame(deltaRaf.current)
      deltaRaf.current = 0
      deltaQ.current.clear()
    }
  }, [mergeTaskRuns])

  useEffect(() => {
    const offReq = window.api.onConfirmRequest((raw) => {
      if (!raw || typeof raw.id !== 'string' || !raw.id || typeof raw.name !== 'string') return
      if (raw.taskRunId && raw.runId && raw.taskRunId !== raw.runId) return
      const taskRunId = raw.taskRunId ?? raw.runId
      const req: ConfirmRequest = { ...raw, ...(taskRunId ? { taskRunId } : {}) }
      const pending = resumingRef.current
      if (pending && (req.sessionId !== pending.sessionId || req.taskRunId !== pending.taskRunId)) return
      if (req.sessionId && req.sessionId !== sessionIdRef.current) return
      if (req.taskRunId && activeTaskRunIdRef.current && req.taskRunId !== activeTaskRunIdRef.current) return
      setConfirmReq(req)
    })
    const offClose = window.api.onConfirmClose((raw) => {
      const close = typeof raw === 'string' ? { id: raw } : raw
      if (!close || typeof close.id !== 'string' || !close.id) return
      if (close.taskRunId && close.runId && close.taskRunId !== close.runId) return
      const taskRunId = close.taskRunId ?? close.runId
      setConfirmReq((current) => {
        if (!current || current.id !== close.id ||
            (close.sessionId && close.sessionId !== current.sessionId) ||
            ((current.taskRunId || taskRunId) && current.taskRunId !== taskRunId)) return current
        return null
      })
    })
    return () => {
      offReq()
      offClose()
    }
  }, [])

  /** 用户往上翻看历史时不要抢滚动；否则每个增量都强制读一次 scrollHeight，很费 */
  const stickBottom = useRef(true)
  /** 每个会话上次的滚动位置：切走再回来要回到原处，不能跳顶也不能跳底 */
  const scrollMem = useRef<Record<string, number>>({})
  /**
   * 要落到的位置：`top < 0` 表示贴底。
   * 各视图是互斥渲染的（`view === 'chat' ? chatView : ...`），回到对话页时
   * `.thread` 会重新挂载、scrollTop 归零，所以恢复动作必须挂在这一次 commit 上，
   * 依赖里必须有 `view`；`id` 用来确认内容真的换成目标会话了再落位。
   */
  const pendingScroll = useRef<{ id: string; top: number; until: number } | null>(null)
  const activeIdRef = useRef('')

  const applyPendingScroll = useCallback((): void => {
    const el = scrollRef.current
    const p = pendingScroll.current
    if (!el || !p) return
    if (p.top < 0) {
      el.scrollTop = el.scrollHeight
      stickBottom.current = true
      return
    }
    el.scrollTop = Math.max(0, Math.min(p.top, el.scrollHeight - el.clientHeight))
    stickBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96
  }, [])

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const p = pendingScroll.current
    if (p) {
      if (Date.now() > p.until) {
        pendingScroll.current = null
      } else if (p.id !== (activeId ?? '')) {
        // 目标会话的正文还没换上来（切会话的 IPC 还在路上）：这帧不动位置，
        // 等 activeId 变了再落位，免得把旧会话滚到半截。
        return
      } else {
        applyPendingScroll()
        // 正文是异步长高的（代码高亮、公式、图片），一帧量不准，补两帧
        const r1 = requestAnimationFrame(() => {
          applyPendingScroll()
          requestAnimationFrame(applyPendingScroll)
        })
        return () => cancelAnimationFrame(r1)
      }
    }
    if (!stickBottom.current) return
    // 同步定位，不用 rAF：rAF 会先画一帧顶部再跳，看起来就是“跑到顶端”
    el.scrollTop = el.scrollHeight
  }, [messages, activeId, view, applyPendingScroll])

  useEffect(() => {
    activeIdRef.current = activeId ?? ''
  }, [activeId])

  useEffect(() => {
    return window.api.onRecovered((info) => {
      const name = info.file.split(/[\\/]/).pop() || '数据文件'
      setNotice(`${name} 上次没写完整，已从备份恢复`)
    })
  }, [])

  // 两份都读不出来时主进程只报一次：这里只提示「显示的是上次内容」，不假装读成功
  useEffect(() => {
    return window.api.onDataDamaged((payload) => {
      const files = Array.isArray(payload?.files) ? payload.files : []
      if (!files.length) return
      const names = files.map((f) => f.split(/[\\/]/).pop() || f)
      setNotice(`${names.slice(0, 2).join('、')}${names.length > 2 ? ` 等 ${names.length} 个文件` : ''}读不出来，先显示上次保存的内容`)
    })
  }, [])

  // 每轮结束后落盘：任务列表、标题、上下文都由这里持久化
  useEffect(() => {
    if (!ready || busy || historyBusy || messages.length === 0) return
    const timer = setTimeout(() => {
      void window.api.saveSession({ ui: stripMedia(messages), title }).then(refreshIndex)
    }, 400)
    return () => clearTimeout(timer)
  }, [messages, busy, historyBusy, ready, title, refreshIndex])

  // 生成期间每 2 秒写一次草稿：整轮跑完才落盘的话，崩一次就全没了
  useEffect(() => {
    if (!ready || !busy) return
    const timer = setInterval(() => {
      if (!busyRef.current) return
      void window.api.saveSessionDraft({ ui: stripMedia(messagesRef.current), title })
    }, 2000)
    return () => clearInterval(timer)
  }, [busy, ready, title])

  /** 惰性建会话：第一条消息发出前才落一条真实会话 */
  const ensureSession = useCallback(async (): Promise<string> => {
    if (activeId) return activeId
    const n = await window.api.newSession({ projectId: activeProjectId, workspaceDir })
    setActiveId(n.id)
    setWorkspaceDir(n.workspaceDir)
    return n.id
  }, [activeId, activeProjectId, workspaceDir])

  const send = useCallback(async () => {
    const text = input.trim()
    if (!text || submissionRef.current || historyOperationRef.current) return
    submissionRef.current = true
    try {
      const used = usedRefs(text, mentionRefs)
      if (busy) {
        setQueuePending(true)
        const snapshot = await appendRunningInstruction(window.api, queueMode, text, attachments, used.length > 0 || /@\S+/.test(text))
        setQueueSnapshot(snapshot)
        setQueued(snapshot.queued)
        setInput('')
        return
      }
      let expanded = stripTokens(text, mentionRefs)
      const blocks: string[] = []
      for (const r of used) {
        if (r.kind === 'file') {
          blocks.push(`【引用文件：${r.label}】${r.id}（需要内容请用 read_file 读取）`)
        } else if (r.kind === 'snippet') {
          const s = snippets.find((x) => x.id === r.id)
          if (!s) throw new Error(`引用素材不存在：${r.label}`)
          blocks.push(`【引用素材：${r.label}】\n"""${s.text.slice(0, 3000)}"""`)
        } else if (r.kind === 'doc') {
          const d = await window.api.openDoc(r.id)
          if (!d) throw new Error(`引用译文不存在：${r.label}`)
          const body = d.out?.length ? d.out.slice(0, 8).join('\n') : d.text.slice(0, 3000)
          blocks.push(`【引用译文：${r.label}】\n"""${body.slice(0, 3000)}"""`)
        } else {
          const p = await window.api.openPaper(r.id)
          if (!p) throw new Error(`引用论文不存在：${r.label}`)
          const body = p.sections.filter((s) => s.content).slice(0, 6).map((s) => `## ${s.title}\n${s.content}`).join('\n\n')
          blocks.push(`【引用论文：${r.label}】\n"""${body.slice(0, 3000)}"""`)
        }
      }
      const imageExts = /\.(png|jpe?g|webp|gif)$/i
      const imagePaths = attachments.filter((p) => imageExts.test(p))
      const filePaths = attachments.filter((p) => !imageExts.test(p))
      if (filePaths.length) blocks.push(`（相关文件，请用 read_file 工具读取：${filePaths.join('；')}）`)
      const contextText = blocks.length ? `\n\n${blocks.join('\n\n')}` : ''
      expanded += contextText
      const sessionId = await ensureSession()
      sessionIdRef.current = sessionId
      const taskTitle = isPlaceholderTitle(title) ? contentTitle(text) : title
      if (isPlaceholderTitle(title)) await window.api.patchSession({ id: sessionId, title: taskTitle })
      const assistantId = uid()
      beginProjectionTurn(sessionId)
      activeRef.current = assistantId
      startedRef.current = Date.now()
      setCanContinue(false)
      setTitle(taskTitle)
      setMessages((prev) => [
        ...prev,
        { id: uid(), role: 'user', content: text, tools: [], images: imagePaths.map((path) => ({ path })), request: { text: expanded, images: imagePaths, context: contextText } },
        { id: assistantId, role: 'assistant', content: '', tools: [], streaming: true }
      ])
      setInput('')
      setAttachments([])
      setMentionRefs([])
      setBusy(true)
      submissionRef.current = false
      const result = await window.api.send(expanded, imagePaths, { text: expanded, images: imagePaths, context: contextText })
      if (!result.ok) throw new Error(result.error || '发送失败')
    } catch (e) {
      const error = String((e as Error)?.message ?? e)
      if (e && typeof e === 'object' && 'accepted' in e && e.accepted) setInput('')
      setNotice(error)
      if (activeRef.current && !busy) {
        const id = activeRef.current
        setMessages((prev) => prev.map((m) => m.id === id ? { ...m, streaming: false, error } : m))
        activeRef.current = null
        setBusy(false)
        setCanContinue(true)
      }
    } finally {
      submissionRef.current = false
      setQueuePending(false)
    }
  }, [input, busy, queueMode, attachments, title, ensureSession, mentionRefs, snippets, beginProjectionTurn])

  const abort = useCallback(async () => {
    await window.api.abort()
    setCanContinue(true)
  }, [])

  /** 用历史 + 指定文本重新发起一轮（重试 / 编辑后重发都走这里） */
  const sendText = useCallback(
    async (text: string, history: Msg[], target?: Msg) => {
      const body = text.trim()
      if (!body || busy || historyOperationRef.current) return
      historyOperationRef.current = true
      setHistoryBusy(true)
      let assistantId: string | undefined
      try {
        await ensureSession()
        const snapshot = await commitHistoryRewind(window.api, stripMedia(history), target)
        // 主进程持久化成功前不改消息；快照中的模型、费用与工作目录是权威值。
        if (snapshot) applySessionSnapshot(snapshot)
        const prefix = snapshot ? snapshot.ui as Msg[] : history
        assistantId = uid()
        beginProjectionTurn(sessionIdRef.current)
        activeRef.current = assistantId
        startedRef.current = Date.now()
        setCanContinue(false)
        const request = target?.request
        const payload = body === target?.content ? request?.text ?? body : `${body}${request?.context ?? ''}`
        const images = request?.images ?? []
        setMessages([
          ...prefix,
          { id: uid(), role: 'user', content: body, tools: [], images: images.map((path) => ({ path })), request: { text: payload, images, context: request?.context } },
          { id: assistantId, role: 'assistant', content: '', tools: [], streaming: true }
        ])
        setEditingId(null)
        setBusy(true)
        setHistoryBusy(false)
        historyOperationRef.current = false
        const result = await window.api.send(payload, images, { text: payload, images, context: request?.context })
        if (!result.ok) throw new Error(result.error || '重发失败')
      } catch (e) {
        const error = String((e as Error)?.message ?? e)
        setNotice(`重发失败：${error}`)
        if (assistantId) {
          setMessages((prev) => prev.map((m) => m.id === assistantId ? { ...m, streaming: false, error } : m))
          activeRef.current = null
          setBusy(false)
          setCanContinue(true)
        }
      } finally {
        historyOperationRef.current = false
        setHistoryBusy(false)
      }
    },
    [busy, ensureSession, applySessionSnapshot, beginProjectionTurn]
  )

  /** 重试某条回答：回到它上一条用户消息，原样重发 */
  const retryAt = useCallback(
    (i: number) => {
      if (busy) return
      const prev = messages.slice(0, i).reverse().find((m) => m.role === 'user')
      if (!prev) return
      const at = messages.indexOf(prev)
      void sendText(prev.content, messages.slice(0, at), prev)
    },
    [busy, messages, sendText]
  )

  /** 跳到某条消息并短暂高亮（搜索与大纲共用，6-7/6-8） */
  const jumpToMsg = useCallback((id: string) => {
    const el = document.getElementById(`msg-${id}`)
    if (!el) return
    el.scrollIntoView({ block: 'center', behavior: 'smooth' })
    setFindHit(id)
    setTimeout(() => setFindHit(''), 1600)
  }, [])

  const findMatches = findQ.trim()
    ? messages.filter((m) => m.content.toLowerCase().includes(findQ.trim().toLowerCase()))
    : []
  const goFind = useCallback(
    (dir: number) => {
      if (findMatches.length === 0) return
      const i = (findAt + dir + findMatches.length) % findMatches.length
      setFindAt(i)
      jumpToMsg(findMatches[i].id)
    },
    [findAt, findMatches, jumpToMsg]
  )

  // 大纲只按“用户提问”切轮：一条提问 + 其后到下一问之间的回答/工具算一轮
  const outlineRounds = messages
    .map((m, i) => ({ m, i }))
    .filter((x) => x.m.role === 'user')
    .map((x, ri, all) => {
      const end = all[ri + 1]?.i ?? messages.length
      const tools = messages.slice(x.i + 1, end).reduce((n, mm) => n + mm.tools.length, 0)
      return { id: x.m.id, title: (x.m.content || '（空）').replace(/\s+/g, ' ').slice(0, 40), tools }
    })

  useEffect(() => {
    // Ctrl+F 开会话内搜索；Esc 关掉
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        setFindOpen(true)
        // 等这一帧渲染完再聚焦：setTimeout(0) 在并发渲染下可能抢在 DOM 挂载前，
        // 结果就是“搜索框弹出来了，但打字没反应”。
        requestAnimationFrame(() => {
          findInputRef.current?.focus()
          findInputRef.current?.select()
        })
        return
      }
      if (e.key === 'Escape' && findOpen) {
        setFindOpen(false)
        composerRef.current?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [findOpen])

  useEffect(() => {
    if (!findOpen) return
    findInputRef.current?.focus()
  }, [findOpen])

  useEffect(() => {
    // 换关键词后从第一条命中开始
    setFindAt(0)
    if (findQ.trim() && findMatches[0]) jumpToMsg(findMatches[0].id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findQ])

  // @ 引用：面板打开时拉一份目录/译文/论文清单（只拉一次，切目录时重拉）
  useEffect(() => {
    if (!mentionQ) return
    void window.api
      .workspaceList(workspaceDir || '')
      .then((r) => setMentionFiles(r.entries.filter((e) => !e.dir)))
    if (mentionDocs.length === 0) void window.api.listDocs().then((ds) => setMentionDocs(ds.map((d) => ({ id: d.id, name: d.name }))))
    if (mentionPapers.length === 0)
      void window.api.listPapers().then((ps) => setMentionPapers(ps.map((p) => ({ id: p.id, title: p.title }))))
  }, [mentionQ?.start, workspaceDir])

  const pickMention = useCallback(
    (kind: MentionRef['kind'], id: string, label: string) => {
      if (!mentionQ) return
      const base = `@${label.replace(/\s+/g, '_')}`
      const token = mentionRefs.some((r) => r.token === base) ? `${base}#${mentionRefs.length + 1}` : base
      setMentionRefs((prev) => [...prev, { token, kind, id, label }])
      setInput((prev) => applyMention(prev, mentionQ.start, token.slice(1)))
      setMentionQ(null)
      setTimeout(() => composerRef.current?.focus(), 0)
    },
    [mentionQ, mentionRefs]
  )

  /** 单条只读工具重试：就地更新那一行，不新起一轮（6-11） */
  const retryToolRow = useCallback(async (messageId: string, t: ToolRun) => {
    const patch = (next: Partial<ToolRun>): void =>
      setMessages((prev) =>
        prev.map((m) =>
          m.id !== messageId ? m : { ...m, tools: m.tools.map((x) => (x.id === t.id ? { ...x, ...next } : x)) }
        )
      )
    patch({ status: 'running' })
    try {
      const r = await window.api.retryTool(t.name, t.args)
      patch({ status: r.ok ? 'done' : 'error', preview: r.text || r.error || '（无输出）' })
    } catch (e) {
      patch({ status: 'error', preview: `重试失败：${String((e as Error)?.message ?? e)}` })
    }
  }, [])

  /** 撤销一次写/改/移：主进程按前后 hash 校验，用户后来手改过就拒绝覆盖 */
  const undoToolRow = useCallback(async (messageId: string, t: ToolRun) => {
    if (!t.change || t.undoed) return
    const patch = (next: Partial<ToolRun>): void =>
      setMessages((prev) =>
        prev.map((m) =>
          m.id !== messageId ? m : { ...m, tools: m.tools.map((x) => (x.id === t.id ? { ...x, ...next } : x)) }
        )
      )
    try {
      const r = await window.api.restoreChange(t.change)
      if (!r.ok) {
        patch({ undoError: r.error || '撤销失败' })
        setNotice(`撤销失败：${r.error || '未知原因'}`)
      } else {
        patch({ undoed: true, undoError: undefined })
        setNotice(`已撤销 ${t.change.tool} 对 ${t.change.path} 的改动`)
      }
    } catch (e) {
      const msg = String((e as Error)?.message ?? e)
      patch({ undoError: msg })
      setNotice(`撤销失败：${msg}`)
    }
    setTimeout(() => setNotice(''), 3000)
  }, [])

  /** 逐块撤销：只撤勾选的 hunk，返回新的 change 继续可撤剩下的块 */
  const revertHunkRow = useCallback(async (messageId: string, t: ToolRun, indexes: number[]) => {
    if (!t.change || t.undoed || indexes.length === 0) return
    const patch = (next: Partial<ToolRun>): void =>
      setMessages((prev) =>
        prev.map((m) =>
          m.id !== messageId ? m : { ...m, tools: m.tools.map((x) => (x.id === t.id ? { ...x, ...next } : x)) }
        )
      )
    try {
      const r = await window.api.revertChangeHunks(t.change, indexes)
      if (!r.ok) {
        patch({ undoError: r.error || '逐块撤销失败' })
        setNotice(`逐块撤销失败：${r.error || '未知原因'}`)
      } else {
        // 剩余的块以主进程给的新账为准：它仍然以原始备份为基线，接着「全部撤销」能回到最初的内容
        patch({
          change: r.change,
          hunksUndone: (t.hunksUndone ?? 0) + indexes.length,
          undoed: r.reverted ? true : undefined,
          undoError: undefined
        })
        setNotice(
          r.reverted
            ? '选中的改动已全部撤销，文件回到变更前'
            : r.remaining
              ? `已撤销 ${indexes.length} 块，还剩 ${r.remaining} 块`
              : '已撤销选中改动'
        )
      }
    } catch (e) {
      const msg = String((e as Error)?.message ?? e)
      patch({ undoError: msg })
      setNotice(`逐块撤销失败：${msg}`)
    }
    setTimeout(() => setNotice(''), 3000)
  }, [])

  /** 从第 i 条消息分叉（6-14）：新会话只带到这里为止的历史 */
  const branchAt = useCallback(
    async (i: number) => {
      if (busy || historyOperationRef.current) return
      historyOperationRef.current = true
      setHistoryBusy(true)
      try {
        const slice = stripMedia(messages.slice(0, i + 1))
        const userCount = slice.filter((m) => m.role === 'user').length
        const n = await window.api.forkSession({
          ui: slice,
          title: `${title === '新任务' ? '会话' : title}（分支）`,
          projectId: activeProjectId,
          workspaceDir,
          sourceSessionId: activeId ?? undefined,
          userCount,
          userTurnIndex: Math.max(0, userCount - 1),
          parentMessageId: messages[i].id
        })
        applySessionSnapshot(n, n.id)
        await refreshIndex()
        setNotice('已创建分支。原会话完整保留，历史用量仅供参考，新分支用量单独累计。')
      } catch (e) {
        setNotice(`分支失败：${String((e as Error)?.message ?? e)}`)
      } finally {
        historyOperationRef.current = false
        setHistoryBusy(false)
      }
    },
    [busy, messages, title, activeProjectId, workspaceDir, activeId, applySessionSnapshot, refreshIndex]
  )

  const continueRun = useCallback(async () => {
    const assistantId = uid()
    beginProjectionTurn(sessionIdRef.current)
    activeRef.current = assistantId
    startedRef.current = Date.now()
    setMessages((prev) => [
      ...prev,
      { id: assistantId, role: 'assistant', content: '', tools: [], streaming: true }
    ])
    setBusy(true)
    setCanContinue(false)
    try {
      await window.api.continueChat()
    } catch (e) {
      setMessages((prev) =>
        prev.map((m) => (m.id === assistantId ? { ...m, streaming: false, error: String((e as Error)?.message ?? e) } : m))
      )
      setNotice(`继续失败：${String((e as Error)?.message ?? e)}`)
      setTimeout(() => setNotice(''), 4000)
      setCanContinue(true)
    } finally {
      activeRef.current = null
      setBusy(false)
    }
  }, [beginProjectionTurn])

  /** 新建：任务 / 译文 / 论文，都挂在同一个课题下（主进程一次建完，归属不靠二次修改） */
  const newItem = useCallback(
    async (type: ItemType, projectId = '', kind?: 'paper' | 'proposal') => {
      if (busy && type === 'task') return
      if (type === 'task') {
        // 新任务只重置界面，不建会话、不落盘；发出第一条消息时才真正创建
        setActiveId(null)
        activeIdRef.current = ''
        sessionIdRef.current = ''
        activeRef.current = null
        activeTaskRunIdRef.current = null
        projectionOwnerRef.current = null
        setConfirmReq(null)
        pendingScroll.current = null
        stickBottom.current = true
        setAtBottom(true)
        setActiveProjectId(projectId)
        setWorkspaceDir('')
        setModelRef(null)
        setMessages([])
        setDraftUi(null)
        setUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
        setTitle('新任务')
        setInput('')
        setAttachments([])
        setCanContinue(false)
        setQueueSnapshot({ queued: 0, preview: '', items: [] })
        setTodos([])
        setMentionRefs([])
        setCompactInfo(null)
        setView('chat')
        setTimeout(() => composerRef.current?.focus(), 0)
        return
      }
      const created = await window.api.createItem({ type, projectId, kind })
      if (type === 'doc') {
        setOpenDocId(created.id)
        setTranslateFocus(undefined)
        setView('translate')
      } else {
        setOpenPaperId(created.id)
        setView('paper')
      }
      await refreshIndex()
    },
    [busy, refreshIndex]
  )

  const openItem = useCallback(
    async (item: WorkItem) => {
      if (item.type === 'task') {
        if (historyOperationRef.current) {
          setNotice('会话历史正在提交或切换，请稍候')
          return
        }
        if (busy) {
          setNotice('请先暂停当前任务，再切换会话')
          setView('chat')
          return
        }
        // 激活也会重建同一会话的 runtime。先锁住历史控件，收到 IPC 完成响应后
        // 才挂载聊天视图；完成代次保证忙闲状态被 React 合批时也会重读已挂载的树。
        historyOperationRef.current = true
        setHistoryBusy(true)
        try {
          // 点回当前任务也恢复滚动位置，但保留编辑器草稿、附件和已显示的消息。
          const el = scrollRef.current
          if (el && activeIdRef.current) scrollMem.current[activeIdRef.current] = el.scrollTop
          stickBottom.current = true
          pendingScroll.current = { id: item.id, top: scrollMem.current[item.id] ?? -1, until: Date.now() + 3000 }
          const rec = await window.api.activateSession(item.id)
          if (!rec) throw new Error('任务会话不存在，请刷新列表后重试')
          if (item.id === activeId) {
            setCanContinue(Boolean(rec.resumeAvailable))
            if (rec.usage) setUsage(rec.usage)
          } else applySessionSnapshot(rec, item.id)
          setView('chat')
        } catch (e) {
          pendingScroll.current = null
          setNotice(`打开任务失败：${String((e as Error)?.message ?? e)}`)
        } finally {
          historyOperationRef.current = false
          setHistoryBusy(false)
          setActivationRevision((value) => value + 1)
        }
        return
      }
      if (item.type === 'doc') {
        setOpenDocId(item.id)
        setTranslateFocus(undefined)
        setView('translate')
        return
      }
      setOpenPaperId(item.id)
      setView('paper')
    },
    [busy, activeId, applySessionSnapshot]
  )

  const resumeTaskRun = useCallback(async (run: TaskRun): Promise<void> => {
    if (busy || historyOperationRef.current) { setNotice('请先暂停当前任务，再继续此任务'); return }
    historyOperationRef.current = true
    setHistoryBusy(true)
    const assistantId = uid()
    const previousTaskRunId = activeTaskRunIdRef.current
    // 常驻监听在 IPC 前准备好，恢复事件在权威快照就绪前暂存。
    const pending = { sessionId: run.sessionId, taskRunId: run.id, events: [] as AgentEvent[] }
    resumingRef.current = pending
    beginProjectionTurn(run.sessionId)
    activeTaskRunIdRef.current = run.id
    const projectionOwner = projectionOwnerRef.current
    activeRef.current = assistantId
    sessionIdRef.current = run.sessionId
    const previousSeq = chatSeqRef.current
    chatSeqRef.current = 0
    startedRef.current = Date.now()
    try {
      const result = await window.api.resumeTask(run.id)
      if (!result.ok || !result.snapshot) throw new Error(result.error || '没有可继续的任务现场')
      const running = result.running !== false && (!result.status || result.status === 'running')
      const resumedRun = { ...run, id: result.taskRunId ?? run.id, status: result.status ?? 'running' } as TaskRun
      applySessionSnapshot(result.snapshot, result.sessionId ?? run.sessionId, false, resumedRun.id)
      projectionOwnerRef.current = projectionOwner
      if (running || pending.events.length > 0) setMessages((prev) => [...prev, { id: assistantId, role: 'assistant', content: '', tools: [], streaming: running, run: resumedRun }])
      setCanContinue(!running && Boolean(result.snapshot.resumeAvailable))
      setBusy(running)
      setView('chat')
      resumingRef.current = null
      // Snapshot adoption is complete; replay may now include the committed SDK projection.
      historyOperationRef.current = false
      setHistoryBusy(false)
      for (const event of pending.events) agentEventRef.current?.(event)
      if (!running && activeRef.current === assistantId) activeRef.current = null
    } catch (e) {
      resumingRef.current = null
      activeRef.current = null
      chatSeqRef.current = previousSeq
      sessionIdRef.current = activeId ?? ''
      activeTaskRunIdRef.current = previousTaskRunId
      setConfirmReq(null)
      setNotice(`继续任务失败：${String((e as Error)?.message ?? e)}`)
    } finally {
      historyOperationRef.current = false
      setHistoryBusy(false)
    }
  }, [busy, activeId, applySessionSnapshot, beginProjectionTurn])

  const compactSession = useCallback(async () => {
    if (!activeId || busy || historyOperationRef.current) return
    const sid = activeId
    historyOperationRef.current = true
    setHistoryBusy(true)
    setCompactionPending(true)
    try {
      const current = await window.api.sessionEntryTree()
      if (!current.available || current.tree?.sessionId !== sid) throw new Error('当前会话不支持 SDK 压缩，请重新打开后重试')
      const result = await window.api.compactSession({ sessionId: sid, expectedLeafId: current.tree.leafId })
      if (sessionIdRef.current && sessionIdRef.current !== sid) return
      if (result.snapshot) applySessionSnapshot(result.snapshot, sid, true)
      if (result.compaction) setSdkCompaction({ sessionId: sid, info: result.compaction })
      if (!result.ok) setNotice(`压缩未完成：${result.error || '请检查压缩结果'}`)
    } catch (error) { setNotice(`压缩未完成：${String((error as Error)?.message ?? error)}`) }
    finally {
      historyOperationRef.current = false
      setCompactionPending(false)
      setHistoryBusy(false)
    }
  }, [activeId, busy, applySessionSnapshot])
  const cancelCompaction = useCallback(async () => {
    if (!activeId || !compactionPending) return
    try {
      const result = await window.api.cancelSessionCompaction(activeId)
      if (!result.ok) setNotice(result.error || '压缩取消失败')
    } catch (error) { setNotice(String((error as Error)?.message ?? error)) }
  }, [activeId, compactionPending])

  const navigateSessionNode = useCallback(async (request: SessionTreeNavigationRequest) => {
    if (busy || historyOperationRef.current || request.sessionId !== activeId) return { ok: false, error: '请先暂停当前任务并刷新节点树' }
    historyOperationRef.current = true
    setHistoryBusy(true)
    try {
      const result = await window.api.navigateSessionTree(request)
      if (result.snapshot && !result.navigation?.cancelled) applySessionSnapshot(result.snapshot, request.sessionId, true)
      if (!result.ok) setNotice(`${result.historyCommitted ? '节点已切换，界面记录未保存' : '节点切换失败'}：${result.error || (result.requiresReopen ? '请重新打开会话后再操作' : '请刷新后重试')}`)
      return result
    } catch (e) {
      return { ok: false, error: String((e as Error)?.message ?? e) }
    } finally {
      historyOperationRef.current = false
      setHistoryBusy(false)
    }
  }, [busy, activeId, applySessionSnapshot])

  const restoreSdkEditorText = useCallback((text: string): boolean => {
    if (busyRef.current || activeRef.current || submissionRef.current || historyOperationRef.current) return false
    if (composerDraftRef.current.input.length > 0 || composerDraftRef.current.attachments.length > 0) {
      setNotice('当前编辑器已有输入或附件，原问题已保留在历史节点提示中；请先清空编辑器后再恢复。')
      return false
    }
    composerDraftRef.current.input = text
    setInput(text)
    setMentionRefs([])
    setView('chat')
    setTimeout(() => composerRef.current?.focus(), 0)
    return true
  }, [])

  const deleteMessageAt = useCallback(async (at: number): Promise<void> => {
    if (busy || historyOperationRef.current || !window.confirm('删掉这条回答以及之后的所有内容？')) return
    historyOperationRef.current = true
    setHistoryBusy(true)
    try {
      const prefix = stripMedia(messages.slice(0, at))
      const snapshot = await commitHistoryRewind(window.api, prefix)
      if (snapshot) applySessionSnapshot(snapshot)
      else setMessages(messages.slice(0, at))
    } catch (e) { setNotice(`删除失败：${String((e as Error)?.message ?? e)}`) }
    finally { historyOperationRef.current = false; setHistoryBusy(false) }
  }, [busy, messages, applySessionSnapshot])

  const manageQueue = useCallback(async (id?: string): Promise<void> => {
    if (submissionRef.current) return
    submissionRef.current = true
    setQueuePending(true)
    try {
      if (id) setQueueSnapshot(await withdrawInstruction(window.api, id))
      else {
        await window.api.clearQueues()
        setQueueSnapshot(await window.api.queueStatus())
      }
    } catch (e) { setNotice(String((e as Error)?.message ?? e)) }
    finally { submissionRef.current = false; setQueuePending(false) }
  }, [])

  const deleteItem = useCallback(
    async (item: WorkItem) => {
      const label = item.type === 'task' ? '任务' : item.type === 'doc' ? '译文' : '论文'
      if (!window.confirm(`把${label}「${item.title}」移到回收站？之后可以在设置里找回。`)) return
      if (item.type === 'task') {
        await window.api.deleteSession(item.id)
        if (item.id === activeId) {
          setActiveId(null)
          setMessages([])
          setTitle('新任务')
          await newItem('task', activeProjectId)
        }
      } else if (item.type === 'doc') {
        await window.api.deleteDoc(item.id)
        if (item.id === openDocId) setOpenDocId('')
      } else {
        await window.api.deletePaper(item.id)
        if (item.id === openPaperId) setOpenPaperId('')
      }
      await refreshIndex()
    },
    [activeId, activeProjectId, openDocId, openPaperId, newItem, refreshIndex]
  )

  const renameItem = useCallback(
    async (item: WorkItem, value: string) => {
      if (item.type === 'task') await window.api.patchSession({ id: item.id, title: value })
      else if (item.type === 'doc') await window.api.patchDoc({ id: item.id, name: value })
      else await window.api.patchPaper({ id: item.id, title: value })
      if (item.type === 'task' && item.id === activeId) setTitle(value)
      await refreshIndex()
    },
    [activeId, refreshIndex]
  )

  const pinItem = useCallback(
    async (item: WorkItem) => {
      const pinned = !item.pinned
      if (item.type === 'task') await window.api.patchSession({ id: item.id, pinned })
      else if (item.type === 'doc') await window.api.patchDoc({ id: item.id, pinned })
      else await window.api.patchPaper({ id: item.id, pinned })
      await refreshIndex()
    },
    [refreshIndex]
  )

  const moveItem = useCallback(
    async (item: WorkItem, projectId: string) => {
      if (item.type === 'task') await window.api.patchSession({ id: item.id, projectId })
      else if (item.type === 'doc') await window.api.patchDoc({ id: item.id, projectId })
      else await window.api.patchPaper({ id: item.id, projectId })
      if (item.id === activeId) setActiveProjectId(projectId)
      await refreshIndex()
    },
    [activeId, refreshIndex]
  )

  const archiveItem = useCallback(
    async (item: WorkItem, archived: boolean) => {
      if (item.type === 'task') await window.api.patchSession({ id: item.id, archived })
      else if (item.type === 'doc') await window.api.patchDoc({ id: item.id, archived })
      else await window.api.patchPaper({ id: item.id, archived })
      await refreshIndex()
    },
    [refreshIndex]
  )

  const pickFiles = useCallback(async () => {
    const paths = await window.api.pickFiles()
    if (paths && paths.length > 0) setAttachments((prev) => Array.from(new Set([...prev, ...paths])))
  }, [])

  const choosePermission = useCallback(async (mode: PermissionMode) => {
    setMenu(null)
    setPermission(mode)
    const next = await window.api.setPermission(mode)
    savedCfgRef.current = next
    setCfg(next)
    setNotice(`任务权限：${PERMISSIONS.find((p) => p.key === mode)?.label}`)
    setTimeout(() => setNotice(''), 2500)
  }, [])

  const chooseModel = useCallback(async (ref: ModelRef) => {
    setMenu(null)
    const next = await window.api.setModel(ref)
    savedCfgRef.current = next
    setCfg(next)
    setModelRef(ref)
    const provider = next.providers.find((p) => p.id === ref.providerId)
    const model = provider?.models.find((m) => m.id === ref.modelId)
    setNotice(`本任务改用 ${provider?.name ?? ref.providerId} / ${model?.label ?? ref.modelId}，上下文保留`)
    setTimeout(() => setNotice(''), 2800)
  }, [])

  /** 思考档：本任务立即生效，同时记为对话槽的默认；不污染翻译/论文等其他工序 */
  const setThinkingLevel = useCallback(
    (level: AppConfig['runtime']['thinkingLevel']) => {
      if (!cfg) return
      const next: AppConfig = {
        ...cfg,
        defaults: { ...cfg.defaults, chat: { ...cfg.defaults.chat, thinking: level } }
      }
      setCfg(next)
      void window.api.setThinking(level)
      // 只提交改动的字段：整份覆盖会把别处刚改的设置抹掉
      void window.api.saveConfig({ defaults: { chat: { thinking: level } } }).then((saved) => {
        savedCfgRef.current = saved
        setCfg(saved)
      })
    },
    [cfg]
  )

  const chooseProject = useCallback(async () => {
    const next = await window.api.pickProject()
    if (!next) return
    savedCfgRef.current = next
    setCfg(next)
    await refreshIndex()
  }, [refreshIndex])

  const saveConfig = useCallback(async (): Promise<boolean> => {
    setCfgSaveError('')
    try {
      while (true) {
        // If an autosave is already writing, wait for it before diffing against its result.
        if (configSaveInFlightRef.current) {
          await configSaveInFlightRef.current
          continue
        }
        const draft = cfgDraftRef.current
        if (!draft) return true
        const base = savedCfgRef.current
        if (!base) {
          savedCfgRef.current = draft
          return true
        }
        const patch = diffConfig(base as unknown as Record<string, unknown>, draft as unknown as Record<string, unknown>)
        // llm is a derived endpoint snapshot (merge recalculates it from providers/activeModel).
        delete (patch as Record<string, unknown>).llm
        if (Object.keys(patch).length === 0) return true

        const request = window.api.saveConfig(patch as Partial<AppConfig>)
        configSaveInFlightRef.current = request
        let saved: AppConfig
        try {
          saved = await request
        } finally {
          if (configSaveInFlightRef.current === request) configSaveInFlightRef.current = null
        }
        savedCfgRef.current = saved
        const draftStillCurrent = cfgDraftRef.current === draft
        if (draftStillCurrent) {
          // Only adopt normalized server state if no newer UI draft appeared while saving.
          cfgDraftRef.current = saved
          setCfg(saved)
        }
        setSavedCfg(true)
        setTimeout(() => setSavedCfg(false), 1400)
        if (draftStillCurrent) return true
        // The request was for an older snapshot; loop and persist the newer draft before returning.
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      setCfgSaveError(`保存失败：${reason || '未知错误'}`)
      return false
    }
  }, [])
  flushSettingsRef.current = saveConfig


  const runTest = useCallback(async () => {
    if (!cfg) return
    setTesting(true)
    setTestResult(null)
    const res = await window.api.testConnection({ ...cfg, activeModel: modelRef ?? cfg.activeModel })
    setTestResult(res)
    setTesting(false)
  }, [cfg])

  const ctxLimit = useMemo(() => {
    const r = modelRef ?? cfg?.defaults.chat
    if (!cfg || !r) return 128000
    const m = cfg.providers.find((p) => p.id === r.providerId)?.models.find((x) => x.id === r.modelId)
    if (m?.contextWindow && m.contextWindow > 0) return m.contextWindow
    const fromLlm = Number(cfg.llm.contextWindow)
    return fromLlm > 0 ? fromLlm : 128000
  }, [cfg, modelRef])
  /** 最后一条带 usage 的回答就是当前 prompt 的真实占用；没有就显示空账本 */
  const lastUsage = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const u = messages[i].usage
      if (u) return u
    }
    return undefined
  }, [messages])
  /** 唯一计算入口：输入区、检查器、状态栏都读这一份 */
  const context = useMemo(() => contextUsage(lastUsage, ctxLimit), [lastUsage, ctxLimit])
  const totalTokens = useMemo(
    () => usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) + usage.output,
    [usage]
  )
  const project = cfg?.project ?? ''
  const permissionMeta = PERMISSIONS.find((p) => p.key === permission) ?? PERMISSIONS[3]
  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null
  const homeProject = projects.find((p) => p.id === homeProjectId) ?? null
  const taskScope = workspaceDir ? baseName(workspaceDir) : activeProject ? activeProject.name : '不在课题中'

  const createProject = useCallback(
    async (name: string) => {
      const list = await window.api.createProject({ name })
      setProjects(list)
      await refreshIndex()
    },
    [refreshIndex]
  )

  const bindProjectDir = useCallback(
    async (p: Project) => {
      const dir = await window.api.attachProjectDir()
      if (!dir) return
      setProjects(await window.api.updateProject({ id: p.id, workspaceDir: dir }))
      const restored = await window.api.getConfig()
      savedCfgRef.current = restored
      setCfg(restored)
      await refreshIndex()
    },
    [refreshIndex]
  )

  /** 课题 = 课题，点开看这一摊子的全部条目 */
  const openProject = useCallback((p: Project) => {
    setHomeProjectId(p.id)
    setView('project')
  }, [])

  /** 把当前任务挂到某个课题上；空课题 = 不在课题中 */
  const attachTaskTo = useCallback(
    async (projectId: string) => {
      setMenu(null)
      const target = projects.find((p) => p.id === projectId) ?? null
      const dir = target?.workspaceDir ?? ''
      setActiveProjectId(projectId)
      if (activeId) {
        await window.api.patchSession({ id: activeId, projectId, workspaceDir: dir })
        setWorkspaceDir(dir)
      }
      setNotice(projectId ? `已归入「${target?.name ?? '课题'}」` : '已设为不在课题中')
      setTimeout(() => setNotice(''), 2200)
      await refreshIndex()
    },
    [activeId, projects, refreshIndex]
  )

  const createProjectForTask = useCallback(async () => {
    const name = projName.trim()
    if (!name) return
    const dir = await window.api.attachProjectDir()
    const list = await window.api.createProject({ name, workspaceDir: dir })
    setProjects(list)
    setProjName('')
    const created = list.find((p) => p.name === name && (!dir || p.workspaceDir === dir))
    if (created) {
      setMenu(null)
      await attachTaskTo(created.id)
    } else {
      await refreshIndex()
    }
  }, [attachTaskTo, projName, refreshIndex])

  const resizeSidebar = useCallback(
    (width: number) => {
      if (!cfg) return
      setCfg({ ...cfg, ui: { ...cfg.ui, sidebarWidth: width } })
    },
    [cfg]
  )

  const titlebar = (
    <div className="titlebar">
      <div className="tb-left">
        <button
          className="tb-icon"
          title={sideCollapsed ? '展开侧栏' : '折叠侧栏'}
          onClick={() => setSideCollapsed((v) => !v)}
        >
          {sideCollapsed ? '»' : '«'}
        </button>
        <img className="tb-logo" src={logoSrc} alt="黑猫" />
        <span className="tb-app">黑猫</span>
        <span className="tb-sep" />
        <span className="tb-title">{visibleTitle}</span>
        {(view === 'paper' || view === 'translate') && (
          <button className="tb-chip document-owner" title="文稿所属课题" onClick={() => documentProject ? openProject(documentProject) : setView('tasks')}>
            {documentProject?.name ?? '未归入课题'} · 文稿
          </button>
        )}
      </div>
      <div className="tb-gap" />
      <div className="tb-actions">
        <JobsPanel
          onJump={(job) => {
            if (job.kind === 'chat' && job.sessionId) {
              void openItem({ id: job.sessionId, type: 'task', title: job.title, projectId: '' } as WorkItem)
            } else if (job.kind === 'translate') {
              if (job.docId) setOpenDocId(job.docId)
              setView('translate')
            } else if (job.kind === 'paper') {
              if (job.paperId) setOpenPaperId(job.paperId)
              setView('paper')
            }
          }}
        />        <button className={`tb-chip ${genOpen ? 'on' : ''}`} onClick={() => setGenOpen(true)} title="生成工作台（图片 / 视频）">
          <span className="ico gen-ico">✦</span>
          <span className="tb-chip-text tb-chip-text-short">生成</span>
        </button>
        <button
            className={`tb-chip ${inspOpen ? 'on' : ''}`}
            onClick={() => setInspOpen((v) => !v)}
            title="检查器：上下文、文件足迹、模型"
          >
            <span className="ico">{ICON.panel}</span>
            <span className="tb-chip-text tb-chip-text-short">检查器</span>
          </button>
        <button
          className={`tb-chip ${view === 'tasks' ? 'on' : ''}`}
          onClick={() => setView(view === 'tasks' ? 'chat' : 'tasks')}
          title="任务控制台：步骤、审批、运行记录"
        >
          <span className="ico">{ICON.tasks}</span>
          <span className="tb-chip-text tb-chip-text-short">任务</span>
        </button>
        <button className={`tb-chip ${view === 'settings' ? 'on' : ''}`} onClick={toggleSettings} title={view === 'settings' ? '返回工作台' : '设置（Ctrl+,）'}>
          <span className="ico">{ICON.settings}</span>
          <span className="tb-chip-text tb-chip-text-short">{view === 'settings' ? '返回' : '设置'}</span>
        </button>
      </div>
    </div>
  )

  const sidebar = (
    <Sidebar      scope="workbench"
      items={items}
      projects={projects}
      runs={taskRuns}
      activeId={view === 'chat' ? activeId : view === 'translate' ? openDocId : view === 'paper' ? openPaperId : null}
      width={cfg?.ui.sidebarWidth ?? 264}
      onResize={resizeSidebar}
      onNew={(type, projectId, kind) => void newItem(type, projectId, kind)}
      onOpen={(item) => void openItem(item)}
      onOpenRun={(run) => {
        const item = taskWorkItem(run, items)
        if (item) void openItem(item)
      }}
      onCreateProject={(name) => void createProject(name)}
      onRenameProject={(p, name) => void window.api.updateProject({ id: p.id, name }).then(setProjects)}
      onBindProjectDir={(p) => void bindProjectDir(p)}
      onOpenProject={openProject}
      onOpenSettings={toggleSettings}
      onDeleteProject={(p) => {
        if (!window.confirm(`删除课题「${p.name}」？课题里的任务、译文、论文会移到「任务」，不会被删掉。`)) return
        void window.api.deleteProject(p.id).then(async (list) => {
          setProjects(list)
          if (activeProjectId === p.id) setActiveProjectId('')
          await refreshIndex()
        })
      }}
      onRenameItem={(item, value) => void renameItem(item, value)}
      onDeleteItem={(item) => void deleteItem(item)}
      onPinItem={(item) => void pinItem(item)}
      onMoveItem={(item, projectId) => void moveItem(item, projectId)}
      onArchiveItem={(item, archived) => void archiveItem(item, archived)}
    />
  )

  /** 折叠后的窄轨：展开、新建、搜索、设置 */
  const sideRail = (
    <aside className="side-rail">
      <button className="rail-btn" title="展开侧栏" onClick={() => setSideCollapsed(false)}>
        »
      </button>
      <button className="rail-btn" title="新建任务" onClick={() => void newItem('task', activeProjectId)}>
        {ICON.plus}
      </button>
      <button className="rail-btn" title="搜索（Ctrl+K）" onClick={() => setPalette(true)}>
        {ICON.search}
      </button>
      <div className="rail-gap" />
      <button className={`rail-btn ${view === 'settings' ? 'on' : ''}`} title="设置（Ctrl+,）" onClick={toggleSettings}>
        {ICON.settings}
      </button>
    </aside>
  )

  const permissionMenu = menu === 'perm' && (
    <div className="menu perm-menu">
      {PERMISSIONS.map((p) => (
        <button key={p.key} className={`menu-item ${permission === p.key ? 'on' : ''}`} onClick={() => void choosePermission(p.key)}>
          <span className="menu-ico">{p.icon}</span>
          <span className="menu-body">
            <span className="menu-title">{p.label}</span>
            <span className="menu-desc">{p.desc}</span>
          </span>
          {permission === p.key && <span className="menu-check">{ICON.check}</span>}
        </button>
      ))}
    </div>
  )

  const projectMenu = menu === 'project' && (
    <div className="menu project-menu">
      <div className="menu-label">这条任务挂在哪个课题下</div>
      {projects
        .filter((p) => !p.archived)
        .map((p) => (
          <button
            key={p.id}
            className={`menu-item ${p.id === activeProjectId ? 'on' : ''}`}
            onClick={() => void attachTaskTo(p.id)}
          >
            <span className="ctx-dot" style={{ background: p.color }} />
            <span className="menu-body">
              <span className="menu-title">{p.name}</span>
              <span className="menu-desc">{p.workspaceDir ? baseName(p.workspaceDir) : '还没绑定工作目录'}</span>
            </span>
            {p.id === activeProjectId && <span className="menu-check">{ICON.check}</span>}
          </button>
        ))}
      <button
        className={`menu-item ${!activeProjectId ? 'on' : ''}`}
        onClick={() => void attachTaskTo('')}
      >
        <span className="menu-ico">{ICON.chat}</span>
        <span className="menu-body">
          <span className="menu-title">不在课题中工作</span>
          <span className="menu-desc">落到「任务」区，可读任意目录文件</span>
        </span>
        {!activeProjectId && <span className="menu-check">{ICON.check}</span>}
      </button>
      <div className="menu-foot project-new">
        <input
          value={projName}
          placeholder="新课题名称"
          onChange={(e) => setProjName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void createProjectForTask()
          }}
        />
        <button className="btn ghost" onClick={() => void createProjectForTask()}>
          新建并绑目录
        </button>
      </div>
    </div>
  )

  const inspector = inspOpen && cfg ? messages.length === 0 ? (
    <aside className="insp">
      <div className="insp-head"><strong>检查器</strong><button className="sn-mini" onClick={() => setInspOpen(false)} title="收起检查器">×</button></div>
      <div className="task-detail">
        <p>这里会显示当前对话的上下文用量与读写过的文件，方便核对任务过程。</p>
        <p>先配置模型并开始任务，完成后可检查来源和文件改动。</p>
        <button className="btn" onClick={() => {
          if (needsModel) { setSettingsSection('model'); if (view !== 'settings') toggleSettings() }
          else { setView('chat'); setTimeout(() => composerRef.current?.focus(), 0) }
        }}>{needsModel ? '去配置模型' : '开始任务'}</button>
      </div>
    </aside>
  ) : (
    <InspectorPane
      cfg={cfg}
      title={visibleTitle}
      projectName={(visibleItem ? documentProject : activeProject)?.name ?? ''}
      projectColor={(visibleItem ? documentProject : activeProject)?.color ?? 'var(--muted-3)'}
      workspaceDir={workspaceDir}
      modelRef={modelRef}
      permission={permission}
      messages={messages}
      usage={usage}
      context={context}
      busy={busy}
      onPickModel={(r) => void chooseModel(r)}
      onManageModels={() => { setSettingsSection('model'); if (view !== 'settings') toggleSettings() }}
      onOpenPath={(dir) => void window.api.openPath(dir)}
      onClose={() => setInspOpen(false)}
    />
  ) : null

  const composer = (
    <div className="composer-wrap">
      {attachments.length > 0 && (
        <div className="attachments">
          {attachments.map((p) => (
            <span key={p} className="attachment" title={p}>
              {p.split('\\').pop()}
              <button onClick={() => setAttachments((prev) => prev.filter((x) => x !== p))}>×</button>
            </span>
          ))}
        </div>
      )}
      <div className="composer">
        {mentionQ && (() => {
          const q = mentionQ.q.toLowerCase()
          const files = mentionFiles.filter((f) => f.name.toLowerCase().includes(q)).slice(0, 6)
          const docs = mentionDocs.filter((d) => d.name.toLowerCase().includes(q)).slice(0, 4)
          const papers = mentionPapers.filter((p) => p.title.toLowerCase().includes(q)).slice(0, 4)
          const snips = snippets.filter((s) => s.text.toLowerCase().includes(q)).slice(0, 4)
          const empty = !files.length && !docs.length && !papers.length && !snips.length
          return (
            <div className="mention-panel">
              <div className="mention-head">
                <span>@ 引用{mentionQ.q ? ` · ${mentionQ.q}` : ''}</span>
                <button className="sn-mini" onClick={() => setMentionQ(null)}>
                  ×
                </button>
              </div>
              {empty ? <div className="mention-empty">没有匹配的内容</div> : null}
              {files.length > 0 && <div className="mention-group">工作目录文件</div>}
              {files.map((f) => (
                <button key={f.path} className="mention-row" title={f.path} onClick={() => pickMention('file', f.path, f.name)}>
                  <span className="k">文件</span>
                  <span className="t">{f.name}</span>
                </button>
              ))}
              {docs.length > 0 && <div className="mention-group">译文</div>}
              {docs.map((d) => (
                <button key={d.id} className="mention-row" onClick={() => pickMention('doc', d.id, d.name)}>
                  <span className="k">译文</span>
                  <span className="t">{d.name}</span>
                </button>
              ))}
              {papers.length > 0 && <div className="mention-group">论文</div>}
              {papers.map((p) => (
                <button key={p.id} className="mention-row" onClick={() => pickMention('paper', p.id, p.title)}>
                  <span className="k">论文</span>
                  <span className="t">{p.title}</span>
                </button>
              ))}
              {snips.length > 0 && <div className="mention-group">素材</div>}
              {snips.map((s) => (
                <button key={s.id} className="mention-row" onClick={() => pickMention('snippet', s.id, s.source.sectionTitle || s.text.slice(0, 16))}>
                  <span className="k">素材</span>
                  <span className="t">{s.text.replace(/\s+/g, ' ').slice(0, 34)}</span>
                </button>
              ))}
            </div>
          )
        })()}
        <textarea
          ref={composerRef}
          value={input}
          placeholder={
            '给助手发消息，Enter 发送，Shift+Enter 换行；输入 @ 引用文件/素材/译文/论文'
          }
          onChange={(e) => {
            const v = e.target.value
            composerDraftRef.current.input = v
            setInput(v)
            setMentionQ(activeMention(v))
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Escape' && mentionQ) {
              setMentionQ(null)
              return
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void send()
            }
          }}
          rows={1}
        />
        <div className="composer-bar">
          <button className="icon-btn" title="附带文件" onClick={pickFiles}>
            {ICON.paperclip}
          </button>
          <button className="chip" title="管理并使用技能、扩展与提示模板" onClick={() => {
            setSettingsSection('task-resources')
            if (view !== 'settings') toggleSettings()
          }}>任务资源</button>

          <button
            className={`chip project ${menu === 'project' ? 'open' : ''}`}
            onClick={() => setMenu(menu === 'project' ? null : 'project')}
            title={workspaceDir || activeProject?.workspaceDir || '这条任务还没有工作目录'}
          >
            <span className="ico">{ICON.folder}</span>
            {taskScope}
            <span className="chip-caret">{ICON.down}</span>
          </button>

          <button className={`chip ${menu === 'perm' ? 'open' : ''}`} onClick={() => setMenu(menu === 'perm' ? null : 'perm')}>
            <span className="chip-ico">{permissionMeta.icon}</span>
            {permissionMeta.label}
            <span className="chip-caret">{ICON.down}</span>
          </button>

          <div className="spacer" />

          <button
            className={`chip ${findOpen ? 'open' : ''}`}
            title="会话内搜索（Ctrl+F）"
            onClick={() => {
              setFindOpen((v) => !v)
              setTimeout(() => findInputRef.current?.focus(), 0)
            }}
          >
            搜索
          </button>
          <button className={`chip ${outlineOpen ? 'open' : ''}`} title="按轮次看这份会话" onClick={() => setOutlineOpen((v) => !v)}>
            大纲
          </button>
          {!atBottom && messages.length > 0 && (
            <button
              className="chip to-bottom-chip"
              title="回到底部（不遮挡正文）"
              onClick={() => {
                const el = scrollRef.current
                if (!el) return
                stickBottom.current = true
                setAtBottom(true)
                el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
              }}
            >
              ↓ 回到底部
            </button>
          )}

          {busy && (
            <div className="queue-chip" title={queueMode === 'steer' ? '下一个工具批次边界插话' : '本轮结束后追加执行'}>
              <button onClick={() => {
                setQueueMode(queueMode === 'steer' ? 'follow' : 'steer')
                composerRef.current?.focus()
              }} aria-label="切换运行中发送方式">
                {queueMode === 'steer' ? '插话' : '追加'}
              </button>
              <span className="queue-count">待执行 {queueSnapshot.queued}</span>
            </div>
          )}

          <button className="gen-open-btn" onClick={() => setGenOpen(true)} title="打开生成工作台（图片 / 视频）">
            ✦ 生成
          </button>

          {cfg && (
            <ModelPicker
              cfg={cfg}
              value={modelRef}
              fallback={cfg.defaults.chat}
              onPick={(r) => void chooseModel(r)}
              onPickImage={() => setGenOpen(true)}
              onManage={() => {
                setSettingsSection('model')
                if (view !== 'settings') toggleSettings()
              }}
              onConfig={setCfg}
              thinking={cfg.defaults.chat.thinking ?? cfg.runtime.thinkingLevel}
              onThinking={setThinkingLevel}
            />
          )}

          {compactInfo && (
            <button
              className="ctx-compacted"
              onClick={() => setCompactInfo(null)}
              title={`已压缩：压掉较早 ${compactInfo.dropped} 条 / 约 ${compactInfo.chars} 字，保留最近 ${compactInfo.kept} 条（点掉这个角标）`}
            >
              压缩 −{compactInfo.dropped} 条
            </button>
          )}

          <SessionCompactionControl info={sdkCompaction?.sessionId === activeId ? sdkCompaction.info : undefined}
            disabled={!activeId || busy || historyBusy || messages.length === 0} pending={compactionPending}
            onCompact={() => void compactSession()} onCancel={() => void cancelCompaction()} />
          <CtxMeter context={context} />

          {busy ? (
            <>
              <button className="btn primary queue-send" disabled={!input.trim() || queuePending} onClick={send}>{queueMode === 'steer' ? '发送插话' : '发送追加'}</button>
              <button className="btn queue-pause" title="暂停当前任务，可从现场继续" onClick={abort}>暂停任务</button>
            </>
          ) : (
            <>
              {canContinue && (
                <button className="continue-btn" title="从断点接着写" onClick={continueRun}>
                  接着写
                </button>
              )}
              <button className="send-btn" title="发送" aria-label="发送" onClick={send} disabled={!input.trim() || historyBusy}>
                {ICON.send}
              </button>
            </>
          )}
        </div>

        {(busy || queueSnapshot.items.length > 0) && <InstructionQueue snapshot={queueSnapshot} pending={queuePending} onWithdraw={(id) => void manageQueue(id)} onClear={() => void manageQueue()} />}
        {busy && <p className="queue-support-note">运行中仅支持文本；附件和 @ 引用请等本轮结束后发送。</p>}
        {historyBusy && <p className="queue-support-note" role="status">正在保存任务现场，请稍候…</p>}
        {menu && <div className="menu-mask" onClick={() => setMenu(null)} />}
        {permissionMenu}
        {projectMenu}
      </div>
      <div className="composer-note">
        {workspaceDir ? `默认目录 ${workspaceDir} · 可访问任意路径` : '可访问本机任意路径'}
        {totalTokens > 0 &&
          ` · 会话累计 ${formatTokenCount(
            usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
          )} in / ${formatTokenCount(usage.output)} out · 上下文 ${formatPercent(context.percent)}`}
      </div>
    </div>
  )

  const chatView = (
    <section className="main chat-main">
      <div className="chat-col">
        <SessionMigration activeId={activeId} busy={busy || historyBusy} revision={items} onChanged={() => { void refreshIndex() }} />
        {activeId && <SessionNodeTree key={activeId} activeId={activeId} busy={busy || historyBusy} revision={messages} activationRevision={activationRevision} onNavigate={navigateSessionNode} onRestoreEditorText={restoreSdkEditorText} />}
        {activeId && <SessionTree activeId={activeId} busy={busy || historyBusy} revision={items} onSelect={(id) => {
          const item = items.find((i) => i.type === 'task' && i.id === id)
          void openItem(item ?? { id, type: 'task', title: '会话', projectId: '', pinned: false, archived: false, updatedAt: 0 }).catch((e) => setNotice(`切换分支失败：${String(e?.message ?? e)}`))
        }} />}
        {findOpen && (
          <div className="chat-find">
            <input
              ref={findInputRef}
              value={findQ}
              onChange={(e) => setFindQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') goFind(1)
              }}
              placeholder="在本会话里搜…（Ctrl+F）"
            />
            <span className="chat-find-count">
              {findQ.trim() ? (findMatches.length ? `${findAt + 1}/${findMatches.length}` : '0/0') : ''}
            </span>
            <button className="sn-mini" title="上一个" onClick={() => goFind(-1)} disabled={!findMatches.length}>
              ↑
            </button>
            <button className="sn-mini" title="下一个" onClick={() => goFind(1)} disabled={!findMatches.length}>
              ↓
            </button>
            <button className="sn-mini" title="关闭" onClick={() => setFindOpen(false)}>
              ×
            </button>
          </div>
        )}
        {outlineOpen && (
          <div className="chat-outline">
            <div className="chat-outline-head">
              <span>消息大纲</span>
              <button className="sn-mini" onClick={() => setOutlineOpen(false)}>
                ×
              </button>
            </div>
            {outlineRounds.length === 0 ? (
              <div className="chat-outline-empty">还没有对话</div>
            ) : (
              outlineRounds.map((r, i) => (
                <button key={r.id} className="chat-outline-row" onClick={() => jumpToMsg(r.id)} title={r.title}>
                  <span className="n">{i + 1}</span>
                  <span className="t">{r.title}</span>
                  {r.tools > 0 && <span className="k">{r.tools} 工具</span>}
                </button>
              ))
            )}
          </div>
        )}
        <div
          className="thread"
          ref={scrollRef}
          onScroll={(e) => {
            const el = e.currentTarget
            // 位置随手记：切会话、切视图都靠这份记录复原，不依赖某个“离开前”时机
            if (activeIdRef.current) scrollMem.current[activeIdRef.current] = el.scrollTop
            const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 96
            stickBottom.current = bottom
            setAtBottom(bottom)
          }}
        >
        {messages.length === 0 ? (
          <div className="hero">
            <h1>今天想让我做什么？</h1>
            <p>说出要解决的问题，完成后会得到可核对的回答、文稿或文件。</p>
            {needsModel && (
              <div className="task-console-empty">
                <strong>先配置一个对话模型</strong>
                <span>打开模型设置 → 添加供应商和模型 → 启用后回来开始任务。</span>
                <button className="btn primary" onClick={() => { setSettingsSection('model'); toggleSettings() }}>去配置模型</button>
              </div>
            )}
            <div className="suggest">
              {[
                ['读 package.json', baseName(project || '工作区')],
                ['列出工作区目录', baseName(project || '工作区')],
                ['解释引用可核验', '写作方法']
              ].map(([t, meta], i) => (
                <button
                  key={t}
                  className="suggest-row"
                  onClick={() =>
                    setInput(
                      i === 0
                        ? '读一下当前项目的 package.json，用一句话说明它是什么工程'
                        : i === 1
                          ? `列出 ${project || '当前工作区'} 下的目录，挑三个告诉我各是什么课题`
                          : '帮我解释「引用可核验」在论文写作里具体指什么'
                    )
                  }
                >
                  <span className="suggest-title">{t}</span>
                  <span className="suggest-meta">{meta}</span>
                  <span className="ico">{ICON.arrow}</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="flow">
            {draftUi && (
              <div className="pp-restore">
                <span>上次这一步没写完就中断了，草稿比已保存的多 {Math.max(0, draftUi.ui.length - messages.length)} 条</span>
                <button
                  className="pp-tool"
                  onClick={() => {
                    setMessages(draftUi.ui)
                    setDraftUi(null)
                    setNotice('已恢复上次的草稿')
                  }}
                >
                  恢复
                </button>
                <button
                  className="pp-tool"
                  onClick={() => {
                    void window.api.clearSessionDraft(activeId ?? undefined)
                    setDraftUi(null)
                  }}
                >
                  丢弃
                </button>
              </div>
            )}
            {messages.map((m, mi) =>
              m.role === 'user' ? (
                <div key={m.id} id={`msg-${m.id}`} className={`user-row ${findHit === m.id ? 'find-hit' : ''}`}>
                  {editingId === m.id ? (
                    <div className="user-edit">
                      <textarea
                        autoFocus
                        value={editText}
                        rows={Math.min(8, Math.max(2, Math.ceil(editText.length / 60)))}
                        onChange={(e) => setEditText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') setEditingId(null)
                          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                            void sendText(editText, messages.slice(0, mi), m)
                          }
                        }}
                      />
                      <div className="user-edit-acts">
                        <button onClick={() => setEditingId(null)}>取消</button>
                        <button
                          className="primary"
                          disabled={historyBusy || !editText.trim()}
                          onClick={() => {
                            void sendText(editText, messages.slice(0, mi), m)
                          }}
                        >
                          重发
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="user-bubble">{m.content}</div>
                      {!busy && (
                        <div className="user-acts">
                          <button
                            title="复制这条消息"
                            onClick={() => void navigator.clipboard.writeText(m.content)}
                          >
                            复制
                          </button>
                          <button
                            title="改完从这条重发"
                            onClick={() => {
                              setEditText(m.content)
                              setEditingId(m.id)
                            }}
                          >
                            改
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              ) : (
                <div key={m.id} id={`msg-${m.id}`} className={`assistant-row ${findHit === m.id ? 'find-hit' : ''}`}>
                  <div className="assistant-card">
                  {m.tools.length > 0 && (
                    <ToolList
                      tools={m.tools}
                      onRetry={(t) => void retryToolRow(m.id, t)}
                      onUndo={(t) => void undoToolRow(m.id, t)}
                      onRevert={(t, idx) => void revertHunkRow(m.id, t, idx)}
                    />
                  )}

                  {!!m.images?.length && (
                    <div className="msg-imgs">
                      {m.images
                        .filter((img) => img.dataUrl || img.path)
                        .map((img, i) => (
                          <figure key={i} className="msg-img">
                            <img
                              src={img.dataUrl || mediaFileUrl(img.path)}
                              alt="生成图片"
                              onClick={() => void window.api.revealPath(img.path)}
                              title="在文件夹里显示"
                            />
                            <figcaption onClick={() => void window.api.revealPath(img.path)} title={img.path}>
                              {fileName(img.path)}
                            </figcaption>
                          </figure>
                        ))}
                    </div>
                  )}

                  {m.content ? <StreamText text={m.content} streaming={m.streaming} /> : m.streaming ? <div className="md thinking">思考中</div> : null}

                  {m.error && (() => {
                    // 错误可恢复（v9 §6 P0-5）：原文照常显示，下面按类型给「重试 / 换模型或端点 / 新建会话」
                    const advice = classifyError(m.error)
                    return (
                      <div className="msg-error">
                        <div>{m.error}</div>
                        <div className="msg-error-hint">
                          {advice.label}：{advice.hint}
                        </div>
                        <div className="msg-acts">
                          {advice.canRetry && (
                            <button className="sn-mini" title="同一上下文重新回答" onClick={() => retryAt(mi)}>
                              重试
                            </button>
                          )}
                          {advice.suggestModel && (
                            <button
                              className="sn-mini"
                              title="到设置里换模型或换供应商端点"
                              onClick={() => {
                                setSettingsSection('model')
                                if (view !== 'settings') toggleSettings()
                              }}
                            >
                              换模型 / 端点
                            </button>
                          )}
                          {advice.suggestCompact && (
                            <button
                              className="sn-mini"
                              title="上下文超过模型上限：新开一个会话继续"
                              onClick={async () => {
                                const n = await window.api.newSession({ projectId: activeProjectId, workspaceDir })
                                setActiveId(n.id)
                                setWorkspaceDir(n.workspaceDir)
                                setMessages([])
                                setTitle('新对话')
                                setCanContinue(false)
                              }}
                            >
                              新建会话
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })()}

                  {!m.streaming && m.run && <RunTrace run={m.run} />}

                  {!m.streaming && (m.elapsedMs || m.usage) && (
                    <div className="turn-meta">
                      <span className="rule" />
                      <span>
                        {m.error ? '已中断' : '已完成'}
                        {m.elapsedMs ? ` · ${(m.elapsedMs / 1000).toFixed(1)}s` : ''}
                        {m.usage ? ` · ${fmtTokens(m.usage.input)} → ${fmtTokens(m.usage.output)}` : ''}
                      </span>
                    </div>
                  )}

                  {!m.streaming && Boolean(m.content.trim() || m.error) && (
                    <div className="msg-acts">
                      {m.content.trim().length > 20 && (
                        <button
                          className="sn-mini"
                          title="把这段回答存进课题素材，之后论文里可一键引用"
                          onClick={() =>
                            void saveSnippet({
                              kind: 'note',
                              text: m.content.trim(),
                              projectId: activeProjectId,
                              source: { sessionId: activeId ?? undefined, docName: title }
                            })
                          }
                        >
                          存素材
                        </button>
                      )}
                      <button
                        className="sn-mini"
                        title="复制这条回答"
                        onClick={() => void navigator.clipboard.writeText(m.content.trim())}
                      >
                        复制
                      </button>
                      <button className="sn-mini" title="用同一上下文重新回答" onClick={() => retryAt(mi)}>
                        重试
                      </button>
                      <button className="sn-mini" title="从这里分出一个新会话，后面再改也不影响原会话" onClick={() => void branchAt(mi)}>
                        分支
                      </button>
                      <button
                        className="sn-mini"
                        title="删掉这条回答及其后的内容"
                        disabled={busy || historyBusy}
                        onClick={() => void deleteMessageAt(mi)}
                      >
                        删除
                      </button>
                    </div>
                  )}
                  </div>
                </div>
              )
            )}
          </div>
        )}
      </div>
      {todos.length > 0 && (
        <div className="todo-strip">
          <div className="todo-strip-head">
            <span>
              待办 {todos.filter((t) => t.done).length}/{todos.length}
            </span>
            <button className="sn-mini" onClick={() => setTodos([])} title="收起（不影响助手继续执行）">
              ×
            </button>
          </div>
          <div className="todo-strip-body">
            {todos.map((t, i) => (
              <div key={`${i}-${t.text}`} className={`todo-item ${t.done ? 'done' : ''}`}>
                <span className="box">{t.done ? '✓' : ''}</span>
                <span className="txt">{t.text}</span>
              </div>
            ))}
          </div>
        </div>
      )}
      {composer}
      </div>
      {inspector}
      {!inspOpen && (
        <button className="insp-tab" title="展开检查器" onClick={() => setInspOpen(true)}>
          <span>检查器</span>
        </button>
      )}
    </section>
  )

  const settingsPane = cfg && (
    <SettingsView
      cfg={cfg}
      info={info}
      section={settingsSection}
      onSection={setSettingsSection}
      taskResources={<TaskResourcesPanel api={window.api.taskResources} onUsePrompt={async (command) => {
        if (input.trim()) {
          setNotice('请先发送或清空当前任务输入，再放入资源命令；原输入已保留。')
          return
        }
        if (!await flushSettingsRef.current()) return
        // 主进程在发送时展开命令；预览正文不能再次作为命令发送。
        setInput(command)
        setMentionQ(null)
        setView('chat')
        setTimeout(() => composerRef.current?.focus(), 0)
      }} />}
      onChange={(next) => { cfgDraftRef.current = next; setCfg(next); setPermission(next.permission) }}
      onSave={saveConfig}
      saved={savedCfg}
      saveError={cfgSaveError}
      testing={testing}
      testResult={testResult}
      onTest={runTest}
      onPickProject={chooseProject}
      onOpenData={() => void window.api.openDataDir()}
      onIndexChanged={() => void refreshIndex()}
      onBack={toggleSettings}
    />
  )
  return (
    <div className="app">
      {titlebar}
      <CommandPalette
        open={palette}
        items={items}
        projects={projects}
        onClose={() => setPalette(false)}
        onOpenItem={(item) => void openItem(item)}
        onNewTask={() => void newItem('task', activeProjectId)}
        onNewDoc={() => void newItem('doc', activeProjectId)}
        onNewPaper={() => void newItem('paper', activeProjectId)}
        onOpenSettings={toggleSettings}
        onFind={() => {
          setFindOpen(true)
          setTimeout(() => findInputRef.current?.focus(), 0)
        }}
        onOutline={() => setOutlineOpen(true)}
        onOpenGen={() => setGenOpen(true)}
        onBackup={() => {
          void window.api.backupData().then(() => setNotice('已备份一份数据'))
          setTimeout(() => setNotice(''), 2500)
        }}
      />
      {confirmReq && (
        <div className="confirm-mask">
          <div className="confirm-card">
            <div className="confirm-head">
              <span className="confirm-dot" />
              <span>需要确认</span>
            </div>
            <div className="confirm-desc">
              助手准备执行 <b>{confirmReq.name}</b>，这会改动本机文件。
            </div>
            <ConfirmChangePreview key={confirmReq.id} name={confirmReq.name} args={confirmReq.args} />
            <div className="confirm-actions">
              <button
                className="btn ghost"
                onClick={() => {
                  void window.api.replyConfirm(confirmReq.id, false)
                  setConfirmReq(null)
                }}
              >
                拒绝
              </button>
              <button
                className="btn primary"
                onClick={() => {
                  void window.api.replyConfirm(confirmReq.id, true)
                  setConfirmReq(null)
                }}
              >
                允许
              </button>
            </div>
          </div>
        </div>
      )}
      {notice && <div className="task-control-notice" role="status"><span>{notice}</span><button className="btn" onClick={() => setNotice('')}>关闭提示</button></div>}
      <div className="body">
        {view === 'settings' ? (
          <div className="mod">{settingsPane ?? <section className="main" />}{inspector}</div>
        ) : (
          <div className="mod">
            {sideCollapsed ? sideRail : sidebar}
            {view === 'chat' && chatView}
            {view === 'project' && homeProject && (
              <ProjectHome
                project={homeProject}
                items={items}
                snippets={snippets.filter((s) => !s.projectId || s.projectId === homeProject.id)}
                onOpenItem={(item) => void openItem(item)}
                onOpenSnippet={(s) => {
                  if (s.source.docId) {
                    setOpenDocId(s.source.docId)
                    setView('translate')
                  } else if (s.source.paperId) {
                    setOpenPaperId(s.source.paperId)
                    setView('paper')
                  }
                }}
                onRemoveSnippet={(id) => void window.api.removeSnippet(id).then(refreshSnippets)}
                onNew={(type) => void newItem(type, homeProject.id)}
                onOpenDir={() => void window.api.openPath(homeProject.workspaceDir)}
                onBindDir={() => void bindProjectDir(homeProject)}
              />
            )}
            {view === 'tasks' && (
              <TaskConsole
                activeSessionId={activeId}
                items={items}
                runs={taskRuns}
                needsModel={needsModel}
                newTaskDisabled={busy || historyBusy}
                onResumeRun={(run) => void resumeTaskRun(run)}
                onPauseRun={(run) => {
                  if (run.sessionId !== activeId || !busy) return
                  void abort().catch((e) => setNotice(`暂停失败：${String(e?.message ?? e)}`))
                }}
                activeModelLabel={cfg ? `${(modelRef ?? cfg.defaults.chat).providerId} / ${(modelRef ?? cfg.defaults.chat).modelId}` : ''}
                pendingApproval={confirmReq ? `待审批：${confirmReq.name}` : ''}
                pendingApprovalTaskRunId={confirmReq?.taskRunId}
                onConfigureModel={() => { setSettingsSection('model'); toggleSettings() }}
                onOpenItem={(item) => void openItem(item)}
                onNewTask={() => void newItem('task', activeProjectId)}
                onNewDoc={() => void newItem('doc', activeProjectId)}
                onNewPaper={() => void newItem('paper', activeProjectId)}
                onContinueConversation={() => {
                  setView('chat')
                  setTimeout(() => composerRef.current?.focus(), 0)
                }}
                onOpenRun={(run) => {
                  const item = taskWorkItem(run, items)
                  if (item) void openItem(item)
                }}
              />
            )}
            {view === 'translate' && (
              <TranslateView
                cfg={cfg}
                openId={openDocId}
                focusSeg={translateFocus}
                snippets={snippets}
                onSaveSnippet={saveSnippet}
                onCfg={setCfg}
                onChanged={() => void refreshIndex()}
              />
            )}
            {view === 'paper' && (
              <PaperView
                cfg={cfg}
                openId={openPaperId}
                snippets={snippets}
                onSaveSnippet={saveSnippet}
                onCfg={setCfg}
                onChanged={() => void refreshIndex()}
                onOpenTranslate={(docId, seg) => {
                  setOpenDocId(docId)
                  setTranslateFocus(seg)
                  setView('translate')
                }}
              />
            )}
            {view !== 'chat' && inspector}
          </div>
        )}
      </div>
      {genOpen && cfg && (
        <GenWorkbench
          cfg={cfg}
          onCfg={setCfg}
          onClose={() => setGenOpen(false)}
          onSettings={() => {
            setGenOpen(false)
            setSettingsSection('model')
            if (view !== 'settings') toggleSettings()
          }}
        />
      )}
    </div>
  )
}


