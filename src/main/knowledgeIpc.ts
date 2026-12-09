import type { BrowserWindow, Dialog, IpcMain } from 'electron'
import { promises as fs } from 'fs'
import { randomUUID } from 'crypto'
import path from 'path'
import { dataDir, ensureDataDir, llmFor, loadConfig } from './config'
import { type GlossaryItem, suggestGlossary } from '../engine/translate'
import { deleteLib, listLibs, parseGlossaryFile, saveLib, type GlossaryLib } from './glossaryLibs'
import { listSnippets, removeSnippet, saveSnippet, type Snippet } from './snippets'
import { bookRef, importBooks, listBooks, readBookChunk, removeBook, searchBooks } from './library'

export interface KnowledgeIpcDependencies {
  ipc: Pick<IpcMain, 'handle'>
  dialog: Pick<Dialog, 'showOpenDialog'>
  getMainWindow: () => BrowserWindow | null
  send: (channel: string, payload: unknown) => void
  log: (line: string) => void
}

/** Owns glossary persistence/import/extraction, shared snippets and local library access. */
export function registerKnowledgeIpc(deps: KnowledgeIpcDependencies): void {
  const { ipc, dialog, getMainWindow, send, log } = deps
  let gsAbort: AbortController | null = null
  // ---------- 翻译工作台 ----------
  const glossaryPath = (): string => path.join(dataDir(), 'glossary.json')

  const readGlossary = async (): Promise<GlossaryItem[]> => {
    try {
      const raw = await fs.readFile(glossaryPath(), 'utf8')
      const arr = JSON.parse(raw)
      return Array.isArray(arr) ? (arr as GlossaryItem[]) : []
    } catch {
      return []
    }
  }

  ipc.handle('glossary:get', async (): Promise<GlossaryItem[]> => readGlossary())

  // ---------- 项目术语（三层里的最高层） ----------
  const projGlossPath = (): string => path.join(dataDir(), 'glossary-projects.json')

  const readProjGloss = async (): Promise<Record<string, GlossaryItem[]>> => {
    try {
      const raw = await fs.readFile(projGlossPath(), 'utf8')
      const obj = JSON.parse(raw)
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? (obj as Record<string, GlossaryItem[]>) : {}
    } catch {
      return {}
    }
  }

  ipc.handle('glossary:project:get', async (_e, projectId: string): Promise<GlossaryItem[]> => {
    const all = await readProjGloss()
    const list = all[String(projectId ?? '')]
    return Array.isArray(list) ? list : []
  })

  ipc.handle(
    'glossary:project:save',
    async (_e, payload: { projectId: string; items: GlossaryItem[] }): Promise<GlossaryItem[]> => {
      await ensureDataDir()
      const pid = String(payload?.projectId ?? '').trim()
      const clean = (Array.isArray(payload?.items) ? payload.items : [])
        .map((g) => ({ src: String(g?.src ?? '').trim(), dst: String(g?.dst ?? '').trim() }))
        .filter((g) => g.src && g.dst)
      const all = await readProjGloss()
      if (pid) all[pid] = clean
      await fs.writeFile(projGlossPath(), JSON.stringify(all, null, 2), 'utf8')
      return clean
    }
  )

  // ---------- 素材（snippet）：任务 / 译文 / 论文的公共连接件 ----------
  ipc.handle('snippet:list', async (_e, projectId?: string) => listSnippets(projectId ? String(projectId) : undefined))

  ipc.handle('snippet:save', async (_e, input: Partial<Snippet>) => {
    try {
      const item = await saveSnippet(input)
      log(`存素材 ${item.kind} ${item.text.slice(0, 24)}…`)
      return { ok: true, item }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      log(`存素材失败 ${msg}`)
      return { ok: false, error: msg }
    }
  })

  ipc.handle('snippet:remove', async (_e, id: string) => removeSnippet(String(id)))

  // ---------- 术语库（库文件 + 分类 + 独立开关） ----------
  ipc.handle('glossary:libs', async (_e, projectId?: string) => listLibs(projectId))

  ipc.handle('glossary:lib:save', async (_e, lib: GlossaryLib) => saveLib(lib))

  ipc.handle('glossary:lib:delete', async (_e, payload: { id: string; projectId?: string }) =>
    deleteLib(String(payload?.id ?? ''), payload?.projectId)
  )

  const importLibFromFile = async (file: string): Promise<{ ok: boolean; error?: string; lib?: GlossaryLib; libs?: GlossaryLib[] }> => {
    try {
      const entries = await parseGlossaryFile(file, file)
      if (!entries.length) return { ok: false, error: '没解析出术语对：需要两列（原文、译文）或 TBX/TMX 的双语条目' }
      const base = path.basename(file).replace(/\.[^.]+$/, '')
      const existing = await listLibs()
      let name = base
      let n = 2
      while (existing.some((l) => l.source === 'imported' && l.name === name)) name = `${base} (${n++})`
      const lib: GlossaryLib = {
        id: randomUUID(),
        name,
        category: '导入',
        enabled: true,
        entries,
        source: 'imported',
        origin: path.basename(file),
        updatedAt: Date.now()
      }
      const libs = await saveLib(lib)
      log(`导入术语库 ${base}：${entries.length} 条`)
      return { ok: true, lib, libs }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      log(`导入术语库失败 ${msg}`)
      return { ok: false, error: msg }
    }
  }

  ipc.handle('glossary:lib:import', async (_e, projectId?: string) => {
    const pick = await dialog.showOpenDialog(getMainWindow()!, {
      title: '导入术语库文件',
      properties: ['openFile'],
      filters: [
        { name: '术语库文件', extensions: ['tbx', 'tmx', 'csv', 'tsv', 'xlsx', 'xls', 'json', 'txt'] },
        { name: '全部文件', extensions: ['*'] }
      ]
    })
    if (pick.canceled || !pick.filePaths[0]) return { ok: false, canceled: true }
    const res = await importLibFromFile(pick.filePaths[0])
    void projectId
    return res
  })

  // 供拖拽/外部调用：直接给路径导入
  ipc.handle('glossary:lib:importPath', async (_e, payload: { file: string }) =>
    importLibFromFile(String(payload?.file ?? ''))
  )

  ipc.handle('glossary:save', async (_e, items: GlossaryItem[]) => {
    await ensureDataDir()
    const clean = (Array.isArray(items) ? items : [])
      .map((g) => ({ src: String(g?.src ?? '').trim(), dst: String(g?.dst ?? '').trim() }))
      .filter((g) => g.src && g.dst)
    await fs.writeFile(glossaryPath(), JSON.stringify(clean, null, 2), 'utf8')
    return clean
  })

  ipc.handle('glossary:suggest', async (_e, req: { text: string; target: string }) => {
    const cfg = await loadConfig()
    const text = String(req?.text ?? '')
    const target = String(req?.target ?? '').trim() || '中文'
    const existing = await readGlossary()
    const started = Date.now()
    const controller = new AbortController()
    gsAbort?.abort()
    gsAbort = controller
    try {
      const items = await suggestGlossary(
        llmFor(cfg, cfg.defaults.translate),
        text,
        target,
        existing,
        controller.signal,
        (done, total) => send('glossary:progress', { done, total })
      )
      log(`抽取术语 ${items.length} 条 → ${target} ${Date.now() - started}ms`)
      return { ok: true, items, ms: Date.now() - started }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      log(`抽取术语失败 ${msg}`)
      return { ok: false, items: [], error: msg }
    }
  })

  ipc.handle('file:pickText', async () => {
    if (!getMainWindow()) return null
    const picked = await dialog.showOpenDialog(getMainWindow()!, {
      title: '选择要交给助手的文件',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '文本类文件', extensions: ['txt', 'md', 'markdown', 'tex', 'bib', 'csv', 'json', 'html', 'htm', 'log'] },
        { name: '全部文件', extensions: ['*'] }
      ]
    })
    if (picked.canceled) return null
    return picked.filePaths
  })

  // ---------- 本地书架：导入 PDF/DOCX/TXT，检索后按段引用 ----------
  ipc.handle('library:list', async () => listBooks())
  ipc.handle('library:import', async () => {
    if (!getMainWindow()) return { ok: false, added: [], errors: ['窗口不可用'] }
    const picked = await dialog.showOpenDialog(getMainWindow()!, {
      title: '把书籍/论文加入本地书架',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '书籍与论文', extensions: ['pdf', 'docx', 'txt', 'md', 'markdown', 'tex'] },
        { name: '全部文件', extensions: ['*'] }
      ]
    })
    if (picked.canceled || picked.filePaths.length === 0) return { ok: false, added: [], errors: [], canceled: true }
    const res = await importBooks(picked.filePaths)
    log(`书架导入 ${res.added.length} 本，失败 ${res.errors.length}`)
    return res
  })
  ipc.handle('library:importPaths', async (_e, files: string[]) => {
    const list = Array.isArray(files) ? files.map((f) => String(f ?? '')).filter(Boolean) : []
    return list.length ? importBooks(list) : { ok: false, added: [], errors: ['没有文件'] }
  })
  ipc.handle('library:search', async (_e, payload: { query: string; bookId?: string; limit?: number }) =>    searchBooks(String(payload?.query ?? ''), String(payload?.bookId ?? ''), Number(payload?.limit) || 30)
  )
  ipc.handle('library:read', async (_e, payload: { id: string; index?: number; count?: number }) =>
    readBookChunk(String(payload?.id ?? ''), Number(payload?.index) || 0, Number(payload?.count) || 8)
  )
  ipc.handle('library:remove', async (_e, id: string) => removeBook(String(id ?? '')))
  ipc.handle('library:ref', async (_e, id: string) => {
    const meta = (await listBooks()).find((b) => b.id === id)
    return meta ? bookRef(meta) : null
  })

}
