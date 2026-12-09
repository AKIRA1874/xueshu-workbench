import type { ChangeSet } from '../../shared/changeSet'
import type { RunEvent, TaskRun } from '../../shared/taskRun'
import type { SectionContract } from '../../shared/sectionContract'
import type { TranslationSegment } from '../../shared/translationDocument'
import type { TranslationReview, TranslationExportPayload } from '../../shared/types'
import type { TaskResourcesApi } from '../../shared/taskResources'
import type { McpServerStatus } from '../../pi/mcp'
import type { PiSessionMigrationRequest, PiSessionMigrationResult } from '../../main/piSessionMigration'
import type { SessionCompaction, SessionCompactionRequest } from '../../shared/sessionCompaction'
export type { SessionCompaction } from '../../shared/sessionCompaction'
import type { SessionTreeSnapshot, SessionTreeNavigationRequest, SessionTreeNavigationResult } from '../../shared/sessionTree'
export type { SessionTreeSnapshot, SessionTreeNavigationRequest, SessionTreeNavigationResult } from '../../shared/sessionTree'

export type PermissionMode = 'plan' | 'confirm' | 'auto' | 'full'

export type ApiFormat = 'openai' | 'anthropic' | 'ollama'

export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high'

/** 生成类参数，按模型用途解释 */
export interface MediaParams {
  size?: string
  aspectRatio?: string
  seconds?: number
  mode?: 'text' | 'keyframe' | 'reference'
  n?: number
}

/** 模型槽：模型 + 本槽位的思考档 + 生成参数 */
export interface ModelSlot {
  providerId: string
  modelId: string
  thinking?: ThinkingLevel
  params?: MediaParams
}

/** 模型能力参数：来源可能是接口字段 / 名称推断 / 手动修改 */
export interface ModelCaps {
  contextWindow: number
  maxOutput: number
  vision: boolean
  tools: boolean
  reasoning: boolean
  capsSource?: 'api' | 'inferred' | 'manual'
}

export interface ProviderModel extends ModelCaps {
  id: string
  label: string
  /** 用途：对话 / 生图 / 视频 */
  kind?: 'chat' | 'image' | 'video'
  enabled: boolean
  source: 'fetched' | 'manual' | 'preset'
  addedAt: number
  reasoningDialect?: 'openai' | 'none'
  pricePerSecond?: number
  priceCurrency?: string
}

export interface Provider {
  id: string
  name: string
  baseUrl: string
  apiFormat: ApiFormat
  apiKey: string
  enabled: boolean
  models: ProviderModel[]
  lastCheck?: { at: number; ok: boolean; ms: number; message?: string }
}

export interface ModelRef {
  providerId: string
  modelId: string
}

export interface LlmConfig {
  baseUrl: string
  apiKey: string
  model: string
  temperature: number
  maxTokens: number
  contextWindow: number
  apiFormat?: ApiFormat
  reasoning?: boolean
  reasoningDialect?: 'openai' | 'none'
  thinking?: ThinkingLevel
}

