import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, shell } from 'electron'
import { promises as fs } from 'fs'
import path from 'path'
import { createHash } from 'crypto'
import { createTaskResources, type TaskResources } from './taskResources'
import { createPiTaskResourceLoader } from './piTaskResources'
import { createPiSessionStore, type PiSessionHandle } from './piSessionStore'
import { migratePiSession, type PiSessionMigrationRequest, type PiSessionMigrationResult } from './piSessionMigration'
import type { SessionTreeNavigationRequest } from '../shared/sessionTree'
import { registerTaskResourceIpc } from './taskResourceIpc'
import { registerMcpIpc } from './mcpIpc'
import { createAcademicTaskTools } from './academicTaskTools'
import { createAcademicStateStore } from './academicWorkflow'
import {
  AppConfig,
  ModelRef,
  PermissionMode,
  configPath,
  dataDir,
  ensureDataDir,
  chatRef,
  installRoot,
  keyErrors,
  llmFor,
  loadConfig,
  resolveRef,
  saveConfig
} from './config'
import { attachVideoWindow, resumeVideoJobs } from './video'
import { adoptLegacyCryptoState, assertManagedWritable, auditPaths, cacheRoot } from './paths'
import { installWriteGuard } from './writeGuard'
import { configurePricing } from '../pi/ledger'
import { restoreChange, revertChangeHunks } from './checkpoints'
import { getTask, listTaskEvents, listTasks, recoverInterruptedRuns } from './taskRuns'
import { registerDocumentIpc, createDocumentItem } from './documentIpc'
import type { ChangeSet } from '../shared/changeSet'
import { mcpManager } from '../pi/mcp'
import { createMcpResourceTools } from '../pi/mcpResourceTools'
import { withPresetMcpServers } from '../pi/mcpPresets'
import { applyProxy } from '../pi/network'
import { modelForLlm, runtimeFor } from '../pi/runtime'
import { runFauxSelfTest } from '../pi/faux'
import { runCompatRegression } from '../pi/compat'
import { runCodemodeSelfTest } from '../pi/codemode'
import { runHighLevelSelfTest } from '../pi/highLevelSelfTest'
import { deleteSession, listSessions, newSessionId, patchSession, readSession, writeSession, rollbackPiSessionRecord, clearSessionDraft, readSessionDraft, writeSessionDraft, type SessionRecord } from './store'
import { onIndexInvalidated } from './indexCache'
import { setRecoverReporter, asUserFileOperation, writeTextAtomic } from './atomic'
import { getProject } from './projects'
import { testConnection } from '../engine/connectivity'
import { ChatSession } from '../engine/session'
import { SessionLifecycle } from './sessionLifecycle'
import { loadCache } from '../engine/translate'
import {
  abortJob as abortActiveJob,
  jobEnd,
  jobStart,
  listJobs as listActiveJobs,
  onJobsChange
} from './jobs'
import { uiConsistentWith, uiFromTranscript } from '../shared/transcriptUi'
import { registerKnowledgeIpc } from './knowledgeIpc'
import { registerWorkbenchIpc, migrateWorkbenchData } from './workbenchIpc'
import { registerRuntimeIpc } from './runtimeIpc'
import { registerMediaIpc } from './mediaIpc'
import { registerMaintenanceIpc } from './maintenanceIpc'
import { drainBeforeQuit, ShutdownTimeoutError } from './shutdown'

// 所有落盘走同一边界（见 writeGuard）：应用内部存储只许写数据/缓存目录；
// 助手替用户改文件走用户文件边界——用户目录放行，数据目录反而禁入
installWriteGuard()

// 运行时/缓存全部放到数据根下的 .cache，安装目录保持只读
bootstrapPaths()

function bootstrapPaths(): void {
  try {
    const fsSync = require('fs') as typeof import('fs')
    const base = cacheRoot()
    for (const sub of ['runtime', 'session', 'logs', 'crash', 'temp']) {
      fsSync.mkdirSync(path.join(base, sub), { recursive: true })
    }
    // 先把旧 safeStorage 主钥带过来，再让 Chromium 接管 userData；
    // 否则旧配置里的 enc: Key 会因为主钥重建而全部解不开。
    const adopted = adoptLegacyCryptoState(base)
    if (adopted) console.log(`[paths] 已沿用旧版加密主钥：${adopted}`)
    app.setPath('userData', path.join(base, 'runtime'))
    app.setPath('sessionData', path.join(base, 'session'))
    app.setPath('logs', path.join(base, 'logs'))
    app.setPath('crashDumps', path.join(base, 'crash'))
    app.setPath('temp', path.join(base, 'temp'))
    // Chromium 的 crashpad 会在「当前工作目录」落 debug.log；把 cwd 挪到缓存区，
    // 并关掉它自己的文件日志，安装目录才能真正零写入。
    process.chdir(base)
    app.commandLine.appendSwitch('disable-logging')
  } catch (err) {
    console.error('[paths] 重定向运行时目录失败', err)
  }
}

let mainWindow: BrowserWindow | null = null
let session: ChatSession | null = null
let activeId: string | null = null
let activeCreatedAt = 0
let activeTitle = '新任务'
/** 任务列表排序看最后一条消息时间，而不是任意元信息变更时间 */
let activeLastMessageAt = 0
let activeMessageCount = 0
/** 当前会话落盘的版本号：写之前带上它，盘上更新就放弃这次覆盖 */
let activeRev = 0
/** 当前任务归属的项目实体与置顶状态，persistActive 时一起写入 */
let activeProjectId = ''
let activePinned = false
/** 当前任务的工作目录：挂在项目下时只放行这个目录 */
let activeWorkspaceDir = ''
/** 当前任务临时指定的模型；null 表示跟随默认对话模型 */
let activeModelRef: ModelRef | null = null
/** 当前任务是否在跑，侧栏用它显示运行中的点 */
let activeBusy = false
/** 一轮开始就递增，防止异步重建采用上一轮的历史快照。 */
let activeTurnRevision = 0
let quitApproved = false
let shutdownAttempt: Promise<unknown> | null = null
let ipcShutdown: ReturnType<typeof registerIpc> | undefined

/**
 * 配置变更后让当前会话跟上（v11 A-01）。以前保存设置直接把会话置空，下一次提问就另起一个
 * 新会话，模型历史随之丢失。现在：外观类设置不动会话；必须重建时保留会话 id、历史与运行状态；
 * 正在跑一轮就等它跑完再换。判定规则与测试见 sessionLifecycle.ts。
 */
const lifecycle = new SessionLifecycle<ChatSession>((cfg, history, sessionId, carry, restoreSettings) =>
  rebuildSession(cfg, history, sessionId, carry, restoreSettings)
)

/** 重建只换「外壳」：会话 id 与历史来自原会话，停用过的工具一并带过去 */
async function rebuildSession(
  cfg: AppConfig,
  history: unknown[],
  sessionId: string,
  carry?: unknown,
  restoreSettings = true
): Promise<ChatSession> {
  const built = await buildSession(cfg, history, sessionId, restoreSettings)
  built.adoptRuntimeState(carry)
  return built
}

/** 按当前任务的选择比较有效模型；解析结果不能写回选择，否则「跟随默认」会被固化。 */
function sessionConfig(cfg: AppConfig): AppConfig {
  const model = chatRef(cfg, activeModelRef ?? cfg.defaults.chat)
  return {
    ...cfg,
    activeModel: { providerId: model.providerId, modelId: model.modelId },
    defaults: {
      ...cfg.defaults,
      chat: { ...model, thinking: model.thinking ?? cfg.runtime.thinkingLevel }
    }
  }
}

/** 各处保存配置后的统一收尾：把新配置应用到当前会话，不丢会话 */
async function applyConfigChange(prev: AppConfig, next: AppConfig): Promise<void> {
  const id = activeId
  if (prev.permission !== next.permission) session?.setPermission(next.permission)
  await lifecycle.handoff(id, async () => {
    if (activeId !== id) return
    const before = session
    const res = await lifecycle.applyConfig({
      prev: sessionConfig(prev), next: sessionConfig(next), session, activeId: id,
      busy: () => activeBusy || lifecycle.isAdmitted(id), turnRevision: () => activeTurnRevision
    })
    // 等待重建期间作者可能切到了别的任务：那就别拿旧任务的会话盖掉新的
    if (session === before && activeId === id) {
      session = res.session
      if (session !== before) await before?.dispose()
    } else if (res.session && res.session !== before) await res.session.dispose()
    if (res.action !== 'none' && res.action !== 'keep') log(`配置变更已应用到当前任务（${res.action}）`)
  })
}

/** 一轮跑完后应用排队中的配置变更：保存设置时正在生成，就等这时候换 */
async function flushPendingConfig(): Promise<void> {
  if (!lifecycle.pendingConfig || activeBusy || lifecycle.isAdmitted(activeId)) return
  const id = activeId
  await lifecycle.handoff(id, async () => {
    if (activeId !== id) return
    const before = session
    const res = await lifecycle.applyPending({
      session, activeId: id, busy: () => activeBusy || lifecycle.isAdmitted(id), turnRevision: () => activeTurnRevision
    })
    if (session === before && activeId === id) {
      session = res.session
      if (session !== before) await before?.dispose()
    } else if (res.session && res.session !== before) await res.session.dispose()
  })
}

function log(line: string): void {
  const stamp = new Date().toISOString()
  fs.appendFile(path.join(dataDir(), 'logs', 'main.log'), `[${stamp}] ${line}\n`).catch(() => undefined)
}

function send(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload)
}

/** 目录不再做访问范围限制；保留函数用于项目/打开入口的空值校验 */
function insideRoot(dir: string, _roots: string[]): boolean {
  return Boolean(String(dir ?? '').trim())
}

/** 只有用户亲自选过的文件才允许渲染进程再读一次（PDF 栅格化 / 重新 OCR） */
const allowedReads = new Set<string>()

function allowRead(file: string): string {
  const abs = path.resolve(file)
  allowedReads.add(abs)
  return abs
}

process.env.XUESHU_DATA_DIR = dataDir()


interface PendingConfirm {
  sessionId: string
  runId?: string
  resolve: (allow: boolean) => void
}

const pendingConfirms = new Map<string, PendingConfirm>()

