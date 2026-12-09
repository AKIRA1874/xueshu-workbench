import type { AppConfig, WorkItem } from './types'
import { taskRunDocumentRefs, type TaskRun } from '../../shared/taskRun'

/** 文稿任务按明确引用打开；普通任务仍回到原会话。 */
export function taskWorkItem(run: TaskRun, items: WorkItem[]): WorkItem | undefined {
  if (run.documentJob || !run.sessionId) {
    const ref = taskRunDocumentRefs(run)[0]
    if (!ref) return undefined
    return items.find((item) => item.type === ref.type && item.id === ref.id) ?? {
      id: ref.id, type: ref.type, title: run.title, projectId: '', pinned: false, archived: false, updatedAt: run.updatedAt
    }
  }
  return items.find((item) => item.type === 'task' && item.id === run.sessionId) ?? {
    id: run.sessionId, type: 'task', title: run.title, projectId: '', pinned: false, archived: false, updatedAt: run.updatedAt
  }
}

/** 只替换占位名；用户填写的标题始终优先。 */
export function isPlaceholderTitle(title: string): boolean {
  return /^(?:新任务|新对话|未命名(?:任务|论文|翻译|译文|开题报告)?)?$/.test(title.trim())
}

export function contentTitle(text: string): string {
  return text.split(/\r?\n/).map((line) => line.replace(/^\s*(?:#{1,6}\s+|[-*>]\s+)/, '').trim()).find(Boolean)?.replace(/\s+/g, ' ').slice(0, 32) ?? ''
}

export function hasChatModel(cfg: AppConfig | null): boolean {
  return Boolean(cfg?.providers.some((p) => p.enabled && p.models.some((m) => m.enabled && (!m.kind || m.kind === 'chat'))))
}

/** 未命名旧稿也能在索引里区分；不写回正文，避免干扰编辑器的版本检查与自动保存。 */
export async function nameWorkItems(items: WorkItem[], api: Pick<Window['api'], 'openDoc' | 'openPaper'>): Promise<WorkItem[]> {
  return Promise.all(items.map(async (item) => {
    if (item.type === 'task' || !isPlaceholderTitle(item.title)) return item
    try {
      const doc = item.type === 'doc' ? await api.openDoc(item.id) : await api.openPaper(item.id)
      if (!doc) return item
      const text = 'text' in doc ? doc.text : doc.abstract || doc.sections.find((s) => s.content.trim())?.content || ''
      const title = contentTitle(text)
      return title ? { ...item, title } : item
    } catch {
      return item
    }
  }))
}

export function currentWorkItem(view: string, items: WorkItem[], docId: string, paperId: string): WorkItem | undefined {
  return items.find((item) => view === 'translate' ? item.type === 'doc' && item.id === docId : view === 'paper' && item.type === 'paper' && item.id === paperId)
}
