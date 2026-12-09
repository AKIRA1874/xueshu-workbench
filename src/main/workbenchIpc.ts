import type { BrowserWindow, Dialog, IpcMain } from 'electron'
import { promises as fs } from 'fs'
import path from 'path'
import { dataDir, loadConfig, saveConfig, type AppConfig } from './config'
import { collapseDuplicates, createProject, deleteProject, listProjects, updateProject, type Project } from './projects'
import { listSessions, patchSession } from './store'
import { listDocs, patchDoc } from './translateDocs'
import { listPapers, patchPaper } from './paper'
import { cachedIndex } from './indexCache'
import { damagedFiles } from './atomic'

export interface ActiveWorkbenchTask {
  id: string | null
  busy: boolean
  workspaceDir: string
}

export interface WorkbenchItem {
  id: string
  type: 'task' | 'doc' | 'paper'
  title: string
  projectId?: string
  pinned?: boolean
  archived?: boolean
  updatedAt: number
  lastMessageAt?: number
  meta: string
  status?: 'running'
}

export interface WorkbenchIndex {
  projects: Project[]
  items: WorkbenchItem[]
}

export interface WorkbenchIpcDependencies {
  ipc: Pick<IpcMain, 'handle'>
  dialog: Pick<Dialog, 'showOpenDialog'>
  getMainWindow: () => BrowserWindow | null
  getActiveTask: () => ActiveWorkbenchTask
  applyConfigChange: (prev: AppConfig, next: AppConfig) => Promise<void>
  send: (channel: string, payload: unknown) => void
  log: (line: string) => void
}

/** Existing policy only rejects empty directories. Session creation uses the same policy. */
function insideRoot(dir: string, _roots: string[]): boolean {
  return Boolean(String(dir ?? '').trim())
}

function shortDir(dir: string): string {
  try {
    return path.basename(dir) || dir
  } catch {
    return dir
  }
}

/** 目录不再做访问范围限制；这里只保证目录非空，默认工作目录由设置页单独维护 */
async function ensureRoot(dir: string): Promise<AppConfig> {
  void dir
  return loadConfig()
}

