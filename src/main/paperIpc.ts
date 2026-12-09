import { promises as fs } from 'fs'
import path from 'path'
import { confirmDocumentTasksForSaved } from './documentTasks'
import { taskStore } from './taskRuns'
import { importOutline } from './importText'
import { listTemplates, removeTemplate, saveTemplate } from './templates'
import {
  assemblePaper, checkPaper, deletePaper, listPapers, newPaperDoc, openOrCreate, parseBibtex,
  paperSources, patchPaper, readPaper, savePaper, savePaperDraft, readPaperDraft, clearPaperDraft,
  type PaperDoc, type PaperSource
} from './paper'
import { sectionNumbers } from '../shared/numbering'
import { registerPaperGenerationIpc } from './paperGenerationIpc'
import { registerPaperExportIpc } from './paperExportIpc'
import type { DocumentIpcDependencies } from './documentIpc'

export interface PaperIpcDependencies extends Pick<DocumentIpcDependencies,
  'ipc' | 'dialog' | 'getMainWindow' | 'send' | 'log' | 'dataDir' | 'documentsDir' | 'documentJobs'> {}

/** Paper storage, references, images and templates; generation/export register separately. */
export function registerPaperIpc(deps: PaperIpcDependencies): void {
  const { ipc, dialog, getMainWindow, send, log, dataDir } = deps
  registerPaperGenerationIpc(deps)
  registerPaperExportIpc(deps)

  ipc.handle('paper:list', async () => listPapers())

  ipc.handle('paper:open', async (_e, id?: string) => {
    const doc = await openOrCreate(id)
    log(`打开论文 ${doc.id} 节=${doc.sections.length} 文献=${doc.refs.length}`)
    return doc
  })

  ipc.handle('paper:new', async (_e, payload?: string | { title?: string; kind?: 'paper' | 'proposal' }) => {
    const title = typeof payload === 'string' ? payload : payload?.title
    const kind = typeof payload === 'object' && payload?.kind === 'proposal' ? 'proposal' : 'paper'
    const doc = await savePaper(newPaperDoc(String(title ?? '').trim() || (kind === 'proposal' ? '未命名开题报告' : '未命名论文'), kind))
    log(`新建${kind === 'proposal' ? '开题报告' : '论文'} ${doc.id}`)
    return doc
  })

  ipc.handle('paper:save', async (_e, doc: PaperDoc) => {
    const saved = await savePaper(doc)
    await clearPaperDraft(saved.id).catch(() => undefined)
    try {
      await confirmDocumentTasksForSaved({ type: 'paper', id: saved.id, document: saved, store: taskStore(), notify: (run) => send('tasks:changed', run) })
    } catch (error) {
      log(`论文已保存，任务产物登记失败：${String(error)}`)
    }
    return saved
  })

  /** 写作过程中的草稿：每 5 秒落一次，正文不会因为一次崩溃全丢 */
  ipc.handle('paper:draft', async (_e, doc: PaperDoc) => {
    if (!doc?.id) return false
    await savePaperDraft(doc).catch(() => undefined)
    return true
  })

  ipc.handle('paper:draftGet', async (_e, id: string) => readPaperDraft(String(id ?? '')))

  ipc.handle('paper:draftClear', async (_e, id: string) => {
    await clearPaperDraft(String(id ?? '')).catch(() => undefined)
    return true
  })

  /** 一次性迁移：把「当前序号」写进标题文本，之后编号就是普通文字 */
  ipc.handle('paper:numbersToTitles', async (_e, id: string) => {
    const doc = await readPaper(String(id ?? ''))
    if (!doc) return { ok: false, error: '论文不存在' }
    const seq = sectionNumbers(doc.sections)
    let changed = 0
    const sections = doc.sections.map((s) => {
      const num = seq.get(s.id)
      if (!num) return s
      if (new RegExp(`^\\s*${num.replace(/\./g, '\\.')}(\\s|\\.|、)`).test(s.title)) return s
      changed += 1
      return { ...s, title: `${num} ${s.title}` }
    })
    const next = await savePaper({ ...doc, sections, numbering: false })
    log(`序号写入标题：${changed} 节`)
    return { ok: true, doc: next, changed }
  })

  ipc.handle('paper:delete', async (_e, id: string) => deletePaper(id))

  ipc.handle(
    'paper:patch',
    async (_e, payload: { id: string; title?: string; projectId?: string; pinned?: boolean }) => {
      const doc = await patchPaper(String(payload?.id ?? ''), {
        title: payload.title,
        projectId: payload.projectId,
        pinned: payload.pinned
      })
      return doc
    }
  )

  ipc.handle('paper:check', async (_e, doc: PaperDoc) => await checkPaper(doc))

  // 写作现场旁的资料（v11 B-05）：这一节挂的证据逐条取出，界面用来做数字溯源与「打开来源」
  ipc.handle('paper:sources', async (_e, payload: { projectId?: string; sources?: PaperSource[] }) =>
    paperSources(payload?.projectId, payload?.sources)
  )

  ipc.handle('paper:importBib', async (_e, file?: string) => {
    let target = typeof file === 'string' && file.trim() ? file.trim() : ''
    if (!target) {
      const owner = getMainWindow()
      if (!owner) return { ok: false, error: '窗口不可用', refs: [] }
      const picked = await dialog.showOpenDialog(owner, {
        title: '导入 BibTeX',
        properties: ['openFile'],
        filters: [
          { name: 'BibTeX', extensions: ['bib', 'bibtex', 'txt'] },
          { name: '全部文件', extensions: ['*'] }
        ]
      })
      if (picked.canceled || !picked.filePaths[0]) return { ok: false, canceled: true, refs: [] }
      target = picked.filePaths[0]
    }
    try {
      const raw = await fs.readFile(target, 'utf8')
      const refs = parseBibtex(raw)
      log(`导入 BibTeX ${path.basename(target)} 条目=${refs.length}`)
      return { ok: true, refs, name: path.basename(target) }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      log(`导入 BibTeX 失败 ${msg}`)
      return { ok: false, error: msg, refs: [] }
    }
  })

  /** 论文插图：拷进数据目录，正文里只记绝对路径 */
  ipc.handle('paper:pickImage', async () => {
    const owner = getMainWindow()
    if (!owner) return { ok: false, error: '窗口还没准备好' }
    const picked = await dialog.showOpenDialog(owner, {
      title: '选择论文插图',
      properties: ['openFile'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif'] }]
    })
    if (picked.canceled || !picked.filePaths[0]) return { ok: false, canceled: true }
    const src = picked.filePaths[0]
    const dir = path.join(dataDir(), 'media', 'image')
    await fs.mkdir(dir, { recursive: true })
    const ext = path.extname(src).toLowerCase() || '.png'
    const base = path.basename(src, path.extname(src)).replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 40) || 'figure'
    const name = `${Date.now().toString(36)}-${base}${ext}`
    const dst = path.join(dir, name)
    await fs.copyFile(src, dst)
    // 正文只存相对路径：数据目录整体搬走/换机器，图片不会断
    return { ok: true, path: `images/${name}` }
  })

  /** assemble 阶段：纯拼接，不调模型（v9 §4.1） */
  ipc.handle('paper:assemble', async (_e, doc: PaperDoc) => {
    try {
      return { ok: true, markdown: assemblePaper(doc) }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), markdown: '' }
    }
  })

  // ---------- 模板 ----------
  ipc.handle('templates:list', async () => listTemplates())

  ipc.handle('templates:save', async (_e, tpl: unknown) => {
    const saved = await saveTemplate(tpl as never)
    log(`保存模板 ${saved?.name ?? '失败'}`)
    return saved
  })

  ipc.handle('templates:remove', async (_e, id: string) => removeTemplate(String(id ?? '')))

  /** 从 docx / md / tex 导入章节结构 */
  ipc.handle('paper:importOutline', async () => {
    const owner = getMainWindow()
    if (!owner) return { ok: false, items: [], error: '窗口不可用' }
    const picked = await dialog.showOpenDialog(owner, {
      title: '从文档导入章节结构',
      properties: ['openFile'],
      filters: [
        { name: 'Word / Markdown / LaTeX', extensions: ['docx', 'md', 'markdown', 'tex', 'txt'] },
        { name: '全部文件', extensions: ['*'] }
      ]
    })
    if (picked.canceled || !picked.filePaths[0]) return { ok: false, canceled: true, items: [] }
    const file = picked.filePaths[0]
    try {
      const res = await importOutline(file)
      log(`导入章节结构 ${res.name} 共 ${res.items.length} 节`)
      return { ok: true, name: res.name, items: res.items }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      log(`导入章节结构失败 ${msg}`)
      return { ok: false, items: [], error: msg }
    }
  })
}
