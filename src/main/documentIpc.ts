import type { BrowserWindow, Dialog, IpcMain } from 'electron'
import { confirmDocumentTaskSaved } from './documentTasks'
import { taskStore } from './taskRuns'
import { readDoc, saveDoc } from './translateDocs'
import { newPaperDoc, readPaper, savePaper } from './paper'
import { registerPaperIpc } from './paperIpc'
import { registerTranslationIpc } from './translationIpc'
import { DocumentJobs } from './documentJobs'
import path from 'node:path'

export interface DocumentIpcDependencies {
  ipc: Pick<IpcMain, 'handle'>
  dialog: Pick<Dialog, 'showOpenDialog' | 'showSaveDialog'>
  getMainWindow: () => BrowserWindow | null
  send: (channel: string, payload: unknown) => void
  log: (line: string) => void
  allowRead: (file: string) => string
  isReadAllowed: (absolutePath: string) => boolean
  dataDir: () => string
  documentsDir: () => string
  documentJobs?: DocumentJobs
}

export interface CreateDocumentItemInput {
  type: 'doc' | 'paper'
  title: string
  projectId: string
  kind: 'paper' | 'proposal'
}

/** Create a paper or translation document with its project ownership in one write. */
export async function createDocumentItem(
  input: CreateDocumentItemInput,
  log: (line: string) => void
): Promise<{ id: string }> {
  if (input.type === 'doc') {
    const doc = await saveDoc({ name: input.title || '未命名翻译', projectId: input.projectId, text: '', out: [] })
    log(`新建译文 ${doc.id} projectId=${input.projectId || '-'}`)
    return { id: doc.id }
  }
  const doc = newPaperDoc(
    input.title || (input.kind === 'proposal' ? '未命名开题报告' : '未命名论文'),
    input.kind
  )
  doc.projectId = input.projectId
  const saved = await savePaper(doc)
  log(`新建${input.kind === 'proposal' ? '开题报告' : '论文'} ${saved.id} projectId=${input.projectId || '-'}`)
  return { id: saved.id }
}

/** Compose document domains; each registration owns its own handlers and running jobs. */
export function registerDocumentIpc(deps: DocumentIpcDependencies): DocumentJobs {
  const jobs = deps.documentJobs ?? new DocumentJobs(path.join(deps.dataDir(), 'jobs', 'documents'), (job) => deps.send('documentJobs:changed', job))
  const domains = { ...deps, documentJobs: jobs }
  registerTranslationIpc(domains)
  registerPaperIpc(domains)
  const { ipc, send } = deps
  ipc.handle('documentJobs:list', async (_event, target: { type: 'paper' | 'doc'; id: string }) => {
    if (!target || !['paper', 'doc'].includes(target.type) || typeof target.id !== 'string' || target.id.length > 200) throw new Error('文稿任务目标无效')
    return jobs.list(target)
  })
  ipc.handle('documentJobs:cancel', async (_event, jobId: string) => jobs.cancel(String(jobId)))
  ipc.handle('tasks:documentSaved', async (_e, id: string) => confirmDocumentTaskSaved({
    taskRunId: String(id ?? ''),
    store: taskStore(),
    notify: (run) => send('tasks:changed', run),
    readDocument: (type, docId) => type === 'paper' ? readPaper(docId) : readDoc(docId)
  }))
  return jobs
}
