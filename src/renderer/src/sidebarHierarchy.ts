import { taskRunDocumentRefs, type TaskRun } from '../../shared/taskRun'
import type { Project, WorkItem } from './types'

export interface SidebarGroup {
  key: string
  project: Project | null
  label: string
  list: WorkItem[]
}

/** 会话 ID 确认课题；持久化文稿引用提供相关任务入口，旧任务保守回退。 */
export function sidebarHierarchy(items: WorkItem[], projects: Project[], runs: TaskRun[], query: string): {
  groups: SidebarGroup[]
  archivedItems: WorkItem[]
  runsBySession: Map<string, TaskRun[]>
  runsByDocument: Map<string, TaskRun[]>
  unresolvedRuns: TaskRun[]
} {
  const q = query.trim().toLowerCase()
  const matches = (title: string): boolean => !q || title.toLowerCase().includes(q)
  const runsBySession = new Map<string, TaskRun[]>()
  const runsByDocument = new Map<string, TaskRun[]>()
  const documentKeys = new Set(items.filter((it) => it.type !== 'task').map((it) => `${it.type}:${it.id}`))
  for (const run of [...runs].sort((a, b) => b.updatedAt - a.updatedAt)) {
    const sessionRuns = runsBySession.get(run.sessionId) ?? []
    sessionRuns.push(run)
    runsBySession.set(run.sessionId, sessionRuns)
    const related = new Set(taskRunDocumentRefs(run)
      .map((ref) => `${ref.type}:${ref.id}`).filter((key) => documentKeys.has(key)))
    for (const key of related) {
      const documentRuns = runsByDocument.get(key) ?? []
      documentRuns.push(run)
      runsByDocument.set(key, documentRuns)
    }
  }

  const liveProjects = projects.filter((p) => !p.archived)
  const availableIds = new Set(liveProjects.map((p) => p.id))
  const projectNames = new Map(liveProjects.map((p) => [p.id, p.name]))
  const visible = (it: WorkItem): boolean => matches(it.title) || matches(projectNames.get(it.projectId) ?? '') ||
    (it.type === 'task' ? runsBySession.get(it.id) : runsByDocument.get(`${it.type}:${it.id}`))?.some((r) => matches(r.title)) === true
  const sortAt = (it: WorkItem): number => it.lastMessageAt ?? it.updatedAt
  const byProject = new Map<string, WorkItem[]>()
  for (const it of items) {
    if (it.archived || !visible(it)) continue
    const key = !it.projectId ? '__none__' : availableIds.has(it.projectId) ? it.projectId : '__unavailable__'
    const list = byProject.get(key) ?? []
    list.push(it)
    byProject.set(key, list)
  }
  const group = (key: string, project: Project | null, label: string): SidebarGroup => ({
    key, project, label,
    list: [...(byProject.get(key) ?? [])].sort((a, b) => Number(b.pinned) - Number(a.pinned) || sortAt(b) - sortAt(a))
  })
  const groups = liveProjects.map((p) => group(p.id, p, p.name))
  groups.push(group('__none__', null, '未归属课题'))
  if (byProject.has('__unavailable__')) groups.push(group('__unavailable__', null, '课题不可用'))
  const sessionIds = new Set(items.filter((it) => it.type === 'task').map((it) => it.id))
  const documentRunIds = new Set([...runsByDocument.values()].flat().map((r) => r.id))
  return {
    groups,
    archivedItems: items.filter((it) => it.archived && visible(it)).sort((a, b) => b.updatedAt - a.updatedAt),
    runsBySession,
    runsByDocument,
    // 明确关联的文稿仍提供入口；两种来源均不可用才列为待确认。
    unresolvedRuns: [...runs].filter((r) => !sessionIds.has(r.sessionId) && !documentRunIds.has(r.id) && matches(r.title)).sort((a, b) => b.updatedAt - a.updatedAt)
  }
}