/** Project ownership, cached sidebar projection and directory selection live together. */
export function registerWorkbenchIpc(deps: WorkbenchIpcDependencies): void {
  const { ipc, dialog, getMainWindow, getActiveTask, applyConfigChange, send, log } = deps
  let lastDamagedKey = ''
  ipc.handle('dialog:pickDir', async () => {
    if (!getMainWindow()) return ''
    const picked = await dialog.showOpenDialog(getMainWindow()!, {
      title: '选择默认工作目录',
      properties: ['openDirectory', 'createDirectory']
    })
    return picked.canceled || picked.filePaths.length === 0 ? '' : picked.filePaths[0]
  })

  ipc.handle('project:pick', async () => {
    if (!getMainWindow()) return null
    const picked = await dialog.showOpenDialog(getMainWindow()!, {
      title: '选择项目目录（加入默认工作目录）',
      properties: ['openDirectory']
    })
    if (picked.canceled || picked.filePaths.length === 0) return null
    const dir = picked.filePaths[0]
    const prev = await loadConfig()
    const next = await saveConfig({ project: dir })
    // 当前任务的会话照常保留（任务有自己的工作目录，不受默认目录影响）
    await applyConfigChange(prev, next)
    log(`切换课题 ${dir}`)
    return next
  })

  ipc.handle('project:set', async (_e, dir: string) => {
    const cfg = await loadConfig()
    if (!cfg.workspace.roots.includes(dir) && cfg.project !== dir) return cfg
    const next = await saveConfig({ project: dir })
    await applyConfigChange(cfg, next)
    return next
  })

  // ---------- 项目实体（任务 / 译文 / 论文共用） ----------
  ipc.handle('projects:list', async () => listProjects())

  ipc.handle('projects:create', async (_e, payload: { name: string; workspaceDir?: string }) => {
    const dir = String(payload?.workspaceDir ?? '')
    if (dir) await ensureRoot(dir)
    const list = await createProject(String(payload?.name ?? ''), dir)
    log(`新建项目 ${payload?.name} dir=${dir || '-'}`)
    return list
  })

  ipc.handle(
    'projects:update',
    async (
      _e,
      payload: { id: string; name?: string; color?: string; icon?: string; workspaceDir?: string; archived?: boolean }
    ) => {
      if (payload?.workspaceDir) await ensureRoot(String(payload.workspaceDir))
      return updateProject(String(payload?.id ?? ''), {
        name: payload?.name,
        color: payload?.color,
        icon: payload?.icon,
        workspaceDir: payload?.workspaceDir,
        archived: payload?.archived
      })
    }
  )

  ipc.handle('projects:delete', async (_e, id: string) => {
    const next = await deleteProject(String(id ?? ''))
    // 解散分组：该课题下的任务、译文、论文一律回到「任务」区，内容保留
    for (const s of await listSessions()) {
      if (s.projectId === id) await patchSession(s.id, { projectId: '' })
    }
    for (const p of await listPapers()) {
      if (p.projectId === id) await patchPaper(p.id, { projectId: '' })
    }
    for (const d of await listDocs()) {
      if (d.projectId === id) await patchDoc(d.id, { projectId: '' })
    }
    log(`删除项目 ${id}`)
    return next
  })

  /** 选一个目录当作项目工作区：记入默认目录后返回，由渲染层决定挂到项目还是当前任务 */
  ipc.handle('project:attachDir', async () => {
    if (!getMainWindow()) return ''
    const picked = await dialog.showOpenDialog(getMainWindow()!, {
      title: '选择默认工作目录',
      properties: ['openDirectory']
    })
    if (picked.canceled || picked.filePaths.length === 0) return ''
    const dir = picked.filePaths[0]
    await ensureRoot(dir)
    log(`选择目录 ${dir}`)
    return dir
  })

  /** 侧栏数据：项目 + 三类条目合成一份索引 */
  ipc.handle(
    'workbench:index',
    async (): Promise<WorkbenchIndex> => {
      // 四段各自缓存：谁写盘谁失效（见 indexCache），不再每次全盘重扫
      const [projects, sessions, docs, papers] = await Promise.all([
        cachedIndex('projects', listProjects),
        cachedIndex('sessions', listSessions),
        cachedIndex('docs', listDocs),
        cachedIndex('papers', listPapers)
      ])
      const active = getActiveTask()
      const items: WorkbenchItem[] = [
        ...sessions.map((s) => ({
          id: s.id,
          type: 'task' as const,
          title: s.title,
          projectId: s.projectId,
          pinned: s.pinned,
          archived: s.archived,
          updatedAt: s.updatedAt,
          lastMessageAt: s.lastMessageAt,
          meta: s.workspaceDir ? shortDir(s.workspaceDir) : '',
          status: s.id === active.id && active.busy ? 'running' as const : undefined
        })),
        ...docs.map((d) => ({
          id: d.id,
          type: 'doc' as const,
          title: d.name,
          projectId: d.projectId,
          pinned: d.pinned,
          archived: Boolean(d.archived),
          updatedAt: d.updatedAt,
          meta: `${d.segs} 段 · ${d.chars} 字`,
          status: undefined
        })),
        ...papers.map((p) => ({
          id: p.id,
          type: 'paper' as const,
          title: p.title,
          projectId: p.projectId,
          pinned: p.pinned,
          archived: Boolean(p.archived),
          updatedAt: p.updatedAt,
          meta: `${p.kind === 'proposal' ? '开题 · ' : ''}${p.sections} 节 · ${p.chars} 字`,
          status: undefined
        }))
      ]
      // 有文件两份都读不出来：报一次损坏清单（同一条只报一次），列表已用上次内容兜住
      const damaged = damagedFiles()
      const damagedKey = damaged.join('|')
      if (damaged.length && damagedKey !== lastDamagedKey) {
        lastDamagedKey = damagedKey
        send('data:damaged', { files: damaged })
      }
      return { projects, items }
    }
  )
  /**
   * @ 引用（6-9）：列工作目录第一层，不递归、跳过隐藏与构建产物。
   * 只返回条目信息，不读内容——选中后由渲染端决定附路径还是附片段。
   */
  ipc.handle('workspace:list', async (_e, dir?: string) => {
    const raw = String(dir || getActiveTask().workspaceDir || '')
    if (!raw) return { dir: '', entries: [] }
    const cfgNow = await loadConfig()
    const root = insideRoot(raw, cfgNow.workspace.roots) ? raw : ''
    if (!root) return { dir: raw, entries: [], error: '不在授权的工作区范围内' }
    try {
      const dirents = await fs.readdir(root, { withFileTypes: true })
      const skip = new Set(['node_modules', '.git', 'out', 'dist', '.next', '.cache', '__pycache__'])
      const entries = dirents
        .filter((d) => !d.name.startsWith('.') && !skip.has(d.name))
        .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
        .slice(0, 200)
        .map((d) => ({ name: d.name, path: `${root}${root.endsWith('\\') || root.endsWith('/') ? '' : '\\'}${d.name}`, dir: d.isDirectory() }))
      return { dir: root, entries }
    } catch (e) {
      return { dir: root, entries: [], error: String((e as Error)?.message ?? e) }
    }
  })

}

/** v3：项目从「模块的子集」变成「课题」，同名项目合并，条目跟着迁移 */
export async function migrateWorkbenchData(log: (line: string) => void): Promise<void> {
  const marker = path.join(dataDir(), '.migrated-v3')
  try {
    await fs.access(marker)
    return
  } catch {
    /* 还没迁移过 */
  }
  try {
    const cfg = await loadConfig()
    const backupDir = path.join(dataDir(), `backup-v3-${Date.now()}`)
    await fs.mkdir(backupDir, { recursive: true })
    for (const file of ['config.json', 'projects.json']) {
      try {
        await fs.copyFile(path.join(dataDir(), file), path.join(backupDir, file))
      } catch {
        /* 首次启动没有这些文件 */
      }
    }

    await collapseDuplicates(async (fromId, toId) => {
      for (const s of await listSessions()) {
        if (s.projectId === fromId) await patchSession(s.id, { projectId: toId })
      }
      for (const d of await listDocs()) {
        if (d.projectId === fromId) await patchDoc(d.id, { projectId: toId })
      }
      for (const p of await listPapers()) {
        if (p.projectId === fromId) await patchPaper(p.id, { projectId: toId })
      }
    })

    for (const p of await listProjects()) {
      if (!p.workspaceDir && cfg.project) await updateProject(p.id, { workspaceDir: cfg.project })
    }

    await fs.writeFile(marker, new Date().toISOString(), 'utf8')
    log('数据迁移 v3 完成')
  } catch (err) {
    log(`数据迁移失败 ${err instanceof Error ? err.message : String(err)}`)
  }
}