/** 视频任务：与主进程 src/main/video.ts 的 VideoJob 对齐 */
export interface VideoJob {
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

export interface McpServerEntry {
  type?: 'stdio' | 'http'
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  enabled?: boolean
  description?: string
  timeout?: number
}

export interface AppConfig {
  version: number
  llm: LlmConfig
  providers: Provider[]
  activeModel: ModelRef
  defaults: { chat: ModelSlot; translate: ModelSlot; paper: ModelSlot; vision: ModelSlot }
  /** 曾指定过、现已不存在的模型：设置页只读备查（写盘时已改成「自动」） */
  legacyRefs?: { providerId: string; modelId: string; where: string; at: number }[]
  permission: PermissionMode
  pricing: { currency: string; inputPerMillion: number; outputPerMillion: number }
  workspace: { defaultRoot: string; roots: string[] }
  project: string
  translateConcurrency: number
  translate: { target: string; style: 'academic' | 'literal' | 'plain'; exportFormat: 'mono' | 'dual' | 'txt' }
  paper: { words: number; exportStyle: 'gbt' | 'apa' | 'mla' | 'chicago' | 'ieee' | 'latex' | 'bib' }
  ui: { sidebarWidth: number; fontScale?: number; theme?: 'dark' | 'light' | 'system' }
  runtime: {
    thinkingLevel: 'off' | 'low' | 'medium' | 'high'
    cacheRetention: 'none' | 'short' | 'long'
    transport: 'auto' | 'sse' | 'websocket' | 'websocket-cached'
    sampling: string
    samplingByThinking: string
    maxTurns: number
    tokenBudget: number
    steeringMode: 'one-at-a-time' | 'all'
    followUpMode: 'one-at-a-time' | 'all'
    telemetry: boolean
    cacheWarming: boolean
    headers: string
    remoteMode: boolean
    remoteUrl: string
    remoteToken: string
  }
  media: {
    imageModel?: ModelSlot
    classifierModel?: ModelSlot
    videoModel?: ModelSlot
  }
  video: {
    mode: 'text' | 'keyframe' | 'reference'
    seconds: number
    size: string
    aspectRatio: string
  }
  mcpServers: Record<string, McpServerEntry>
  network: { proxyUrl: string }
}

export type ModuleKey = 'chat' | 'translate' | 'paper'

export interface Project {
  id: string
  name: string
  color: string
  icon?: string
  /** 项目绑定的工作目录 */
  workspaceDir: string
  /** 老数据兼容字段，新项目不再写 */
  module?: ModuleKey
  archived: boolean
  order: number
  createdAt: number
}

export type ItemType = 'task' | 'doc' | 'paper'

/** 素材：引文 / 译文 / 笔记 / 数据，任务、译文、论文共用 */
export type SnippetKind = 'quote' | 'translation' | 'note' | 'data'

export interface SnippetSource {
  docId?: string
  docName?: string
  paperId?: string
  paperTitle?: string
  sectionTitle?: string
  sessionId?: string
  page?: string
  url?: string
  author?: string
  year?: string
}

export interface Snippet {
  id: string
  projectId: string
  kind: SnippetKind
  text: string
  original?: string
  source: SnippetSource
  tags: string[]
  createdAt: number
  updatedAt: number
}
export type ItemStatus = 'running' | 'waiting' | 'failed'

/** 侧栏统一条目：任务 / 译文 / 论文 */
export interface WorkItem {
  id: string
  type: ItemType
  title: string
  projectId: string
  pinned: boolean
  archived: boolean
  updatedAt: number
  /** 任务最后一条消息时间；论文/译文没有该字段 */
  lastMessageAt?: number
  meta?: string
  status?: ItemStatus
}

export interface GlossaryLib {
  id: string
  name: string
  category: string
  enabled: boolean
  entries: { src: string; dst: string }[]
  source: 'global' | 'project' | 'imported'
  projectId?: string
  origin?: string
  updatedAt: number
}

/** 文档级术语库开关 */
export interface GlossaryUse {
  mode: 'off' | 'all' | 'selected'
  libIds?: string[]
}

export interface TranslateDocMeta {
  id: string
  name: string
  chars: number
  segs: number
  reviewed?: number
  needsVerification?: number
  target: string
  projectId: string
  pinned: boolean
  updatedAt: number
  glossaryUse?: GlossaryUse
}

export interface TranslateDocRecord {
  id: string
  name: string
  text: string
  out: string[]
  target: string
  style: 'academic' | 'literal' | 'plain'
  glossary: { src: string; dst: string }[]
  projectId: string
  pinned: boolean
  createdAt: number
  updatedAt: number
  /** 落盘版本号，条件写用 */
  rev?: number
  glossaryUse?: GlossaryUse
  /** C-01 段对齐：由主进程从 text + out 派生 */
  segments?: TranslationSegment[]
  reviews?: TranslationReview[]
}

export interface AppInfo {
  version: string
  electron: string
  chrome: string
  node: string
  installRoot: string
  dataDir: string
  configPath: string
  packaged: boolean
}

export interface Usage {
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
  /** 一轮里最后一次模型请求的用量：上下文占用按它算，input/output 的累加只用于计费 */
  lastRequest?: { input: number; output: number; cacheRead?: number; cacheWrite?: number }
}

export interface ChatResult {
  ok: boolean
  text?: string
  error?: string
  latencyMs?: number
}

export interface SessionMeta {
  id: string
  title: string
  project: string
  projectId: string
  workspaceDir: string
  pinned: boolean
  archived: boolean
  createdAt: number
  updatedAt: number
  lastMessageAt?: number
  messageCount: number
}

/** 统一任务表里的一行 */
export interface JobInfo {
  id: string
  kind: 'chat' | 'translate' | 'paper'
  title: string
  sessionId?: string
  docId?: string
  paperId?: string
  sectionId?: string
  startedAt: number
  detail?: string
}

export type AgentEvent =
  | { type: 'ui_projection'; backend?: 'legacy' | 'pi-session-manager'; ui: unknown[]; usage?: Usage; seq: number; turnRevision: number; sessionId: string }
  | { type: 'delta'; text: string; seq?: number; sessionId?: string }
  | { type: 'tool_start'; id: string; name: string; args: unknown; sessionId?: string; sdkEntryId?: string; requestId?: string; taskRunId?: string }
  | {
      type: 'tool_end'
      id: string
      name: string
      isError: boolean
      preview?: string
      durationMs?: number
      /** 写/改/移的结构化变更 */
      change?: ChangeSet
      /** Originating committed SDK assistant entry and host request/run provenance. */
      sdkEntryId?: string
      requestId?: string
      taskRunId?: string
      sessionId?: string
    }
  | { type: 'tool_update'; id: string; name: string; preview?: string; sessionId?: string }
  | {
      type: 'done'
      usage: { input: number; output: number; cacheRead: number; cacheWrite: number }
      /** Committed SDK lifetime total; absent for legacy sessions. */
      sessionUsage?: Usage
      error?: string
      /** 本轮序号与结束原因：stop/length/abort/error */
      seq?: number
      finishReason?: 'stop' | 'length' | 'abort' | 'error'
      /** 本轮全文：渲染端据此对齐，丢过的增量能补回来 */
      text?: string
      sessionId?: string
    }
  | {
      /** 上下文压缩说明：压掉了几条、多少字（v9 §6 P0-6） */
      type: 'compact'
      before: number
      after: number
      chars: number
      lifecycle?: SessionCompaction
      sessionId?: string
    }
  | {
      /** 待办清单（6-12） */
      type: 'todo'
      items: { text: string; done: boolean }[]
      sessionId?: string
    }
  | {
      /** TaskRun 状态/步骤/事件：A-07 */
      type: 'run'
      run: TaskRun
      event?: RunEvent
      sessionId?: string
    }

export interface PaperRef {
  key: string
  type: string
  title: string
  authors: string[]
  year: string
  container: string
  volume: string
  issue: string
  pages: string
  publisher: string
  doi: string
  url: string
}

export interface PaperSection {
  id: string
  title: string
  level: number
  content: string
  status: 'todo' | 'draft' | 'done'
  sources?: PaperSource[]
  /** 取材轮产出的事实卡 */
  facts?: string[]
  /** B-01：目标区间、brief、必引、验收 */
  contract?: SectionContract
}

export interface PaperSource {
  docId?: string
  segIndex?: number
  snippetId?: string
  label?: string
}

export interface PaperCover {
  enabled: boolean
  /** 论文类型：学位论文 / 课程论文 / 开题报告 / 研究报告 */
  docType?: string
  title?: string
  subtitle?: string
  author?: string
  affiliation?: string
  /** 自由日期文本，如 2026 年 6 月 */
  date?: string
  /** 附加行，一行一个：学院、专业、学号、指导教师等 */
  extra?: string
  titleSizePt?: number
  fontFamily?: string
  metaSizePt?: number
}

export interface PaperDoc {
  id: string
  title: string
  author: string
  affiliation: string
  abstract: string
  keywords: string[]
  lang: 'zh' | 'en'
  sections: PaperSection[]
  refs: PaperRef[]
  /** 五阶段流水线位置 */
  stage?: 'draft' | 'outline' | 'write' | 'assemble' | 'polish'
  /** 断点：停止时记下写到哪一节 */
  resume?: { sectionId: string; chars: number; at: number }
  /** 模板：结构、版式与检查规则都挂在它身上 */
  templateId: string
  /** 导出时加封面；旧字段，仍兼容 */
  cover?: boolean
  /** 封面细节：学校/学位论文封面字段差异大，允许逐项填写，不在代码里写死 */
  coverInfo?: PaperCover
  /** 封面年份；留空时用导出当年的年份 */
  year?: string
  /** Word 导出时插入目录域 */
  toc?: boolean
  /** 章节自动编号，缺省为开 */
  numbering?: boolean
  /** paper=论文；proposal=开题报告 */
  kind?: 'paper' | 'proposal'
  wordBudget?: { target: number; max: number }
  style?: { fontFamily?: string; fontSizePt?: number; lineHeight?: number; marginMm?: number }
  projectId: string
  glossaryUse?: GlossaryUse
  pinned: boolean
  createdAt: number
  updatedAt: number
  /** 落盘版本号，条件写用 */
  rev?: number
}

export interface PaperMeta {
  id: string
  title: string
  lang: 'zh' | 'en'
  kind?: 'paper' | 'proposal'
  updatedAt: number
  sections: number
  refs: number
  chars: number
  projectId: string
  pinned: boolean
}

export interface BookMeta {
  id: string
  title: string
  path: string
  ext: string
  chars: number
  pages?: number
  addedAt: number
  needsOcr?: boolean
}

export interface BookHit {
  bookId: string
  title: string
  index: number
  text: string
}

export interface PaperTemplate {
  id: string
  name: string
  desc: string
  lang: 'zh' | 'en'
  builtin: boolean
  sections: { title: string; level: number }[]
  style: { fontSizePt: number; lineHeight: number; marginMm: number }
  rules: { abstractRange: [number, number]; minRefs: number; required: string[] }
  refStyle: 'gbt' | 'apa' | 'mla' | 'chicago' | 'ieee'
  createdAt: number
}

export interface SelfTestItem {
  key: 'conn' | 'json' | 'long' | 'stream'
  label: string
  ok: boolean
  ms: number
  detail: string
}

export type ExportStyle = 'gbt' | 'apa' | 'mla' | 'chicago' | 'ieee' | 'latex' | 'bib'/** 导出文件格式：Word / PDF / Markdown / LaTeX / BibTeX */
export type ExportFormat = 'docx' | 'pdf' | 'md' | 'tex' | 'bib'
/** 导出范围：全文 / 仅正文 / 仅参考文献 */
export type ExportScope = 'full' | 'body' | 'refs'

export interface CheckItem {
  level: 'error' | 'warn' | 'info'
  code: string
  message: string
  /** 落在哪：章节 id、文献 key，或 'abstract' */
  target?: string
  /** 问题所在的原文片段：界面据此在正文里定位（v11 B-05） */
  quote?: string
}

/** 没有来源的数字：待核实清单的一行（v11 B-04 / B-05） */
export interface UnsourcedNumber {
  /** 落在哪一节；摘要用 'abstract' */
  sectionId: string
  sectionTitle: string
  quote: string
  sentence: string
  /** 片段在该节正文里的起始位置 */
  index: number
}

export interface CheckResult {
  stats: { sections: number; empty: number; chars: number; citations: number; refs: number; cited: number }
  issues: CheckItem[]
  /** 逐条的「数字没有来源」；issues 里只按节汇总 */
  unsourced: UnsourcedNumber[]
}

/** 一条证据在论文页「资料」面板里的样子（v11 B-05） */
export interface PaperSourceView {
  key: string
  label: string
  /** 用来和正文数字比对的文字 */
  text: string
  /** 译文段可以跳回翻译页核对 */
  canOpen: boolean
  docId?: string
  segIndex?: number
  excerpt: string
}

export interface TrashEntry {
  id: string
  type: 'task' | 'doc' | 'paper'
  title: string
  projectId: string
  deletedAt: number
}

export interface UsageBucket {
  calls: number
  input: number
  output: number
  cost: number
}

export interface UsageSummary {
  currency: string
  today: UsageBucket
  total: UsageBucket
  byTask: Array<UsageBucket & { task: string }>
  byModel: Array<UsageBucket & { model: string }>
}

export interface BuiltinModelInfo {
  id: string
  name: string
  contextWindow: number
  maxTokens: number
  reasoning: boolean
  vision: boolean
  api: string
  input: string[]
  cost?: { input: number; output: number; cacheRead?: number; cacheWrite?: number }
  promptCache?: boolean
}

export interface BuiltinProviderInfo {
  id: string
  name: string
  apiKey: boolean
  oauth: boolean
  configured: boolean
  models: BuiltinModelInfo[]
}

export interface MediaModelInfo {
  provider: string
  id: string
  name: string
}

export interface MediaStatus {
  images: MediaModelInfo[]
  classifiers: MediaModelInfo[]
}

export interface TraceSummary {
  sessionId: string
  at: number
  spans: number
  errors: number
  tools: number
  durationMs: number
}

export interface SessionSnapshot {
  id?: string
  ui: unknown[]
  title: string
  project: string
  projectId: string
  workspaceDir: string
  model: ModelRef | null
  usage?: Usage
  draft?: { ui: unknown[]; at: number }
  resumeAvailable?: boolean
}

export interface SessionTreeNode {
  id: string
  title: string
  parentId?: string
  branchAt?: { parentMessageId?: string; userTurnIndex?: number; userCount?: number } | string | number
  active: boolean
}

export interface QueueItem {
  id: string
  kind: 'steer' | 'followUp'
  text: string
  at: number
  status: 'pending' | 'queued' | 'consumed' | 'withdrawn' | 'cancelled'
}

export interface QueueSnapshot {
  queued: number
  preview: string
  items: QueueItem[]
}

export type { McpServerStatus } from '../../pi/mcp'

import type { DocumentJobSnapshot } from '../../main/documentJobs'
export type { DocumentJobSnapshot } from '../../main/documentJobs'

export interface Api {
  appInfo: () => Promise<AppInfo>
  setTheme: (theme: 'light' | 'dark') => Promise<boolean>
  getConfig: () => Promise<AppConfig>
  saveConfig: (cfg: unknown) => Promise<AppConfig>
  testConnection: (cfg: AppConfig) => Promise<ChatResult>
  openDataDir: () => Promise<boolean>
  diagLogs: (limit?: number) => Promise<{ ok: boolean; path?: string; total?: number; text: string; fails: string[]; error?: string }>
  backupData: () => Promise<{ ok: boolean; path?: string; error?: string }>
  openBackups: () => Promise<boolean>
  openPath: (dir: string) => Promise<{ ok: boolean; error?: string }>
  setPermission: (mode: PermissionMode) => Promise<AppConfig>
  setModel: (ref: ModelRef) => Promise<AppConfig>
  setDefaultModel: (payload: { slot: 'chat' | 'translate' | 'paper' | 'vision'; ref: ModelRef }) => Promise<AppConfig>
  fetchProviderModels: (provider: Provider) => Promise<{ ok: boolean; models: ProviderModel[]; error?: string; hint?: string }>
  testProviderModel: (payload: { provider: Provider; modelId: string }) => Promise<{ ok: boolean; ms: number; message?: string; error?: string }>
  pickDir: () => Promise<string>
  pickProject: () => Promise<AppConfig | null>
  setProject: (dir: string) => Promise<AppConfig>
  attachProjectDir: () => Promise<string>
  workbenchIndex: () => Promise<{ projects: Project[]; items: WorkItem[] }>
  /** @ 引用：列工作目录第一层 */
  workspaceList: (dir?: string) => Promise<{
    dir: string
    entries: { name: string; path: string; dir: boolean }[]
    error?: string
  }>
  /** 索引变更通知（主进程写盘后主动推）：不用轮询 */
  onWorkbenchChanged: (cb: (payload: { section?: string }) => void) => () => void
  listSessions: () => Promise<SessionMeta[]>
  migratePiSession: (payload: PiSessionMigrationRequest) => Promise<PiSessionMigrationResult>
  exportPiSessionToFile: (payload: { sessionId: string }) => Promise<PiSessionMigrationResult & { cancelled?: boolean; filePath?: string }>
  sessionEntryTree: () => Promise<{ available: boolean; backend?: string; tree: SessionTreeSnapshot | null }>
  compactSession: (payload: SessionCompactionRequest) => Promise<{ ok: boolean; error?: string; compaction?: SessionCompaction; snapshot?: SessionSnapshot }>
  cancelSessionCompaction: (sessionId: string) => Promise<{ ok: boolean; error?: string }>
  navigateSessionTree: (payload: SessionTreeNavigationRequest) => Promise<{ ok: boolean; error?: string; historyCommitted?: boolean; requiresReopen?: boolean; navigation?: SessionTreeNavigationResult; snapshot?: SessionSnapshot }>
  cancelSessionTreeNavigation: (sessionId: string) => Promise<{ ok: boolean; error?: string }>
  newSession: (payload?: { projectId?: string; workspaceDir?: string }) => Promise<{ id: string; workspaceDir: string }>
  /** 从某条消息分叉出新会话（6-14） */
  forkSession: (payload: { ui: unknown[]; title?: string; projectId?: string; workspaceDir?: string; sourceSessionId?: string; userCount?: number; userTurnIndex?: number; parentMessageId?: string }) => Promise<SessionSnapshot & { id: string }>
  sessionTree: () => Promise<{ nodes: SessionTreeNode[]; activeId: string }>
  createItem: (payload: { type: 'task' | 'doc' | 'paper'; projectId?: string; title?: string; kind?: 'paper' | 'proposal' }) => Promise<{ id: string; type: string }>
  activateSession: (id: string) => Promise<SessionSnapshot | null>
  saveSession: (payload: { ui: unknown[]; title?: string }) => Promise<boolean>
  saveSessionDraft: (payload: { ui: unknown[]; title?: string }) => Promise<boolean>
  clearSessionDraft: (id?: string) => Promise<boolean>
  deleteSession: (id: string) => Promise<boolean>
  trashList: () => Promise<TrashEntry[]>
  trashRestore: (payload: { type: TrashEntry['type']; id: string }) => Promise<boolean>
  trashPurge: (payload: { type: TrashEntry['type']; id: string }) => Promise<boolean>
  trashEmpty: () => Promise<boolean>
  patchSession: (payload: {
    id: string
    title?: string
    projectId?: string
    workspaceDir?: string
    model?: ModelRef | null
    pinned?: boolean
    archived?: boolean
  }) => Promise<boolean>
  listProjects: () => Promise<Project[]>
  createProject: (payload: { name: string; workspaceDir?: string }) => Promise<Project[]>
  updateProject: (payload: {
    id: string
    name?: string
    color?: string
    icon?: string
    workspaceDir?: string
    archived?: boolean
  }) => Promise<Project[]>
  deleteProject: (id: string) => Promise<Project[]>
  listDocs: () => Promise<TranslateDocMeta[]>
  openDoc: (id: string) => Promise<TranslateDocRecord | null>
  saveDoc: (doc: Partial<TranslateDocRecord>) => Promise<TranslateDocRecord>
  deleteDoc: (id: string) => Promise<boolean>
  patchDoc: (payload: { id: string; name?: string; projectId?: string; pinned?: boolean; archived?: boolean }) => Promise<TranslateDocRecord | null>
  send: (text: string, images?: string[], request?: { text: string; images: string[]; context?: string }) => Promise<{ ok: boolean; error?: string }>
  rewindLastTurn: () => Promise<{ ok: boolean }>
  rewindToUsers: (userCount: number, ui?: unknown[], target?: { userId?: string; userTurnIndex?: number }) => Promise<{ ok: boolean; removed?: number; error?: string; snapshot?: SessionSnapshot }>
  steer: (text: string) => Promise<{ ok: boolean; error?: string }>
  followUp: (text: string) => Promise<{ ok: boolean; error?: string }>
  queueStatus: () => Promise<QueueSnapshot>
  removeQueued: (id: string) => Promise<{ ok: boolean; error?: string; snapshot?: QueueSnapshot }>
  resumeTask: (id: string) => Promise<{ ok: boolean; error?: string; sessionId?: string; snapshot?: SessionSnapshot; running?: boolean; status?: TaskRun['status']; taskRunId?: string }>
  documentJobs: (ref: { type: 'paper' | 'doc'; id: string }) => Promise<DocumentJobSnapshot[]>
  cancelDocumentJob: (jobId: string) => Promise<boolean>
  onDocumentJob: (cb: (snapshot: DocumentJobSnapshot) => void) => () => void
  inspect: () => Promise<{
    systemPrompt: string
    model: string
    tools: string[]
    allTools: { name: string; label: string; enabled: boolean }[]
    messages: number
    pendingToolCalls: number
    isStreaming: boolean
    queue: { queued: number; preview: string }
  } | null>
  /** 单条只读工具重试（6-11） */
  retryTool: (name: string, args: unknown) => Promise<{ ok: boolean; text?: string; error?: string; isError?: boolean }>
  /** 撤销一次写/改/移；hash 不匹配会拒绝，不覆盖用户后来的修改 */
  restoreChange: (change: ChangeSet) => Promise<{ ok: boolean; error?: string; restored?: string }>
  revertChangeHunks: (
    change: ChangeSet,
    indexes: number[]
  ) => Promise<{ ok: boolean; error?: string; restored?: string; remaining?: number; change?: ChangeSet; reverted?: boolean }>
  listTasks: (sessionId?: string) => Promise<TaskRun[]>
  getTask: (id: string) => Promise<TaskRun | null>
  taskEvents: (id: string, limit?: number) => Promise<RunEvent[]>
  confirmDocumentTaskSaved: (id: string) => Promise<boolean>
  cancelTask: () => Promise<boolean>
  setSection: (name: string, content: string | null) => Promise<{ ok: boolean }>
  setToolEnabled: (name: string, enabled: boolean) => Promise<{ ok: boolean }>
  notice: (text: string, level?: string) => Promise<{ ok: boolean }>
  batch: (prompts: string[], systemPrompt?: string, batchId?: string) => Promise<{ prompt: string; text: string; error?: string }[]>
  cancelBatch: (batchId: string) => Promise<boolean>
  checkSchema: (raw: string) => Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; errors: string[] }>
  metrics: () => Promise<{ turns: number; tools: number; errors: number; input: number; output: number; cost: number }>
  exportMetrics: () => Promise<{ ok: boolean; path: string }>
  queryMetrics: (query: unknown) => Promise<unknown>
  queryTraces: (query: unknown) => Promise<unknown>
  jobs: () => Promise<
    {
      id: string
      task: string
      provider: string
      model: string
      createdAt: number
      expiresAt?: number
      status: 'waiting' | 'done' | 'error' | 'cancelled'
      error?: string
      result?: string
    }[]
  >
  cancelJob: (id: string) => Promise<{ ok: boolean; error?: string }>
  resumeJob: (id: string) => Promise<{ ok: boolean; result?: string; error?: string }>
  importCliAuth: () => Promise<{ imported: number; providers: string[]; files: string[]; error?: string }>
  fauxTest: () => Promise<{ ok: boolean; text: string; tool?: string; error?: string }>
  diagnostics: () => Promise<{ at: number; kind: string; payload: unknown }[]>
  compatTest: () => Promise<{ ok: boolean; compatText: string; modelsText: string; error?: string }>
  codemodeTest: () => Promise<{ ok: boolean; text: string; error?: string }>
  clearQueues: () => Promise<{ ok: boolean }>
  setThinking: (level: string) => Promise<{ ok: boolean; level?: string; error?: string }>
  /** 界面字号整页缩放 */
  setZoom: (factor: number) => void
  continueChat: () => Promise<{ ok: boolean; error?: string }>
  usage: () => Promise<UsageSummary>
  importMcp: () => Promise<{ ok: boolean; files: string[]; servers: Record<string, McpServerEntry>; error?: string }>
  mcpPresets: () => Promise<Record<string, McpServerEntry>>
  taskResources: TaskResourcesApi
  mcpStatus: () => Promise<McpServerStatus[]>
  mcpReconnect: (name: string) => Promise<McpServerStatus[]>
  mcpResources: (request: { server: string; kind: 'resources' | 'templates'; cursor?: string; requestId: string }) => Promise<{ items: Record<string, string>[]; nextCursor?: string; truncated: boolean; untrusted: true }>
  mcpReadResource: (request: { server: string; uri: string; requestId: string }) => Promise<{ contents: Record<string, string>[]; truncated: boolean; untrusted: true }>
  mcpCancelResource: (id: string) => Promise<boolean>
  listBuiltin: () => Promise<BuiltinProviderInfo[]>
  refreshBuiltin: () => Promise<{ ok: boolean; providers: number; models: number; error?: string }>
  importEnvKeys: () => Promise<{ imported: number; providers: string[] }>
  checkBuiltin: (providerId: string) => Promise<{ ok: boolean; source?: string; type?: string; error?: string }>
  mediaStatus: () => Promise<MediaStatus>
  /** 在系统文件管理器里定位一个文件（限数据目录与工作区） */
  revealPath: (file: string) => Promise<{ ok: boolean; error?: string }>
  generateImageMedia: (payload: {
    prompt: string
    size?: string
    aspectRatio?: string
    providerId?: string
    modelId?: string
  }) => Promise<{
    ok: boolean
    data?: string
    path?: string
    mimeType?: string
    provider?: string
    model?: string
    ms: number
    error?: string
  }>
  saveBuiltinKey: (providerId: string, key: string) => Promise<{ ok: boolean }>
  /** 视频生成：异步任务 */
  generateVideo: (payload: {
    prompt: string
    providerId?: string
    modelId?: string
    mode?: 'text' | 'keyframe' | 'reference'
    seconds?: number
    size?: string
    aspectRatio?: string
    firstFrame?: string
    lastFrame?: string
    images?: string[]
    audios?: string[]
  }) => Promise<VideoJob>
  listVideos: (limit?: number) => Promise<VideoJob[]>
  getVideo: (id: string) => Promise<VideoJob | null>
  cancelVideo: (id: string) => Promise<boolean>
  retryVideo: (id: string) => Promise<VideoJob>
  videoCaps: (modelId: string) => Promise<{ sizes: string[]; seconds: [number, number]; modes: string[] }>
  onVideoUpdate: (cb: (job: VideoJob) => void) => () => void
  pathsAudit: () => Promise<{
    installRoot: string
    dataRoot: string
    cacheRoot: string
    workspaceRoot: string
    pointer: string
    violations: string[]
    legacy: { path: string; exists: boolean; hint: string }[]
  }>
  migratePaths: (target?: string) => Promise<{ ok: boolean; from: string; to: string; files: number; bytes: number; error?: string }>
  loginBuiltin: (providerId: string) => Promise<{ ok: boolean; error?: string }>
  logoutBuiltin: (providerId: string) => Promise<{ ok: boolean }>
  traces: () => Promise<TraceSummary[]>
  runtimeInfo: () => Promise<{ piVersion: string; telemetrySchema?: number; overflowPatterns: string[] }>
  abort: () => Promise<boolean>
  reset: () => Promise<boolean>
  pickFiles: () => Promise<string[] | null>
  getGlossary: () => Promise<{ src: string; dst: string }[]>
  saveGlossary: (items: { src: string; dst: string }[]) => Promise<{ src: string; dst: string }[]>
  glossaryLibs: (projectId?: string) => Promise<GlossaryLib[]>
  saveGlossaryLib: (lib: GlossaryLib) => Promise<GlossaryLib[]>
  deleteGlossaryLib: (payload: { id: string; projectId?: string }) => Promise<GlossaryLib[]>
  importGlossaryLib: (
    projectId?: string
  ) => Promise<{ ok: boolean; canceled?: boolean; error?: string; libs?: GlossaryLib[]; lib?: GlossaryLib }>
  importGlossaryLibPath: (payload: { file: string }) => Promise<{
    ok: boolean
    error?: string
    libs?: GlossaryLib[]
    lib?: GlossaryLib
  }>
  getProjectGlossary: (projectId: string) => Promise<{ src: string; dst: string }[]>
  saveProjectGlossary: (payload: {
    projectId: string
    items: { src: string; dst: string }[]
  }) => Promise<{ src: string; dst: string }[]>
  translateSubset: (req: {
    texts: string[]
    target: string
    style: string
    glossary: { src: string; dst: string }[]
    refs?: string[]
    bypassCache?: boolean
    jobId?: string
    docId?: string
    sourceText?: string
    outputIndexes?: number[]
    model?: ModelRef | null
  }) => Promise<{ ok: boolean; error?: string; segments: string[]; jobId?: string; taskRunId?: string }>
  listSnippets: (projectId?: string) => Promise<Snippet[]>
  saveSnippet: (input: Partial<Snippet>) => Promise<{ ok: boolean; item?: Snippet; error?: string }>
  removeSnippet: (id: string) => Promise<boolean>
  suggestGlossary: (req: { text: string; target: string }) => Promise<{
    ok: boolean
    items: { src: string; dst: string; count: number }[]
    ms?: number
    error?: string
  }>
  onGlossaryProgress: (cb: (payload: { done: number; total: number }) => void) => () => void
  importText: () => Promise<{
    name: string
    text: string
    pages?: number
    warn?: string
    needsOcr?: boolean
    path?: string
    error?: string
  } | null>
  translateRun: (req: {
    text: string
    target: string
    style: string
    glossary: { src: string; dst: string }[]
    refs?: string[]
    bypassCache?: boolean
    jobId?: string
    docId?: string
    sourceText?: string
    model?: ModelRef | null
  }) => Promise<{ ok: boolean; error?: string; segments: string[]; jobId?: string; taskRunId?: string }>
  importTextPath: (file: string) => Promise<{
    name: string
    text: string
    pages?: number
    warn?: string
    needsOcr?: boolean
    path?: string
    error?: string
  }>
  readBinary: (file: string) => Promise<{ ok: boolean; base64?: string; size?: number; error?: string }>
  pathForFile: (file: File) => string
  ocrFile: (file: string) => Promise<{ ok: boolean; text: string; error?: string }>
  ocrImage: (base64: string) => Promise<{ ok: boolean; text: string; error?: string }>
  getTranslateConcurrency: () => Promise<number>
  setTranslateConcurrency: (n: number) => Promise<number>
  translateAbort: (jobId?: string) => Promise<boolean>
  translateOne: (payload: { text: string; target: string; model?: ModelRef | null }) => Promise<{ ok: boolean; error?: string; text: string }>
  polishText: (payload: {
    text: string
    target?: string
    style?: string
    glossary?: { src: string; dst: string }[]
  }) => Promise<{ ok: boolean; error?: string; text: string }>
  translateExport: (payload: TranslationExportPayload) => Promise<{ ok: boolean; path?: string; error?: string }>
  onTranslateDelta: (cb: (payload: { index: number; text: string; seq?: number; jobId?: string }) => void) => () => void
  onTranslateSegment: (cb: (payload: { index: number; text: string; seq?: number; jobId?: string }) => void) => () => void
  onTranslateProgress: (cb: (payload: { done: number; total: number; jobId?: string }) => void) => () => void
  onTranslateFail: (cb: (payload: { index: number; jobId?: string }) => void) => () => void
  listPapers: () => Promise<PaperMeta[]>
  libraryList: () => Promise<BookMeta[]>
  libraryImport: () => Promise<{ ok: boolean; added: BookMeta[]; errors: string[]; canceled?: boolean }>
  libraryImportPaths: (files: string[]) => Promise<{ ok: boolean; added: BookMeta[]; errors: string[] }>
  librarySearch: (payload: { query: string; bookId?: string; limit?: number }) => Promise<BookHit[]>
  libraryRead: (payload: { id: string; index?: number; count?: number }) => Promise<{ ok: boolean; title: string; text: string; error?: string }>
  libraryRemove: (id: string) => Promise<boolean>
  libraryRef: (id: string) => Promise<{ key: string; title: string; type: string; year: string; publisher: string } | null>
  openPaper: (id?: string) => Promise<PaperDoc>
  newPaper: (payload?: string | { title?: string; kind?: 'paper' | 'proposal' }) => Promise<PaperDoc>
  savePaper: (doc: PaperDoc) => Promise<PaperDoc>
  savePaperDraft: (doc: PaperDoc) => Promise<boolean>
  paperDraft: (id: string) => Promise<PaperDoc | null>
  clearPaperDraft: (id: string) => Promise<boolean>
  numbersToTitles: (id: string) => Promise<{ ok: boolean; doc?: PaperDoc; changed?: number; error?: string }>
  deletePaper: (id: string) => Promise<boolean>
  patchPaper: (payload: { id: string; title?: string; projectId?: string; pinned?: boolean; archived?: boolean }) => Promise<PaperDoc | null>
  checkPaper: (doc: PaperDoc) => Promise<CheckResult>
  /** 这一节挂的证据逐条取出（v11 B-05）：资料面板、数字溯源用 */
  paperSources: (payload: { projectId?: string; sources?: PaperSource[] }) => Promise<PaperSourceView[]>
  importBib: (file?: string) => Promise<{ ok: boolean; refs: PaperRef[]; name?: string; error?: string; canceled?: boolean }>
  writeSection: (req: {
    doc: PaperDoc
    sectionId: string
    instruction?: string
    words?: number
    mode?: 'resume'
    workflow?: 'fixed' | 'autonomous'
    model?: ModelRef | null
  }) => Promise<{
    ok: boolean
    /** 失败时（包括中途停止）没有正文 */
    text?: string
    error?: string
    /** 单节验收：issues 里如实写着字数偏离、到顶收尾等原因（v11 B-01） */
    accept?: { target: number; actual: number; ok: boolean; ratio: number; issues?: string[] }
    taskRunId?: string
  }>
  /** 局部润色：只返回一处「原文 → 替换」，由渲染端定位替换；不再整节重写 */
  polishPaper: (req: { text: string; lang?: 'zh' | 'en'; op?: 'dedupe' | 'stitch' }) => Promise<{
    ok: boolean
    from: string
    to: string
    note?: string
    error?: string
  }>
  /** 纯拼接：不调模型 */
  assemblePaper: (doc: PaperDoc) => Promise<{ ok: boolean; markdown: string; error?: string }>
  /** 取材轮：不流式、不出正文，只产事实卡 */
  gatherFacts: (req: { doc: PaperDoc; sectionId: string; model?: ModelRef | null }) => Promise<{
    ok: boolean
    cards: string[]
    error?: string
  }>
  translatePaper: (req: {
    doc: PaperDoc
    text: string
    target?: string
    model?: ModelRef | null
  }) => Promise<{ ok: boolean; text: string; error?: string }>
  paperAsk: (req: {
    doc: PaperDoc
    question: string
    sectionId?: string
    history?: { role: 'user' | 'assistant'; content: string }[]
    model?: ModelRef | null
    askId?: string
  }) => Promise<{ ok: boolean; text?: string; error?: string }>
  pickPaperImage: () => Promise<{ ok: boolean; path?: string; error?: string; canceled?: boolean }>
  abortPaper: (key?: string) => Promise<boolean>
  suggestOutline: (payload: {
    doc: PaperDoc
    model?: ModelRef | null
  }) => Promise<{ ok: boolean; items?: { title: string; level: number }[]; error?: string }>
  exportPaper: (payload: {
    doc: PaperDoc
    style: ExportStyle
    format?: ExportFormat
    scope?: ExportScope
  }) => Promise<{ ok: boolean; path?: string; extra?: string; error?: string; canceled?: boolean }>
  exportPaperTo: (payload: {
    doc: PaperDoc
    style: ExportStyle
    path: string
    format?: ExportFormat
    scope?: ExportScope
  }) => Promise<{ ok: boolean; path?: string; extra?: string; error?: string }>
  onPaperDelta: (cb: (payload: { sectionId: string; text: string; seq?: number }) => void) => () => void
  onPaperAskDelta: (cb: (payload: { askId: string; text: string }) => void) => () => void
  onPaperStatus: (cb: (payload: { sectionId: string; status: string; jobId?: string }) => void) => () => void
  previewPaper: (payload: { doc: PaperDoc; style?: 'gbt' | 'apa' | 'mla' | 'chicago' | 'ieee'; scope?: ExportScope }) => Promise<string>
  suggestAbstract: (doc: PaperDoc) => Promise<{
    ok: boolean
    error?: string
    elements?: { question: string; method: string; result: string; contribution: string }
    versions?: { abstract: string; keywords: string[] }[]
  }>
  importOutline: () => Promise<{
    ok: boolean
    canceled?: boolean
    name?: string
    items: { title: string; level: number }[]
    error?: string
  }>
  listTemplates: () => Promise<PaperTemplate[]>
  saveTemplate: (tpl: Partial<PaperTemplate>) => Promise<PaperTemplate | null>
  removeTemplate: (id: string) => Promise<boolean>
  runSelfTest: (slot?: 'chat' | 'translate' | 'paper') => Promise<SelfTestItem[]>
  replyConfirm: (id: string, allow: boolean) => Promise<boolean>
  onConfirmRequest: (cb: (req: { id: string; name: string; args: Record<string, unknown>; sessionId?: string; taskRunId?: string; runId?: string }) => void) => () => void
  onConfirmClose: (cb: (payload: { id?: string; sessionId?: string; taskRunId?: string; runId?: string } | string) => void) => () => void
  onAgentEvent: (cb: (event: AgentEvent) => void) => () => void
  onRecovered: (cb: (payload: { file: string; kind: string }) => void) => () => void
  /** 数据文件两份都坏、列表沿用上次内容时上报一次 */
  onDataDamaged: (cb: (payload: { files: string[] }) => void) => () => void
  /** 统一任务表：对话 / 翻译 / 论文写作共用一个「正在跑」列表 */
  jobsList: () => Promise<JobInfo[]>
  jobsAbort: (id: string) => Promise<boolean>
  onJobsChanged: (cb: (list: JobInfo[]) => void) => () => void
}

declare global {
  interface Window {
    api: Api
  }
}