/** 会话被中止/切走/关窗时，把所有等待中的确认按「拒绝」结算，别让工具链挂满 120 秒 */
function cancelConfirms(sessionId?: string, why = 'cancelled'): void {
  for (const [id, item] of pendingConfirms) {
    if (sessionId && item.sessionId && item.sessionId !== sessionId) continue
    pendingConfirms.delete(id)
    send('agent:confirm-close', { id, sessionId: item.sessionId, ...(item.runId ? { runId: item.runId } : {}) })
    log(`确认已取消（${why}）${item.sessionId || '-'}`)
    item.resolve(false)
  }
}

function confirmTool(info: { name: string; args: unknown; runId?: string }, sessionId = ''): Promise<boolean> {
  if (!mainWindow || mainWindow.isDestroyed()) return Promise.resolve(false)
  const id = `c-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  const detail = (() => {
    try {
      // Approval shows the exact immutable argument snapshot that the policy hook will execute.
      return structuredClone(info.args ?? {})
    } catch {
      return { raw: String(info.args) }
    }
  })()
  const identity = { sessionId, ...(info.runId ? { runId: info.runId } : {}) }
  send('agent:confirm', { id, name: info.name, args: detail, ...identity })
  log(`等待确认 ${info.name} session=${sessionId || '-'}`)
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      pendingConfirms.delete(id)
      send('agent:confirm-close', { id, ...identity })
      log(`确认超时，自动拒绝 ${info.name}`)
      resolve(false)
    }, 120000)
    pendingConfirms.set(id, {
      ...identity,
      resolve: (allow) => {
        clearTimeout(timer)
        pendingConfirms.delete(id)
        log(`${allow ? '允许' : '拒绝'} ${info.name}`)
        resolve(allow)
      }
    })
  })
}

function permissionLabel(mode: PermissionMode): string {
  return { plan: '计划模式', confirm: '变更前确认', auto: '自主模式', full: '完全访问' }[mode] ?? mode
}

/** 工作目录里的项目规则文件（6-16）：只认这几个约定名，读不到就跳过 */
const RULE_FILES = ['AGENTS.md', 'CLAUDE.md', 'DOUBAO.md', '.doubao/rules.md', '.cursor/rules.md', '.rules.md']
async function readProjectRules(roots: string[]): Promise<string> {
  const blocks: string[] = []
  for (const root of roots.filter(Boolean)) {
    for (const rel of RULE_FILES) {
      try {
        const full = path.join(root, rel)
        const st = await fs.stat(full)
        if (!st.isFile() || st.size > 200_000) continue
        const text = (await fs.readFile(full, 'utf8')).trim()
        if (text) blocks.push(`【${rel} @ ${root}】\n${text.slice(0, 3000)}`)
      } catch {
        // 文件不存在/没权限都按“没有规则”处理
      }
    }
  }
  return blocks.join('\n\n')
}

const taskResourceServices = new Map<string, Promise<TaskResources>>()
let taskToolsDirty = false

async function taskResourcesFor(cfg?: AppConfig, roots?: string[]): Promise<TaskResources> {
  const config = cfg ?? await loadConfig()
  const workspaceRoots = roots ?? (activeWorkspaceDir ? [activeWorkspaceDir] : config.workspace.roots)
  const key = JSON.stringify(workspaceRoots.map((root) => path.resolve(root)))
  let pending = taskResourceServices.get(key)
  if (!pending) {
    pending = createTaskResources({
      workspaceRoots,
      userRoot: path.join(app.getPath('appData'), '黑猫', 'task-resources'),
      internalRoot: path.join(dataDir(), 'task-resources', createHash('sha256').update(key).digest('hex')),
      assertInternalWritable: assertManagedWritable,
      confirmTrust: async (request) => {
        if (!mainWindow || mainWindow.isDestroyed()) return false
        const answer = await dialog.showMessageBox(mainWindow, {
          type: 'warning', title: '信任本地扩展',
          message: '此扩展将在宿主进程权限下执行。是否信任这一固定版本？',
          detail: `${request.entry}\n版本：${request.version}\nSHA-256：${request.sha256}\n仅信任你已审阅的本地代码；技能正文不能授予此权限。`,
          buttons: ['取消', '信任此版本'], defaultId: 0, cancelId: 0, noLink: true
        })
        return answer.response === 1
      }
    })
    taskResourceServices.set(key, pending)
    void pending.catch(() => { if (taskResourceServices.get(key) === pending) taskResourceServices.delete(key) })
  }
  return pending
}

function trustedTaskSender(event: Electron.IpcMainInvokeEvent): boolean {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents &&
    event.senderFrame === mainWindow.webContents.mainFrame)
}

async function refreshTaskTools(): Promise<void> {
  if (!taskToolsDirty || !session || !activeId || activeBusy || lifecycle.isAdmitted(activeId)) return
  const id = activeId
  const pending = lifecycle.waitForHandoff(id)
  if (pending) await pending
  await lifecycle.handoff(id, async () => {
    if (activeId !== id || !taskToolsDirty || !session || activeBusy || lifecycle.isAdmitted(id)) return
    const before = session, revision = activeTurnRevision
    const cfg = await loadConfig()
    const built = await rebuildSession(cfg, before.messages, id, before.captureRuntimeState())
    if (session === before && activeId === id && !activeBusy && activeTurnRevision === revision) {
      session = built
      taskToolsDirty = false
      await before.dispose()
    } else await built.dispose()
  })
}

async function taskToolsChanged(): Promise<void> {
  taskToolsDirty = true
  await refreshTaskTools()
}

async function expandTaskInput(text: string): Promise<string> {
  if (!/^\/prompt:/.test(text.trim())) return text
  // Named legacy template arguments remain compatible; native skills/templates are expanded only by the SDK.
  const expanded = await (await taskResourcesFor()).expandCommand(text)
  return expanded?.text ?? text
}

async function buildSession(cfg: AppConfig, history?: unknown[], sessionId = activeId ?? undefined, restoreSettings = true): Promise<ChatSession> {
  if (!sessionId) throw new Error('创建会话缺少稳定任务 ID')
  // Resolve the persisted backend before constructing any runtime. A Pi record must never fall back to an in-memory transcript.
  const record = await readSession(sessionId)
  const backend = record ? record.backend ?? 'legacy' : 'pi-session-manager'
  const workspaceDir = activeWorkspaceDir
  const modelRef = activeModelRef
  let handle: PiSessionHandle | null = null
  if (backend === 'pi-session-manager') {
    const pi = createPiSessionStore({ dataDir: dataDir() })
    handle = await pi.open(sessionId)
    if (!handle && record) throw new Error(`Pi 会话 ${sessionId} 的权威历史不存在，未回落旧引擎`)
    if (!handle) handle = await pi.create(sessionId, workspaceDir || cfg.workspace.roots[0] || cfg.workspace.defaultRoot)
  }
  let writerChain: Promise<unknown> = Promise.resolve()
  const withWriter = <T>(operation: () => Promise<T>): Promise<T> => {
    const job = writerChain.then(() => handle!.withWriter(() => operation()))
    writerChain = job.catch(() => undefined)
    return job
  }
  try {
  // 生图/视频模型不能拿来对话：指到这类模型时收敛回默认对话模型
  const chatModel = chatRef(cfg, modelRef ?? cfg.defaults.chat)
  const effective: AppConfig = { ...cfg, llm: llmFor(cfg, chatModel) }
  // 没选模型时这里是「自动」选出来的那一个：日志里写清楚，方便核对到底用了谁
  log(`会话模型 ${effective.llm.model || '(未配置)'}${chatModel.providerId ? '' : '（自动）'}`)
  const mcpServerTools = await mcpManager.ensure(withPresetMcpServers(cfg.mcpServers, cfg.workspace.roots), log)
  const mcpTools = [...mcpServerTools, ...createMcpResourceTools(mcpManager, mcpServerTools.map((tool) => tool.name))]
  const projectRules = await readProjectRules(
    workspaceDir ? [workspaceDir, ...effective.workspace.roots] : effective.workspace.roots
  )
  if (projectRules) log(`项目规则已注入：${projectRules.length} 字`)
  // 每条事件都带会话 id：切任务后旧会话的字不会灌进新任务
  const sid = sessionId ?? ''
  const workingRoots = workspaceDir ? [workspaceDir] : effective.workspace.roots
  const resources = await taskResourcesFor(effective, workingRoots)
  const academicTools = createAcademicTaskTools({
    cfg: (task) => llmFor(effective, effective.defaults[task]),
    workingDirectory: workingRoots[0] || effective.workspace.defaultRoot,
    store: createAcademicStateStore(path.join(dataDir(), 'academic', sid || 'unassigned')),
    chooseExport: async (request, signal) => {
      signal?.throwIfAborted()
      if (!mainWindow || mainWindow.isDestroyed()) return null
      const selected = await dialog.showSaveDialog(mainWindow, {
        title: '保存任务交付物', defaultPath: request.defaultPath,
        filters: [{ name: request.format === 'docx' ? 'Word 文档' : 'Markdown 文档', extensions: [request.format] }]
      })
      signal?.throwIfAborted()
      return selected.canceled ? null : selected.filePath ?? null
    },
    getExecutionContext: (toolCallId) => built.getExecutionContext(toolCallId),
    executeApproved: async (name, args, signal, context) => {
      const result = await built.executeApprovedTool(name, args, signal, context)
      const structured = result.structuredContent
      return { ...result, structuredContent: structured && typeof structured === 'object' && !Array.isArray(structured)
        ? structured as Record<string, unknown> : undefined }
    }
  })
  const resourceTools = await resources.createAgentTools([...mcpTools, ...academicTools].map((tool) => tool.name))
  const resourceLoader = await createPiTaskResourceLoader(resources, {
    reservedToolNames: [...mcpTools, ...academicTools].map((tool) => tool.name)
  })
  const owner = sessionOwner(sessionId)
  owner.backend = backend
  let settledTurnRevision = -1
  let settledSeq = 0
  const built: ChatSession = new ChatSession(
    effective,
    {
      onDelta: (text, meta) => send('agent:event', { type: 'delta', text, seq: meta.seq, sessionId: sid }),
      onToolStart: (info) => send('agent:event', { type: 'tool_start', ...info, sessionId: sid }),
      onToolEnd: (info) => send('agent:event', { type: 'tool_end', ...info, sessionId: sid }),
      onToolUpdate: (info) => send('agent:event', { type: 'tool_update', ...info, sessionId: sid }),
      onDone: (info) => {
        settledTurnRevision = session === built && activeId === sid ? activeTurnRevision : -1
        settledSeq = Number(info.seq ?? 0)
        // 旧会话结束时不要动新会话的忙碌状态
        if (!sid || sid === activeId) {
          activeBusy = false
          const finalizer = built.waitForIdle().then(() => {
            if (built.isDisposing || session !== built || activeId !== sid) return
            return flushPendingConfig().then(() => refreshTaskTools())
          })
          built.trackShutdownFinalizer?.(finalizer)
          void finalizer.catch((err) => log(`刷新任务能力失败：${String(err?.message ?? err)}`))
        }
        log(`本轮结束 in=${info.usage.input} out=${info.usage.output} err=${info.error ?? '-'} session=${sid || '-'}`)
        send('agent:event', { type: 'done', ...info, sessionUsage: built.sessionUsage, sessionId: sid })
      },
      onConfirm: (info) => confirmTool(info, sid),
      onCompact: (info) => send('agent:event', { type: 'compact', ...info, sessionId: sid }),
      onTodo: (items) => send('agent:event', { type: 'todo', items, sessionId: sid }),
      onRun: (info) => send('agent:event', { type: 'run', ...info, sessionId: sid }),
      // 运行期间同步落盘模型历史（v11 A-06）：被强杀后重启，本轮的请求与工具结果还在
      onTranscript: (messages) => persistTranscript(messages, sid, undefined, undefined, built.captureRuntimeState(), built.uiMessages),
      onUiMessages: (messages) => {
        if (session !== built || activeId !== sid || built.isDisposing || sessionOwners.get(sid) !== owner ||
            settledTurnRevision !== activeTurnRevision || activeBusy) return
        activeUi = uiConsistentWith(activeUi, messages, { authoritative: built.backend === 'pi-session-manager' })
        send('agent:event', { type: 'ui_projection', backend: built.backend, sessionId: sid, seq: settledSeq,
          turnRevision: settledTurnRevision, ui: structuredClone(activeUi), usage: built.sessionUsage })
      }
    },
    log,
    backend === 'legacy' ? history ?? record?.messages : undefined,
    workspaceDir ? [workspaceDir] : undefined,
    sessionId,
    [...mcpTools, ...academicTools, ...resourceTools],
    projectRules,
    // Host tool names do not activate the SDK built-in read/bash advertisement. Use its official formatter once.
    resourceLoader.getSkillAdvertisement(),
    {
      resourceLoader, restoreSettings,
      ...(handle ? { sessionManager: handle.manager,
        inheritedUsageThrough: handle.manifest.forkedFrom ? handle.manifest.forkedFrom.entryId : handle.manifest.import?.inheritedUsage?.throughEntryId,
        withWriter,
        flush: async () => { await writerChain },
        close: () => handle!.close(),
        fork: (input: { sid: string; entryId?: string | null; cwd?: string }) => handle!.fork(input) } : {})
    }
  )
  try {
    await built.ready()
    await built.restoreTaskRun()
    return built
  } catch (error) {
    await built.dispose().catch(() => undefined)
    throw error
  }
  } catch (error) {
    if (handle && !handle.isClosed) handle.close()
    throw error
  }
}

async function ensureSession(): Promise<ChatSession> {
  const cfg = await loadConfig()
  await ensureDataDir()
  if (session && activeId) {
    await refreshTaskTools()
    return session!
  }

  const id = newSessionId()
  activeId = id
  activeCreatedAt = Date.now()
  activeLastMessageAt = 0
  activeMessageCount = 0
  activeRev = 0
  activeUi = []
  activeTitle = '新任务'
  session = await buildSession(cfg)
  log(`新任务已创建 ${id} model=${cfg.llm.model} permission=${cfg.permission}`)
  return session
}

async function activateSession(
  id: string
): Promise<{
  ui: unknown[]
  title: string
  project: string
  projectId: string
  workspaceDir: string
  model: ModelRef | null
  draft?: { ui: unknown[]; at: number }
  /** 这个任务里还有 paused/failed 的 TaskRun：界面据此显示「继续」 */
  resumeAvailable?: boolean
  backend: 'legacy' | 'pi-session-manager'
  runtime: ReturnType<ChatSession['inspect']>
  usage?: ChatSession['sessionUsage']
} | null> {
  const record = await readSession(id)
  if (!record) return null
  // 先收掉上一个会话：否则它的流还会往界面上灌，而且确认弹窗会挂在半空
  const previous = session
  if (session && activeId && activeId !== record.id) {
    cancelConfirms(activeId, 'switch')
    try {
      session.abort()
      await Promise.race([session.waitForIdle(), new Promise((r) => setTimeout(r, 1500))])
    } catch {
      /* 旧会话收尾失败不影响切换 */
    }
    void previous!.dispose().catch((error) => log(`关闭旧会话失败：${String(error?.message ?? error)}`))
  } else if (previous) {
    previous.abort()
    await previous.dispose()
  }
  const cfg = await loadConfig()
  activeWorkspaceDir = String(record.workspaceDir ?? '')
  activeModelRef = record.model ? { providerId: record.model.providerId, modelId: record.model.modelId } : null
  activeId = record.id
  activeCreatedAt = record.createdAt
  activeLastMessageAt = Number(record.lastMessageAt ?? record.updatedAt ?? 0)
  activeMessageCount = Array.isArray(record.ui) ? record.ui.length : 0
  activeUi = Array.isArray(record.ui) ? record.ui : []
  activeRev = Number(record.rev ?? 0)
  activeTitle = record.title
  activeProjectId = String(record.projectId ?? '')
  activePinned = Boolean(record.pinned)
  // Register the recovered revision/metadata before reconciliation can emit a transcript write.
  sessionOwners.set(record.id, structuredClone(record))
  session = await buildSession(cfg, record.messages ?? [], record.id)
  session.adoptRuntimeState(record.runtimeState)
  activeBusy = false
  log(`切换到任务 ${id}（历史 ${(record.messages ?? []).length} 条）`)

  // 上次生成中断时留下的草稿：比正式文件新才提示恢复
  const draft = await readSessionDraft(record.id).catch(() => null)
  const fresher = draft && draft.at > (record.updatedAt || 0) && Array.isArray(draft.ui) && draft.ui.length > (record.ui ?? []).length

  return {
    ui: record.ui ?? [],
    title: record.title,
    project: record.project,
    projectId: activeProjectId,
    workspaceDir: activeWorkspaceDir,
    model: activeModelRef,
    backend: session.backend,
    runtime: session.inspect(),
    usage: session.sessionUsage,
    resumeAvailable: session.currentRun ? ['paused', 'failed', 'running'].includes(session.currentRun.status) : false,
    ...(fresher ? { draft: { ui: draft!.ui, at: draft!.at } } : {})
  }
}

/** 渲染层最近一次交来的界面消息；正文（模型历史）落盘时与它写进同一份文件 */
let activeUi: unknown[] = []
/** Each writer retains its own metadata and revision after the active page changes. */
const sessionOwners = new Map<string, SessionRecord>()
let persistChain: Promise<void> = Promise.resolve()

function sessionOwner(id: string): SessionRecord {
  let owner = sessionOwners.get(id)
  if (!owner) {
    owner = { id, title: activeTitle, project: activeWorkspaceDir, projectId: activeProjectId,
      workspaceDir: activeWorkspaceDir, model: activeModelRef, pinned: activePinned, archived: false,
      createdAt: activeCreatedAt || Date.now(), updatedAt: Date.now(), lastMessageAt: activeLastMessageAt,
      messageCount: activeMessageCount, messages: [], ui: activeUi, rev: activeRev }
    sessionOwners.set(id, owner)
  }
  return owner
}

async function persistActive(ui: unknown[], title?: string, transcript?: unknown[]): Promise<void> {
  const id = activeId
  if (!id || !session) return
  await persistTranscript(transcript ?? session.messages, id, ui, title, session.captureRuntimeState(), session.uiMessages)
}

/** Capture the id, metadata and message snapshot BEFORE joining the asynchronous write queue. */
async function persistTranscript(messages: unknown[], id: string, ui?: unknown[], title?: string, runtimeState?: unknown, uiMessages?: unknown[]): Promise<void> {
  if (!id) return
  const owner = sessionOwner(id)
  const ownerTitle = owner.title
  const current = activeId === id
  const visible = ui ?? (current ? activeUi : owner.ui)
  const aligned = uiConsistentWith(visible, uiMessages ?? messages, { authoritative: owner.backend === 'pi-session-manager' })
  const next: SessionRecord = structuredClone({ ...owner,
    ...(current ? { title: activeTitle, projectId: activeProjectId, workspaceDir: activeWorkspaceDir,
      project: activeWorkspaceDir || owner.project, model: activeModelRef, pinned: activePinned } : {}),
    ...(title?.trim() ? { title: title.trim() } : {}),
    messages, ui: aligned, messageCount: aligned.length, updatedAt: Date.now(),
    lastMessageAt: aligned.length > owner.messageCount ? Date.now() : owner.lastMessageAt,
    ...(runtimeState ? { runtimeState } : {})
  })
  const job = persistChain.then(() => writeActive(next, owner, title?.trim() ? ownerTitle : undefined),
    () => writeActive(next, owner, title?.trim() ? ownerTitle : undefined))
  persistChain = job.then(() => {
    Reflect.deleteProperty(owner, Symbol.for('heimao.shutdown.persistenceFailure'))
  }, (error) => {
    // Keep swallowed queue-tail errors observable without serializing host state.
    Object.defineProperty(owner, Symbol.for('heimao.shutdown.persistenceFailure'), { value: error, configurable: true })
  })
  await job
}

async function writeActive(next: SessionRecord, owner: SessionRecord, expectedTitle?: string): Promise<void> {
  // Transcript/UI snapshots are captured at enqueue time; metadata belongs to the
  // owner at commit time. An earlier snapshot must not undo a queued rename/model
  // selection/archive. Explicit UI-save titles also yield to a newer rename.
  next = { ...next, title: expectedTitle !== undefined && owner.title === expectedTitle ? next.title : owner.title,
    project: owner.project, projectId: owner.projectId, workspaceDir: owner.workspaceDir,
    model: owner.model, pinned: owner.pinned, archived: owner.archived }
  const res = await writeSession({ ...next, rev: owner.rev }, owner.rev)
  if (!res.ok) {
    // A rejected writer has not read the newer content and must not adopt its revision.
    throw new Error(`会话 ${next.id} 已被更新（rev ${res.rev}），未覆盖历史，请重新打开后重试`)
  }
  Object.assign(owner, next, { rev: res.rev })
  if (activeId !== next.id) return
  activeRev = res.rev
  activeTitle = next.title
  activeUi = next.ui
  activeMessageCount = next.messageCount
  activeLastMessageAt = next.lastMessageAt
}

/** Internal metadata commits share the transcript queue and its exact CAS owner. */
async function patchOwnedSession(id: string, patch: Parameters<typeof patchSession>[1]): Promise<void> {
  const owner = sessionOwners.get(id)
  if (!owner) return patchSession(id, patch)
  const changes = structuredClone(patch)
  const operation = async () => {
    const metadata = {
      title: changes.title !== undefined ? String(changes.title).trim() || owner.title : owner.title,
      projectId: changes.projectId !== undefined ? String(changes.projectId) : owner.projectId,
      workspaceDir: changes.workspaceDir !== undefined ? String(changes.workspaceDir) : owner.workspaceDir,
      model: changes.model !== undefined ? changes.model : owner.model,
      pinned: changes.pinned !== undefined ? Boolean(changes.pinned) : owner.pinned,
      archived: changes.archived !== undefined ? Boolean(changes.archived) : owner.archived
    }
    // Read only to preserve committed history/UI, never to adopt a newer revision.
    // A fresh placeholder title stays in memory until the first transcript write.
    const record = await readSession(id)
    if (record || Number(owner.rev ?? 0) > 0) {
      const result = await writeSession({ ...(record ?? owner), ...metadata, rev: owner.rev }, owner.rev)
      if (!result.ok) throw new Error(`会话 ${id} 已被更新（rev ${result.rev}），未覆盖历史，请重新打开后重试`)
      owner.rev = result.rev
    }
    Object.assign(owner, metadata)
    if (activeId !== id || sessionOwners.get(id) !== owner) return
    activeRev = Number(owner.rev ?? 0)
    activeTitle = owner.title
    activeProjectId = owner.projectId
    activeWorkspaceDir = owner.workspaceDir
    activePinned = owner.pinned
  }
  const job = persistChain.then(operation, operation)
  persistChain = job.then(() => undefined, () => undefined)
  await job
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1700,
    height: 960,
    minWidth: 1024,
    minHeight: 768,
    show: false,
    frame: false,
    backgroundColor: '#0b0b0c',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#0b0b0c',
      symbolColor: '#c8cad2',
      height: 42
    },
    title: '黑猫',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false
    }
  })

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show()
    log('主窗口已显示')
  })
  attachVideoWindow(mainWindow)

  // 从 .bak 回滚时通知界面，别让用户以为文件凭空变了
  setRecoverReporter((info) => {
    send('app:recovered', info)
    log(`已从备份恢复 ${path.basename(info.file)}`)
  })

  // 统一任务表：任何一处开跑/收工都推给界面，三栏都能看到
  onJobsChange((list) => send('jobs:changed', list))

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    mainWindow.loadURL(devUrl)
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  mainWindow.webContents.on('did-fail-load', (_e, code, desc) => log(`页面加载失败 ${code} ${desc}`))

  // 渲染进程报错要落到 main.log，否则出问题只剩一块黑屏，什么也查不到
  mainWindow.webContents.on('console-message', (...args: unknown[]) => {
    const detail = args[1]
    let level: unknown = 0
    let message = ''
    let source = ''
    let line = 0
    if (typeof detail === 'number') {
      level = detail
      message = String(args[2] ?? '')
      line = Number(args[3] ?? 0)
      source = String(args[4] ?? '')
    } else if (detail && typeof detail === 'object') {
      const d = detail as { level?: unknown; message?: string; sourceId?: string; lineNumber?: number }
      level = d.level
      message = String(d.message ?? '')
      source = String(d.sourceId ?? '')
      line = Number(d.lineNumber ?? 0)
    }
    const bad = level === 3 || level === 'error'
    if (bad) log(`渲染错误 ${message.slice(0, 600)} (${source}:${line})`)
  })

  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    log(`渲染进程退出 reason=${details.reason} exitCode=${details.exitCode}`)
  })
}

function registerTaskCapabilityIpc(ipc: Pick<typeof ipcMain, 'handle' | 'removeHandler'> = ipcMain): void {
  registerTaskResourceIpc({
    ipc, resources: () => taskResourcesFor(), authorizeSender: trustedTaskSender,
    onChanged: taskToolsChanged
  })
  registerMcpIpc({
    ipc, manager: mcpManager, authorizeSender: trustedTaskSender, log,
    getEntries: async () => {
      const cfg = await loadConfig()
      return withPresetMcpServers(cfg.mcpServers, activeWorkspaceDir ? [activeWorkspaceDir] : cfg.workspace.roots)
    },
    onReconnect: taskToolsChanged
  })
}

function registerIpc(sourceIpc: Pick<import('electron').IpcMain, 'handle' | 'on'> & Partial<Pick<import('electron').IpcMain, 'removeHandler'>> = ipcMain) {
  let stopped = false
  const finalizers = new Set<Promise<unknown>>()
  const failures = new Set<unknown>()
  const track = <T>(job: Promise<T>, detached = false): Promise<T> => {
    finalizers.add(job)
    void job.then(() => finalizers.delete(job), (error) => {
      finalizers.delete(job)
      if (stopped || detached) failures.add(error)
    })
    return job
  }
  // Call the original handler synchronously. Deferring it with .then(handler)
  // would break the history/runtime exclusion acquired before its first await.
  const ipcMain = {
    handle(channel: string, handler: (...args: any[]) => any): void {
      sourceIpc.handle(channel, (...args: any[]) => {
        if (stopped) return Promise.reject(new Error('应用正在退出，已停止接收新请求；收尾失败后可再次尝试退出'))
        try { return track(Promise.resolve(handler(...args))) }
        catch (error) { return track(Promise.reject(error)) }
      })
    },
    removeHandler(channel: string): void { sourceIpc.removeHandler?.(channel) },
    on(channel: string, handler: (...args: any[]) => any): void {
      sourceIpc.on(channel, (...args: any[]) => { if (!stopped) handler(...args) })
    }
  }
  let historyMutation = false
  let runtimeOperations = 0
  let treeNavigation: { sessionId: string; runtime: ChatSession; cancelled: boolean } | null = null
  // Count operations from before their first await. A conversion cannot start in
  // the middle of an implicit runtime creation or a configuration rebuild.
  const runtimeIpc = {
    handle(channel: string, handler: (...args: any[]) => any): void {
      ipcMain.handle(channel, async (...args: any[]) => {
        if (historyMutation) throw new Error('会话历史提交或切换中，请稍后重试')
        runtimeOperations++
        const id = activeId
        const admitted = channel.startsWith('chat:') && !['chat:abort', 'chat:inspect', 'chat:queues'].includes(channel)
        let enteredRuntime = false
        try {
          if (!admitted) return await handler(...args)
          // Refresh before admission; an admitted turn must never await its own rebuild.
          if (taskToolsDirty) await refreshTaskTools()
          return await lifecycle.run(id, () => {
            if (activeId !== id) throw new Error('会话已切换，未执行旧会话请求')
            enteredRuntime = true
            return handler(...args)
          })
        } finally {
          runtimeOperations--
          if (enteredRuntime && activeId === id && !activeBusy) track(flushPendingConfig().then(() => refreshTaskTools()), true)
        }
      })
    }
  }
  async function switchRuntime<T>(job: () => Promise<T>): Promise<T> {
    if (historyMutation) throw new Error('会话历史提交或切换中，请稍后重试')
    historyMutation = true
    try { return await job() } finally { historyMutation = false }
  }
  registerTaskCapabilityIpc(ipcMain)
  registerKnowledgeIpc({ ipc: ipcMain, dialog, getMainWindow: () => mainWindow, send, log })
  registerWorkbenchIpc({
    ipc: runtimeIpc, dialog, getMainWindow: () => mainWindow,
    getActiveTask: () => ({ id: activeId, busy: activeBusy, workspaceDir: activeWorkspaceDir }),
    applyConfigChange, send, log
  })
  registerMediaIpc({ ipc: ipcMain, log })
  registerMaintenanceIpc({ ipc: ipcMain, shell, log })
  const documentJobs = registerDocumentIpc({
    ipc: ipcMain,
    dialog,
    getMainWindow: () => mainWindow,
    send,
    log,
    allowRead,
    isReadAllowed: (file) => allowedReads.has(file),
    dataDir,
    documentsDir: () => app.getPath('documents')
  })
  registerRuntimeIpc({ ipc: ipcMain, log, documentJobs })
  ipcMain.handle('app:info', async () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    installRoot: installRoot(),
    dataDir: dataDir(),
    configPath: configPath(),
    packaged: app.isPackaged
  }))

  /**
   * 主题不是只改 DOM：Windows 的系统按钮、原生控件和窗口底色由 Electron 绘制。
   * 不把 nativeTheme / titleBarOverlay 一起切，就会出现「页面白了，右上角还是黑块」。
   */
  ipcMain.handle('app:setTheme', async (_e, theme?: string) => {
    const light = theme === 'light'
    nativeTheme.themeSource = light ? 'light' : 'dark'
    if (!mainWindow || mainWindow.isDestroyed()) return true
    const bg = light ? '#f6f6f8' : '#0b0b0c'
    const symbol = light ? '#1b1c20' : '#c8cad2'
    try {
      mainWindow.setBackgroundColor(bg)
    } catch {
      /* 窗口可能正在销毁 */
    }
    try {
      mainWindow.setTitleBarOverlay({ color: bg, symbolColor: symbol, height: 42 })
    } catch {
      /* 未启用 overlay 时忽略；页面内仍有自绘标题栏 */
    }
    return true
  })

  ipcMain.handle('config:get', async () => loadConfig())

  ipcMain.handle('jobs:list', async () => listActiveJobs())
  ipcMain.handle('jobs:abort', async (_e, id?: string) => {
    if (!id) return false
    const ok = abortActiveJob(String(id))
    if (ok) log(`停止任务 ${id}`)
    return ok
  })

  runtimeIpc.handle('config:save', async (_e, patch: Partial<AppConfig>) => {
    // 只接受「改动的字段」：以磁盘配置为基线做字段级合并，整份回灌会抹掉别处刚改的设置
    const prev = await loadConfig()
    const saved = await saveConfig(patch ?? {})
    if (saved.llm.pricing) configurePricing(saved.llm.pricing)
    applyProxy(saved.network.proxyUrl, log)
    // 保存设置不再丢弃当前会话（v11 A-01）：外观类设置原样保留，
    // 模型/权限/运行参数变了就在原会话上重建（同一个会话 id、同一份历史）
    await applyConfigChange(prev, saved)
    log(`配置已保存 model=${saved.llm.model} roots=${saved.workspace.roots.join('|')}`)
    return saved
  })

  ipcMain.handle('config:test', async (_e, cfg: AppConfig) => {
    const res = await testConnection(llmFor(cfg, cfg.activeModel), cfg.runtime, cfg)
    log(`连接测试 ok=${res.ok} ${res.error ?? ''} ${res.latencyMs ?? 0}ms`)
    return res
  })

  ipcMain.handle('confirm:reply', async (_e, payload: { id: string; allow: boolean }) => {
    const pending = pendingConfirms.get(payload?.id ?? '')
    if (pending) pending.resolve(Boolean(payload?.allow))
    return true
  })

  runtimeIpc.handle('permission:set', async (_e, mode: PermissionMode) => {
    const prev = await loadConfig()
    const next = await saveConfig({ permission: mode })
    session?.setPermission(mode)
    // 计划模式需要换系统提示：在原会话上重建，历史与任务账保留
    await applyConfigChange(prev, next)
    return next
  })

  runtimeIpc.handle('model:set', async (_e, ref: ModelRef) => {
    const cfg = await loadConfig()
    const hit = resolveRef(cfg, ref)
    if (!hit) return cfg
    if ((hit.model.kind ?? 'chat') !== 'chat') {
      log(`拒绝把 ${hit.model.id} 设为对话模型（用途：${hit.model.kind}）`)
      return cfg
    }
    // 只记录用户明确选择的模型；chatRef 补出的继承思考档只用于运行时。
    const selectedRef: ModelRef = { providerId: hit.provider.id, modelId: hit.model.id }
    const effective: AppConfig = { ...cfg, llm: llmFor(cfg, chatRef(cfg, selectedRef)) }
    if (!modelForLlm(runtimeFor(effective), effective, effective.llm)) {
      log(`无法为会话模型解析供应商 ${selectedRef.providerId}/${selectedRef.modelId}`)
      return cfg
    }

    const sessionId = activeId
    await lifecycle.handoff(sessionId, async () => {
      if (activeId !== sessionId) return
      const before = session, previous = sessionConfig(cfg)
      activeModelRef = selectedRef
      const result = await lifecycle.applyConfig({
        prev: previous,
        next: sessionConfig(cfg),
        session,
        activeId: sessionId,
        busy: () => activeBusy || lifecycle.isAdmitted(sessionId),
        turnRevision: () => activeTurnRevision
      })
      if (session === before && activeId === sessionId) {
        session = result.session
        if (session !== before) await before?.dispose()
      } else if (result.session && result.session !== before) await result.session.dispose()
      if (sessionId) await patchOwnedSession(sessionId, { model: selectedRef })
      log(`本任务模型切换为 ${hit.provider.name} / ${hit.model.id}（${result.action}）`)
    })
    return cfg
  })

  /** 设为某个工序的默认模型：chat 同时更新 activeModel */
  runtimeIpc.handle('model:default', async (_e, payload: { slot: 'chat' | 'translate' | 'paper' | 'vision'; ref: ModelRef }) => {
    const cfg = await loadConfig()
    const hit = resolveRef(cfg, payload?.ref)
    if (!hit) return cfg
    // 对话/翻译/论文都是 chat completions，生图与视频模型不能设成这些槽位的默认
    if (payload.slot !== 'vision' && (hit.model.kind ?? 'chat') !== 'chat') {
      log(`拒绝把 ${hit.model.id} 设成 ${payload.slot} 默认模型（用途：${hit.model.kind}）`)
      return cfg
    }
    // 只提交这一个槽位（merge 会拿磁盘上的其余 defaults 补齐），不要整份 defaults 回灌
    const slotPatch = { [payload.slot]: payload.ref } as unknown as AppConfig['defaults']
    const next = await saveConfig({
      defaults: slotPatch,
      ...(payload.slot === 'chat' ? { activeModel: payload.ref } : {})
    })
    if (payload.slot === 'chat') {
      // 默认对话模型变了：当前任务若跟随默认，就在原会话上跟上（历史保留）
      await applyConfigChange(cfg, next)
    }
    log(`默认模型 ${payload.slot} = ${payload.ref.providerId}/${payload.ref.modelId}`)
    return next
  })

  ipcMain.handle('sessions:list', async () => listSessions())
  ipcMain.handle('sessions:tree', async () => ({
    nodes: (await listSessions()).map((item) => ({ id: item.id, title: item.title,
      parentId: item.parentId, branchAt: item.branchAt, active: item.id === activeId })),
    activeId: activeId ?? ''
  }))

  async function migrateSession(event: Electron.IpcMainInvokeEvent, payload: PiSessionMigrationRequest): Promise<PiSessionMigrationResult> {
    const sid = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
    const refused = (code: string, error: string): PiSessionMigrationResult => ({
      ok: false, sessionId: sid, status: 'rejected', phase: 'preflight', code, error,
      requiresReopen: true, preservation: [], limitations: ['No runtime or UI was switched.']
    })
    if (!trustedTaskSender(event)) return refused('UNTRUSTED_SENDER', 'Only the trusted main frame may request migration')
    if (historyMutation || runtimeOperations || activeBusy) return refused('BUSY', 'Runtime creation, activation, history mutation or a turn is in progress')
    const assertBoundary = (id: string) => {
      if (activeBusy || runtimeOperations || id === activeId || sessionOwners.has(id) || [...pendingConfirms.values()].some((item) => !item.sessionId || item.sessionId === id)) {
        throw Object.assign(new Error('Session is active, still owned, awaiting approval or changing runtime; reopen the application before converting it'), { code: 'SESSION_OWNED' })
      }
    }
    historyMutation = true
    try {
      // Wait for queued detached writes before acquiring Store's reentrant CAS key.
      await persistChain
      return await migratePiSession(payload, { dataDir: dataDir(), readSession, writeSession, rollbackSession: rollbackPiSessionRecord, listTasks, assertBoundary })
    } finally { historyMutation = false }
  }
  ipcMain.handle('sessions:migrate-pi', migrateSession)
  ipcMain.handle('sessions:export-pi', async (event, payload: { sessionId: string }) => {
    const result = await migrateSession(event, { sessionId: payload?.sessionId, action: 'export-readable' })
    const { archive, ...metadata } = result
    if (!archive) return metadata
    if (!mainWindow || mainWindow.isDestroyed()) return { ...metadata, ok: false, code: 'WINDOW_UNAVAILABLE', error: '窗口不可用，保全包尚未保存' }
    let picked: Electron.SaveDialogReturnValue
    try {
      picked = await dialog.showSaveDialog(mainWindow, {
        title: '保全会话原件与全部分支',
        defaultPath: `${result.sessionId}-session-preservation.json`,
        filters: [{ name: '会话保全包', extensions: ['json'] }]
      })
    } catch (error) {
      return { ...metadata, ok: false, code: 'EXPORT_DIALOG_FAILED', error: String((error as Error)?.message ?? error) }
    }
    if (picked.canceled || !picked.filePath) return { ...metadata, ok: false, cancelled: true }
    try {
      await asUserFileOperation(() => writeTextAtomic(picked.filePath!, JSON.stringify(archive, null, 2)))
      const saved = JSON.parse(await fs.readFile(picked.filePath, 'utf8'))
      if (JSON.stringify(saved) !== JSON.stringify(archive)) throw new Error('保全包回读不一致')
      return { ...metadata, filePath: picked.filePath }
    } catch (error) {
      return { ...metadata, ok: false, code: 'EXPORT_WRITE_FAILED', error: String((error as Error)?.message ?? error) }
    }
  })

  // Manual compaction shares the history gate with navigation; cancellation stays reachable.
  let compactOperation: { sessionId: string; runtime: ChatSession; cancelled: boolean } | null = null
  ipcMain.handle('chat:compact', async (event, payload: { sessionId: string; expectedLeafId: string | null }) => {
    if (!trustedTaskSender(event)) return { ok: false, error: '仅主窗口可压缩会话' }
    if (historyMutation || runtimeOperations || activeBusy || !session || session.isDisposing || session.inspect().isStreaming) return { ok: false, error: '会话运行或历史提交中，不能压缩' }
    if (payload?.sessionId !== activeId || session.backend !== 'pi-session-manager' ||
        (payload.expectedLeafId !== null && typeof payload.expectedLeafId !== 'string')) return { ok: false, error: '会话或历史参数已变化，请刷新后压缩' }
    const s = session, sid = activeId
    const owner = sessionOwners.get(sid)
    if ([...pendingConfirms.values()].some((item) => !item.sessionId || item.sessionId === sid)) return { ok: false, error: '会话仍在等待审批，不能压缩' }
    historyMutation = true
    compactOperation = { sessionId: sid, runtime: s, cancelled: false }
    try {
      await persistChain
      if (compactOperation.cancelled) return { ok: false, error: '压缩已取消，未更改历史' }
      if (session !== s || activeId !== sid || s.isDisposing || sessionOwners.get(sid) !== owner) throw new Error('会话所有权已变化，未压缩历史')
      await s.compact(undefined, payload.expectedLeafId)
      await persistTranscript(s.messages, sid, activeUi, undefined, s.captureRuntimeState(), s.uiMessages)
      return { ok: true, compaction: s.compactionSnapshot, snapshot: sessionSnapshot() }
    } catch (error) {
      return { ok: false, error: String((error as Error)?.message ?? error), compaction: s.compactionSnapshot, snapshot: sessionSnapshot() }
    } finally { compactOperation = null; historyMutation = false }
  })
  ipcMain.handle('chat:cancel-compaction', async (event, sessionId: string) => {
    if (!trustedTaskSender(event) || !compactOperation || compactOperation.sessionId !== sessionId) return { ok: false, error: '没有可取消的会话压缩' }
    compactOperation.cancelled = true
    compactOperation.runtime.cancelCompaction()
    return { ok: true }
  })

  runtimeIpc.handle('chat:tree', async () => ({
    available: session?.backend === 'pi-session-manager', backend: session?.backend,
    tree: session?.backend === 'pi-session-manager' ? session.treeSnapshot() : null
  }))
  ipcMain.handle('chat:navigate-tree', async (event, payload: SessionTreeNavigationRequest) => {
    if (!trustedTaskSender(event)) return { ok: false, error: '仅主窗口可切换历史节点' }
    if (historyMutation || runtimeOperations || activeBusy || !session || session.inspect().isStreaming) return { ok: false, error: '任务运行或历史提交中，不能切换节点' }
    if (payload?.sessionId !== activeId || session.backend !== 'pi-session-manager') return { ok: false, error: '会话已变化，请刷新节点树' }
    if (typeof payload.entryId !== 'string' || !payload.entryId || typeof payload.summarize !== 'boolean' ||
        (payload.expectedLeafId !== null && typeof payload.expectedLeafId !== 'string')) return { ok: false, error: '历史节点参数不完整，请刷新后重试' }
    const s = session, sid = activeId, previousLeaf = session.treeSnapshot().leafId
    const owner = sessionOwners.get(sid)
    historyMutation = true
    const operation = { sessionId: sid, runtime: s, cancelled: false }
    treeNavigation = operation
    try {
      await persistChain
      if (operation.cancelled) throw new Error('节点切换已取消，未更改历史')
      if (session !== s || activeId !== sid || s.isDisposing || sessionOwners.get(sid) !== owner) throw new Error('会话所有权已变化，未切换历史')
      const navigation = await s.navigateTree(payload.entryId, payload.summarize, payload.expectedLeafId)
      if (!navigation.cancelled) {
        await persistTranscript(s.messages, sid, uiFromTranscript(s.uiMessages), undefined, s.captureRuntimeState(), s.uiMessages)
        await clearSessionDraft(sid)
      }
      return { ok: true, navigation, snapshot: sessionSnapshot() }
    } catch (error) {
      // The SDK may already have committed while its rebuildable host projection failed.
      // Publish the actual branch so the page cannot keep displaying the abandoned leaf.
      const historyCommitted = s.treeSnapshot().leafId !== previousLeaf
      if (historyCommitted) activeUi = uiFromTranscript(s.uiMessages)
      const detail = String((error as Error)?.message ?? error)
      return { ok: false, historyCommitted, requiresReopen: historyCommitted,
        ...(historyCommitted ? { navigation: { cancelled: false, leafId: s.treeSnapshot().leafId, snapshot: s.treeSnapshot() } } : {}),
        error: historyCommitted ? `历史节点已切换，但界面记录落盘失败；请重新打开会话后再操作：${detail}` : detail,
        snapshot: sessionSnapshot() }
    } finally {
      treeNavigation = null
      historyMutation = false
    }
  })
  ipcMain.handle('chat:cancel-tree-navigation', async (event, sessionId: string) => {
    if (!trustedTaskSender(event) || !treeNavigation || treeNavigation.sessionId !== sessionId) return { ok: false, error: '没有可取消的节点切换' }
    treeNavigation.cancelled = true
    treeNavigation.runtime.cancelTreeNavigation()
    return { ok: true }
  })

  function sessionSnapshot() {
    const runtime = session?.inspect()
    return { id: activeId ?? undefined, ui: structuredClone(activeUi), title: activeTitle,
      project: activeWorkspaceDir, projectId: activeProjectId, workspaceDir: activeWorkspaceDir,
      model: activeModelRef, runtime, usage: session?.sessionUsage,
      backend: session?.backend,
      resumeAvailable: Boolean(session?.currentRun && ['paused', 'failed'].includes(session.currentRun.status)) }
  }
  function historyPrefix(messages: unknown[], count: number): unknown[] {
    const users = messages.filter((message: any) => message?.role === 'user').length
    if (!Number.isInteger(count) || count < 0 || count > users) throw new Error('历史轮次无效，请重新打开任务')
    let seen = 0
    const cut = messages.findIndex((message: any) => message?.role === 'user' && seen++ === count)
    return messages.slice(0, cut < 0 ? messages.length : cut)
  }

  async function startNewSession(payload?: { projectId?: string; workspaceDir?: string }): Promise<{
    id: string
    workspaceDir: string
  }> {
    await ensureDataDir()
    const previous = session
    if (previous) {
      cancelConfirms(activeId ?? undefined, 'switch')
      previous.abort()
      void previous.dispose().catch((error) => log(`关闭旧会话失败：${String(error?.message ?? error)}`))
    }
    const cfg = await loadConfig()
    const projectId = String(payload?.projectId ?? '')
    const project = projectId ? await getProject(projectId) : null
    const dir = String(payload?.workspaceDir ?? '') || project?.workspaceDir || ''
    activeWorkspaceDir = insideRoot(dir, cfg.workspace.roots) ? dir : ''
    activeId = newSessionId()
    activeCreatedAt = Date.now()
    activeLastMessageAt = 0
    activeMessageCount = 0
    // A still-settling turn retains its own owner; the new task starts independently.
    activeRev = 0
    activeBusy = false
    activeTitle = '新任务'
    activeUi = []
    activeProjectId = projectId
    activePinned = false
    activeModelRef = null
    session = await buildSession(cfg)
    // 不再一建会话就落盘：空会话在列表里堆成"新任务"。
    // 真正的落盘发生在第一条消息 / 第一次改动时（sessions:save 内有 messages 判空保护）。
    log(`新建任务（未落盘）${activeId} dir=${activeWorkspaceDir || cfg.project} projectId=${activeProjectId || '-'}`)
    return { id: activeId, workspaceDir: activeWorkspaceDir }
  }

  ipcMain.handle('sessions:active', async () => ({
    id: activeId ?? null,
    workspaceDir: activeWorkspaceDir ?? '',
    title: activeTitle ?? '',
    projectId: activeProjectId ?? ''
  }))

  ipcMain.handle('sessions:new', async (_e, payload?: { projectId?: string; workspaceDir?: string }) => {
    return switchRuntime(() => startNewSession(payload))
  })
  /** Fork the authoritative model transcript; UI rows are never used as SDK messages. */
  ipcMain.handle(
    'sessions:fork',
    async (_e, payload: { ui?: unknown[]; title?: string; projectId?: string; workspaceDir?: string; sourceSessionId?: string; userCount?: number; userTurnIndex?: number; parentMessageId?: string }) => {
      if (historyMutation || activeBusy) throw new Error('任务运行或历史提交中，不能分叉')
      historyMutation = true
      try {
        const sourceId = String(payload?.sourceSessionId ?? activeId ?? '')
        if (!sourceId) throw new Error('没有可分叉的来源任务')
        const source = sourceId === activeId && session
          ? structuredClone({ ...sessionOwner(sourceId), title: activeTitle, projectId: activeProjectId,
            workspaceDir: activeWorkspaceDir, model: activeModelRef, messages: session.messages, ui: activeUi,
            runtimeState: session.captureRuntimeState() })
          : await readSession(sourceId)
        if (!source) throw new Error('来源任务不存在')
        const sourceUi = source.ui.length ? source.ui : uiFromTranscript(source.messages)
        const count = payload?.userCount ?? sourceUi.filter((message: any) => message?.role === 'user').length
        if (payload?.userTurnIndex !== undefined && payload.userTurnIndex !== count - 1) throw new Error('分支节点轮次已变化')
        let messages = historyPrefix(source.messages, count)
        let ui: unknown[]
        if (payload?.parentMessageId) {
          const at = sourceUi.findIndex((message: any) => message?.id === payload.parentMessageId)
          if (at < 0) throw new Error('分支节点不存在，请重新打开任务')
          ui = sourceUi.slice(0, at + 1)
          if (ui.filter((message: any) => message?.role === 'user').length !== count) throw new Error('分支节点与轮次不一致')
          if ((sourceUi[at] as { role?: string }).role === 'user') {
            let seen = 0
            const userAt = source.messages.findIndex((message: any) => message?.role === 'user' && ++seen === count)
            messages = source.messages.slice(0, userAt + 1)
          }
        } else {
          ui = uiFromTranscript(messages)
        }
        // Inherited usage describes source history, not new spend on this independent branch.
        ui = ui.map((raw) => { const { usage: _usage, streaming: _streaming, ...message } = raw as Record<string, unknown>; return message })
        const id = newSessionId(), now = Date.now()
        const record: SessionRecord = { ...source, id, title: String(payload?.title ?? '').trim() || `${source.title}（分支）`,
          pinned: false, archived: false, parentId: sourceId,
          branchAt: { parentMessageId: payload?.parentMessageId, userTurnIndex: count - 1, userCount: count },
          createdAt: now, updatedAt: now, lastMessageAt: now, rev: 0, messages, ui, messageCount: ui.length,
          runtimeState: { disabledTools: (source.runtimeState as { disabledTools?: string[] } | undefined)?.disabledTools ?? [] } }
        if (source.backend === 'pi-session-manager') {
          const sourceHandle = await createPiSessionStore({ dataDir: dataDir() }).open(sourceId)
          if (!sourceHandle) throw new Error('Pi 来源会话权威历史不存在，未使用消息副本分叉')
          try {
            const turn = count > 0 ? sourceHandle.locateTurn({ userTurnIndex: count - 1 }) : null
            const userOnly = payload?.parentMessageId && (sourceUi.find((row: any) => row.id === payload.parentMessageId) as { role?: string })?.role === 'user'
            const entryId = turn ? userOnly ? turn.userEntryId : turn.endEntryId : null
            const input = { sid: id, entryId, cwd: sourceHandle.manifest.cwd }
            if (sourceId === activeId && session) await session.forkHistory(input)
            else await sourceHandle.fork(input)
          } finally { sourceHandle.close() }
        }
        const saved = await writeSession(record, 0)
        if (!saved.ok) throw new Error('分支保存冲突，未切换任务')
        const snapshot = await activateSession(id)
        if (!snapshot) throw new Error('分支已保存，但无法打开')
        log(`从消息分叉：${id} parent=${sourceId} 条数=${messages.length}`)
        return { ...snapshot, id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
      } finally { historyMutation = false }
    }
  )

  // 三类条目统一走这里创建：一次写盘就带上归属，不再"先建后改"
  ipcMain.handle(
    'item:create',
    async (_e, payload: { type: 'task' | 'doc' | 'paper'; projectId?: string; title?: string; kind?: 'paper' | 'proposal' }) => {
      const type = payload?.type
      const projectId = String(payload?.projectId ?? '')
      const title = String(payload?.title ?? '').trim()
      const kind = payload?.kind === 'proposal' ? 'proposal' : 'paper'
      if (type === 'task') {
        const n = await switchRuntime(() => startNewSession({ projectId }))
        return { id: n.id, type }
      }
      const doc = await createDocumentItem({ type: type === 'doc' ? 'doc' : 'paper', title, projectId, kind }, log)
      return { id: doc.id, type }
    }
  )

  ipcMain.handle('sessions:activate', async (_e, id: string) => switchRuntime(() => activateSession(id)))

  ipcMain.handle('sessions:save', async (_e, payload: { ui: unknown[]; title?: string }) => {
    await persistActive(payload?.ui ?? [], payload?.title)
    if (activeId) await clearSessionDraft(activeId).catch(() => undefined)
    return true
  })

  /** 生成期间的增量草稿：每 2 秒一次，只写界面消息，成本很低 */
  ipcMain.handle('sessions:draft', async (_e, payload: { ui: unknown[]; title?: string }) => {
    if (!activeId) return false
    if (payload?.title) activeTitle = payload.title
    // 草稿也记下界面消息：运行中落模型历史时，与它写进同一份正式文件
    if (Array.isArray(payload?.ui)) activeUi = payload.ui
    await writeSessionDraft(activeId, activeTitle, payload?.ui ?? []).catch(() => undefined)
    return true
  })

  ipcMain.handle('sessions:draftClear', async (_e, id?: string) => {
    const target = String(id ?? activeId ?? '')
    if (target) await clearSessionDraft(target).catch(() => undefined)
    return true
  })

  runtimeIpc.handle('sessions:delete', async (_e, id: string) => {
    if (id === activeId && session) {
      cancelConfirms(id, 'switch')
      session.abort()
      await session.dispose()
      await persistChain
    }
    await deleteSession(id)
    if (id === activeId) {
      activeId = null
      session = null
      activeProjectId = ''
      activeWorkspaceDir = ''
      activePinned = false
      activeLastMessageAt = 0
      activeMessageCount = 0
      activeUi = []
    }
    return true
  })

  runtimeIpc.handle(
    'sessions:patch',
    async (
      _e,
      payload: {
        id: string
        title?: string
        projectId?: string
        workspaceDir?: string
        pinned?: boolean
        archived?: boolean
      }
    ) => {
      const id = String(payload?.id ?? '')
      if (!id) return false
      await patchOwnedSession(id, {
        title: payload.title,
        projectId: payload.projectId,
        workspaceDir: payload.workspaceDir,
        pinned: payload.pinned,
        archived: payload.archived
      })
      if (id === activeId) {
        if (payload.title !== undefined && payload.title.trim()) activeTitle = payload.title.trim()
        if (payload.projectId !== undefined) activeProjectId = String(payload.projectId)
        if (payload.workspaceDir !== undefined) {
          activeWorkspaceDir = String(payload.workspaceDir)
          // 与资源刷新共享交接：已获准的回合结束后重建，后到的发送等待新工作目录。
          await taskToolsChanged()
        }
        if (payload.pinned !== undefined) activePinned = Boolean(payload.pinned)
      }
      return true
    }
  )

  runtimeIpc.handle('chat:send', async (_e, payload: { text: string; images?: string[]; request?: { text: string; images: string[]; context?: string } }) => {
    if (historyMutation || activeBusy) return { ok: false, error: '任务运行或历史提交中，请稍后发送' }
    const s = await ensureSession()
    const text = String(payload?.text ?? '').trim()
    if (!text) return { ok: false, error: '内容为空' }
    const images: { data: string; mimeType: string }[] = []
    const imagePaths: string[] = []
    for (const file of Array.isArray(payload?.images) ? payload.images : []) {
      if (typeof file !== 'string' || !path.isAbsolute(file) || !/\.(png|jpe?g|webp|gif)$/i.test(file)) continue
      try {
        const absolute = path.resolve(file)
        const ext = path.extname(absolute).toLowerCase()
        const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg'
        images.push({ data: (await fs.readFile(absolute)).toString('base64'), mimeType: mime })
        imagePaths.push(absolute)
      } catch {
        /* 图片读不到就当普通附件，不阻断发送 */
      }
    }
    // Renderer annotations never choose model input or claim unread attachments.
    // Context is only a reference to a suffix already present in this send's text.
    const supplied = payload?.request
    const context = supplied && typeof supplied.text === 'string' && supplied.text.trim() === text
      && Array.isArray(supplied.images) && supplied.images.every((file) => typeof file === 'string')
      && typeof supplied.context === 'string' && text.endsWith(supplied.context) ? supplied.context : undefined
    log(`提问：${text.slice(0, 80)}${images.length ? `（图片 ${images.length} 张）` : ''}`)
    activeBusy = true
    activeTurnRevision++
    const sid = activeId ?? ''
    jobStart(
      { id: `chat:${sid}`, kind: 'chat', title: text.slice(0, 24) || '对话', sessionId: sid },
      () => {
        s.abort()
      }
    )
    try {
      const expanded = await expandTaskInput(text)
      await s.prompt(expanded, images, { text: expanded, images: imagePaths, ...(context !== undefined ? { context } : {}) })
      // SDK message_end callbacks precede its durable append. Publish the final host projection only after the turn commits.
      if (s.backend === 'pi-session-manager') await persistTranscript(s.messages, sid, undefined, undefined, s.captureRuntimeState(), s.uiMessages)
      return { ok: true }
    } catch (err) {
      // prompt 自己会兜一层，这里再兜一次：界面不能永远停在「运行中」
      if (activeId === sid && session === s) activeBusy = false
      jobEnd(`chat:${sid}`)
      send('agent:event', { type: 'done', sessionId: sid, usage: { input: 0, output: 0 }, error: String((err as Error)?.message ?? err) })
      return { ok: false, error: String((err as Error)?.message ?? err) }
    } finally {
      jobEnd(`chat:${sid}`)
    }
  })

  runtimeIpc.handle('chat:rewind', async (_e, payload?: { userCount?: number; ui?: unknown[]; target?: { userId?: string; userTurnIndex?: number } }) => {
    if (!session || !activeId) return { ok: false, error: '没有活动任务' }
    if (activeBusy || historyMutation || session.inspect().isStreaming) return { ok: false, error: '任务运行或历史提交中，不能修改历史' }
    historyMutation = true
    const s = session, sid = activeId
    try {
      const users = s.messages.filter((message: any) => message?.role === 'user').length
      const count = payload?.userCount ?? Math.max(0, users - 1)
      const sourceUi = activeUi.length ? activeUi : uiFromTranscript(s.uiMessages)
      if (payload?.target) {
        if (payload.target.userTurnIndex !== undefined && payload.target.userTurnIndex !== count) throw new Error('历史节点轮次已变化')
        const user = sourceUi.filter((message: any) => message?.role === 'user')[count] as { id?: string } | undefined
        if (payload.target.userId && user?.id !== payload.target.userId) throw new Error('历史节点已变化，请重新打开任务')
      }
      const messages = historyPrefix(s.messages, count)
      const ui = historyPrefix(sourceUi, count)
      const removed = s.messages.length - messages.length
      if (removed === 0) return { ok: false, error: '没有可回退的轮次' }
      if (s.backend === 'pi-session-manager') {
        // SDK branch publication precedes the rebuildable host projection; never truncate Pi history through Store.
        await s.rewindHistory(count)
        await persistTranscript(s.messages, sid, ui, undefined, s.captureRuntimeState(), s.uiMessages)
      } else {
        // Legacy compatibility retains its original CAS-before-live-edit contract.
        await persistTranscript(messages, sid, ui, undefined, { disabledTools: s.captureRuntimeState().disabledTools })
        await s.rewindHistory(count)
      }
      await clearSessionDraft(sid).catch(() => undefined)
      return { ok: true, removed, snapshot: sessionSnapshot() }
    } catch (error) {
      return { ok: false, error: String((error as Error)?.message ?? error) }
    } finally { historyMutation = false }
  })

  runtimeIpc.handle('chat:steer', async (_e, payload: { text: string }) => {
    if (historyMutation) return { ok: false, error: '历史提交中，请稍后追加' }
    const s = await ensureSession(), sid = activeId ?? ''
    const text = String(payload?.text ?? '').trim()
    if (!text) return { ok: false, error: '内容为空' }
    log(`插话：${text.slice(0, 80)}`)
    const ok = s.steer(await expandTaskInput(text))
    if (ok) await persistTranscript(s.messages, sid, undefined, undefined, s.captureRuntimeState(), s.uiMessages)
    return { ok }
  })

  runtimeIpc.handle('chat:followUp', async (_e, payload: { text: string }) => {
    if (historyMutation) return { ok: false, error: '历史提交中，请稍后追加' }
    const s = await ensureSession(), sid = activeId ?? ''
    const text = String(payload?.text ?? '').trim()
    if (!text) return { ok: false, error: '内容为空' }
    const ok = s.followUp(await expandTaskInput(text))
    if (ok) await persistTranscript(s.messages, sid, undefined, undefined, s.captureRuntimeState(), s.uiMessages)
    return { ok }
  })

  runtimeIpc.handle('chat:queues', async () => (session ? session.queueStatus() : { queued: 0, preview: '', items: [] }))
  runtimeIpc.handle('chat:removeQueued', async (_e, id: string) => {
    if (!session || !activeId) return { ok: false, error: '没有活动任务' }
    const ok = session.removeQueued(String(id ?? ''))
    if (!ok) return { ok: false, error: '指令已消费或不存在', snapshot: session.queueStatus() }
    await persistActive(activeUi)
    return { ok: true, snapshot: session.queueStatus() }
  })
  runtimeIpc.handle('chat:inspect', async () => (session ? session.inspect() : null))
  /** 单条只读工具重试（6-11）：不新起一轮，就地补给那条失败的工具 */
  runtimeIpc.handle('chat:retryTool', async (_e, payload: { name: string; args: Record<string, unknown> }) => {
    const s = await ensureSession()
    return s.retryTool(String(payload?.name ?? ''), payload?.args ?? {})
  })
  ipcMain.handle('checkpoint:restore', async (_e, change: ChangeSet) => restoreChange(change))
  ipcMain.handle('checkpoint:revertHunks', async (_e, payload: { change: ChangeSet; indexes: number[] }) =>
    revertChangeHunks(payload?.change, payload?.indexes ?? [])
  )
  ipcMain.handle('tasks:list', async (_e, sessionId?: string) => listTasks(sessionId))
  ipcMain.handle('tasks:get', async (_e, id: string) => getTask(String(id ?? '')))
  ipcMain.handle('tasks:events', async (_e, id: string, limit?: number) => listTaskEvents(String(id ?? ''), limit))
  ipcMain.handle('tasks:resume', async (_e, id: string) => {
    if (historyMutation || activeBusy) return { ok: false, error: '请先暂停当前任务' }
    historyMutation = true
    try {
      const run = await getTask(String(id ?? ''))
      if (!run || !['paused', 'failed'].includes(run.status)) return { ok: false, error: '任务不存在或不能继续' }
      if (activeId !== run.sessionId || !session) {
        if (!await activateSession(run.sessionId)) return { ok: false, error: '原任务现场不存在' }
      }
      const s = session!, sid = run.sessionId
      if (s.currentRun?.id !== run.id || !['paused', 'failed'].includes(s.currentRun.status)) {
        return { ok: false, error: '所选任务不是此会话当前可恢复的任务，请打开原任务现场核对' }
      }
      const snapshot = sessionSnapshot()
      activeBusy = true
      activeTurnRevision++
      // Return the authoritative snapshot before emitting deltas into the renderer's new page.
      track(new Promise<void>((resolve, reject) => setTimeout(() => {
        if (stopped || session !== s || activeId !== sid || !activeBusy) { resolve(); return }
        jobStart({ id: `chat:${sid}`, kind: 'chat', title: run.title, sessionId: sid }, () => s.abort())
        void s.continueRun().then(async () => {
          if (s.backend === 'pi-session-manager') await persistTranscript(s.messages, sid, undefined, undefined, s.captureRuntimeState(), s.uiMessages)
        }).catch((error) => {
          if (session === s && activeId === sid) activeBusy = false
          send('agent:event', { type: 'done', sessionId: sid, usage: { input: 0, output: 0 }, error: String((error as Error)?.message ?? error) })
          throw error
        }).finally(() => jobEnd(`chat:${sid}`)).then(resolve, reject)
      }, 0)), true)
      return { ok: true, sessionId: sid, snapshot, running: true, status: 'running', taskRunId: run.id }
    } catch (error) {
      return { ok: false, error: String((error as Error)?.message ?? error) }
    } finally { historyMutation = false }
  })

  runtimeIpc.handle('chat:section', async (_e, payload: { name: string; content: string | null }) => {
    const s = await ensureSession()
    await s.setSection(String(payload?.name ?? ''), payload?.content ?? null)
    return { ok: true }
  })

  runtimeIpc.handle('chat:tool', async (_e, payload: { name: string; enabled: boolean }) => {
    const s = await ensureSession()
    const ok = s.setToolEnabled(String(payload?.name ?? ''), Boolean(payload?.enabled))
    if (ok) await persistActive(activeUi)
    return { ok }
  })

  runtimeIpc.handle('chat:notice', async (_e, payload: { text: string; level?: 'info' | 'warn' | 'error' }) => {
    const s = await ensureSession()
    await s.addNotice(String(payload?.text ?? ''), payload?.level ?? 'info')
    return { ok: true }
  })

  runtimeIpc.handle('chat:clearQueues', async () => {
    session?.clearQueues()
    if (session) await persistActive(activeUi)
    return { ok: true }
  })

  /** 界面字号：整页缩放（Electron zoomFactor），范围内夹取 */
  ipcMain.on('ui:zoom', (e, factor: number) => {
    const n = Number(factor)
    if (!Number.isFinite(n)) return
    try {
      e.sender.setZoomFactor(Math.min(1.4, Math.max(0.9, n)))
    } catch {
      /* 页面正在销毁时忽略 */
    }
  })

  runtimeIpc.handle('chat:thinking', async (_e, level: string) => {
    const s = await ensureSession()
    if (level === 'off' || level === 'low' || level === 'medium' || level === 'high') {
      await s.setThinking(level)
      return { ok: true, level: s.inspect().thinkingLevel }
    }
    return { ok: false, error: '无效档位' }
  })

  runtimeIpc.handle('chat:continue', async () => {
    const s = await ensureSession(), sid = activeId ?? ''
    activeBusy = true
    activeTurnRevision++
    await s.continueRun()
    if (s.backend === 'pi-session-manager') await persistTranscript(s.messages, sid, undefined, undefined, s.captureRuntimeState(), s.uiMessages)
    return { ok: true }
  })

  runtimeIpc.handle('chat:abort', async () => {
    cancelConfirms(activeId ?? undefined, 'user-stop')
    session?.abort()
    activeBusy = false
    log('用户中止')
    return true
  })

  ipcMain.handle('task:cancel', async () => {
    cancelConfirms(activeId ?? undefined, 'task-cancel')
    const ok = session?.cancelRun() ?? false
    if (ok) activeBusy = false
    log(ok ? '任务已取消' : '没有可取消的任务')
    return ok
  })

  runtimeIpc.handle('chat:reset', async () => {
    const before = session
    if (before) {
      await before.reset()
      await persistActive([])
      await before.dispose()
    }
    if (session === before) session = null
    return true
  })
  return {
    stop(): void { stopped = true; failures.clear() },
    getFinalizers: () => [...finalizers],
    getFailures: () => [...failures],
    flush: async () => { await documentJobs?.flush() }
  }
}

/** Only a successful complete drain grants the next Electron quit event admission. */
function beforeQuit(event: { preventDefault(): void }): void {
  if (quitApproved) return
  event.preventDefault()
  if (shutdownAttempt) return
  ipcShutdown?.stop()
  log('退出前等待所有会话、宿主任务、持久化与 MCP 收尾')
  const report = (error: unknown): void => {
    const message = String((error as Error)?.message ?? error)
    log(`退出未获准：${message}`)
    console.error('退出收尾失败', error)
    dialog.showErrorBox('退出收尾未完成', `${message}\n\n应用保持运行以保护数据。请处理错误后再次退出；超时任务仍在后台收尾。`)
  }
  const attempt = drainBeforeQuit({
    getRuntimes: () => ChatSession.getLiveInstances(),
    getFinalizers: () => [...(ipcShutdown?.getFinalizers() ?? []), ...ChatSession.getShutdownFinalizers()],
    getPersistChain: () => persistChain,
    getFailures: () => [
      ...(ipcShutdown?.getFailures() ?? []), ...ChatSession.getShutdownFailures(),
      ...[...sessionOwners.values()].flatMap((owner) => {
        const error = Reflect.get(owner, Symbol.for('heimao.shutdown.persistenceFailure'))
        return error === undefined ? [] : [error]
      })
    ],
    cancelConfirms: () => {
      cancelConfirms(undefined, 'quit')
      const errors: unknown[] = []
      for (const job of listActiveJobs()) {
        try { abortActiveJob(job.id) } catch (error) { errors.push(error) }
      }
      if (errors.length) throw new AggregateError(errors, '中止后台任务失败')
    },
    disposeMcp: async () => {
      const errors: unknown[] = []
      try { await mcpManager.ensure({}, log) } catch (error) { errors.push(error) }
      try { await ipcShutdown?.flush() } catch (error) { errors.push(error) }
      if (errors.length) throw new AggregateError(errors, 'MCP 关闭或文稿最终刷新失败')
    }
  })
  shutdownAttempt = attempt
  void attempt.then(() => {
    quitApproved = true
    app.quit()
  }, (error) => {
    report(error)
    if (error instanceof ShutdownTimeoutError) {
      // Keep admission closed while the original drain continues. A second quit
      // cannot bypass it or start a competing disposal. Completion only enables retry.
      const completion = error.completion
      shutdownAttempt = completion
      void completion.then(() => {
        if (shutdownAttempt === completion) shutdownAttempt = null
        log('超时的退出收尾已完成，请再次退出')
      }, (lateError) => {
        if (shutdownAttempt === completion) shutdownAttempt = null
        report(lateError)
      })
    } else shutdownAttempt = null
  })
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null)
    // 索引失效 = 一次变更通知：侧栏不用等用户手动刷新
    onIndexInvalidated((section) => send('workbench:changed', { section }))
    await ensureDataDir()
    const recoveredTasks = await recoverInterruptedRuns()
    if (recoveredTasks > 0) log(`启动恢复：${recoveredTasks} 个任务从 running 落为 paused`)
    await migrateWorkbenchData(log)
    const bootPricing = (await loadConfig()).llm.pricing
    if (bootPricing) configurePricing(bootPricing)
    const bootCfg = await loadConfig()
    await fs.mkdir(bootCfg.workspace.defaultRoot, { recursive: true }).catch(() => undefined)
    applyProxy((await loadConfig()).network.proxyUrl, log)
    ipcShutdown = registerIpc()
    loadCache()
    createWindow()
    void resumeVideoJobs()
    const audit = auditPaths((await loadConfig()).workspace.roots)
    log(`路径：install=${audit.installRoot} data=${audit.dataRoot} cache=${audit.cacheRoot}`)
    for (const v of audit.violations) log(`[路径] 违规：${v}`)
    log(`启动 v${app.getVersion()} packaged=${app.isPackaged} root=${installRoot()}`)
    for (const warn of keyErrors) log(`[配置] ${warn}`)

    if (process.argv.includes('--pi-tests')) {
      const faux = await runFauxSelfTest()
      const compat = await runCompatRegression()
      const codemode = await runCodemodeSelfTest()
      log(`pi 自测：faux=${JSON.stringify(faux)} compat=${JSON.stringify(compat)} codemode=${JSON.stringify(codemode)}`)
      const highLevel = await runHighLevelSelfTest(dataDir())
      log(`pi 高层自测：${JSON.stringify(highLevel)}`)
      if (!faux.ok || !compat.ok || !codemode.ok || !highLevel.ok) {
        setTimeout(() => app.exit(1), 500)
        return
      }
      setTimeout(() => app.quit(), 500)
    }

    if (process.argv.includes('--codemode-test')) {
      const result = await runCodemodeSelfTest()
      log(`代码沙箱自测：${JSON.stringify(result)}`)
      setTimeout(() => app.quit(), 500)
    }

    // 自检入口：验证主进程 → pi 会话 → 工具调用整条链路
    if (process.argv.includes('--selftest')) {
      const target = process.argv.find((a) => a.startsWith('--selftest-prompt='))
      const prompt =
        target?.slice('--selftest-prompt='.length) ??
        `读一下 ${path.join(installRoot(), 'package.json')}，用一句话说明它是什么工程`
      log(`自检开始：${prompt}`)
      const s = await ensureSession()
      const started = Date.now()
      await s.prompt(prompt)
      log(`自检结束 用时=${Date.now() - started}ms 消息数=${s.messageCount}`)
      setTimeout(() => app.quit(), 800)
    }
  })

  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', beforeQuit)
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
}
