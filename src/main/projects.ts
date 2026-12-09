import path from 'path'
import { dataDir, ensureDataDir } from './config'
import { readJsonRecover, writeJsonAtomic } from './atomic'
import { invalidateIndex } from './indexCache'

/**
 * 项目 = 课题：一个工作目录 + 一组条目（任务 / 译文 / 论文）。
 * 早期版本把项目绑在模块上（module），导致同一课题在三个模块里各是一份；
 * 现在 module 只作为老数据的兼容字段，不再参与分组。
 */
export type ModuleKey = 'chat' | 'translate' | 'paper'

export interface Project {
  id: string
  name: string
  color: string
  icon?: string
  /** 项目绑定的工作目录；空串表示还没绑定 */
  workspaceDir: string
  /** 仅兼容旧数据，新项目不再写这个字段 */
  module?: ModuleKey
  archived: boolean
  order: number
  createdAt: number
}

const COLORS = ['#5a8cff', '#46b98a', '#e0a63c', '#d96b8a', '#9a7bd6', '#4fb0c6']

function projectsFile(): string {
  return path.join(dataDir(), 'projects.json')
}

export function newProjectId(): string {
  return `pj-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

function normalize(raw: Partial<Project>, index: number): Project | null {
  const id = String(raw.id ?? '').trim()
  const name = String(raw.name ?? '').trim()
  if (!id || !name) return null
  const module: ModuleKey | undefined =
    raw.module === 'translate' || raw.module === 'paper' || raw.module === 'chat' ? raw.module : undefined
  return {
    id,
    name: name.slice(0, 40),
    color: COLORS.includes(String(raw.color)) ? String(raw.color) : COLORS[index % COLORS.length],
    icon: typeof raw.icon === 'string' && raw.icon ? raw.icon.slice(0, 4) : undefined,
    workspaceDir: typeof raw.workspaceDir === 'string' ? raw.workspaceDir : '',
    ...(module ? { module } : {}),
    archived: Boolean(raw.archived),
    order: Number.isFinite(Number(raw.order)) ? Number(raw.order) : index,
    createdAt: Number(raw.createdAt) || Date.now()
  }
}

export async function listProjects(): Promise<Project[]> {
  const { data } = await readJsonRecover<unknown>(projectsFile())
  if (!Array.isArray(data)) return []
  const out: Project[] = []
  data.forEach((item, i) => {
    const p = normalize(item as Partial<Project>, i)
    if (p) out.push(p)
  })
  return out.sort((a, b) => Number(a.archived) - Number(b.archived) || a.order - b.order)
}

export async function saveProjects(list: Project[]): Promise<Project[]> {
  await ensureDataDir()
  const clean = list
    .map((p, i) => normalize(p, i))
    .filter((p): p is Project => Boolean(p))
    .map((p, i) => ({ ...p, order: i }))
  // 与其余数据文件一致：串行 + 原子 + 回滚点。
  // 之前这里直接 writeFile，写坏一次就会让全部项目消失、条目掉进"任务"区。
  await writeJsonAtomic(projectsFile(), clean)
  invalidateIndex('projects')
  return clean
}

export async function getProject(id: string): Promise<Project | null> {
  if (!id) return null
  const list = await listProjects()
  return list.find((p) => p.id === id) ?? null
}

/** 同名项目视为同一个课题：合并后把条目指向保留下来的那个 */
export async function collapseDuplicates(
  onMerge: (fromId: string, toId: string) => Promise<void>
): Promise<Project[]> {
  const list = await listProjects()
  const byName = new Map<string, Project>()
  const drop: string[] = []
  for (const p of list) {
    const key = p.name.trim().toLowerCase()
    const kept = byName.get(key)
    if (!kept) {
      byName.set(key, p)
      continue
    }
    drop.push(p.id)
    if (!kept.workspaceDir && p.workspaceDir) kept.workspaceDir = p.workspaceDir
    await onMerge(p.id, kept.id)
  }
  if (drop.length === 0) return list
  return saveProjects(list.filter((p) => !drop.includes(p.id)))
}

export async function createProject(name: string, workspaceDir = ''): Promise<Project[]> {
  const list = await listProjects()
  const same = list.length
  const project: Project = {
    id: newProjectId(),
    name: String(name ?? '').trim().slice(0, 40) || `项目 ${same + 1}`,
    color: COLORS[same % COLORS.length],
    workspaceDir: String(workspaceDir ?? ''),
    archived: false,
    order: list.length,
    createdAt: Date.now()
  }
  return saveProjects([...list, project])
}

export async function updateProject(
  id: string,
  patch: { name?: string; color?: string; icon?: string; workspaceDir?: string; archived?: boolean; order?: number }
): Promise<Project[]> {
  const list = await listProjects()
  const next = list.map((p) =>
    p.id === id
      ? {
          ...p,
          name: patch.name !== undefined ? String(patch.name).trim().slice(0, 40) || p.name : p.name,
          color: patch.color && COLORS.includes(String(patch.color)) ? patch.color : p.color,
          icon: patch.icon !== undefined ? String(patch.icon).slice(0, 4) || undefined : p.icon,
          workspaceDir: patch.workspaceDir !== undefined ? String(patch.workspaceDir) : p.workspaceDir,
          archived: patch.archived !== undefined ? Boolean(patch.archived) : p.archived,
          order: typeof patch.order === 'number' ? patch.order : p.order
        }
      : p
  )
  return saveProjects(next)
}

/** 删项目只解散分组，条目不删；调用方负责把条目的 projectId 清空 */
export async function deleteProject(id: string): Promise<Project[]> {
  const list = await listProjects()
  return saveProjects(list.filter((p) => p.id !== id))
}

export async function reorderProjects(ids: string[]): Promise<Project[]> {
  const list = await listProjects()
  const rank = new Map(ids.map((id, i) => [id, i]))
  return saveProjects([...list].sort((a, b) => (rank.get(a.id) ?? 99) - (rank.get(b.id) ?? 99)))
}
