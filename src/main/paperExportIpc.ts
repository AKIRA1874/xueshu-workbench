import { BrowserWindow } from 'electron'
import { promises as fs } from 'fs'
import path from 'path'
import {
  formatMeta, paperToDocx, paperToHtml, paperToPreviewHtml,
  type ExportFormat, type ExportScope, type RefStyle
} from './exportPaper'
import { findTemplate } from './templates'
import { paperToBib, paperToLatex, paperToMarkdown, safeFileName, type ExportStyle, type PaperDoc } from './paper'
import type { DocumentIpcDependencies } from './documentIpc'

export interface PaperExportIpcDependencies extends Pick<DocumentIpcDependencies,
  'ipc' | 'dialog' | 'getMainWindow' | 'log' | 'dataDir' | 'documentsDir'> {}

/** Preview and all paper export routes share the same style merge and file writer. */
export function registerPaperExportIpc(deps: PaperExportIpcDependencies): void {
  const { ipc, dialog, getMainWindow, log, dataDir, documentsDir } = deps
  /** 请求里的引用样式只认这五种，其余回落到 GB/T */
  function refStyleOf(raw: unknown): RefStyle {
    return raw === 'apa' || raw === 'mla' || raw === 'chicago' || raw === 'ieee' ? raw : 'gbt'
  }

  /** 文档级版式覆盖模板：只覆盖用户真正改过的字段 */
  function mergeDocStyle(
    base: { fontSizePt: number; lineHeight: number; marginMm: number; fontFamily?: string } | undefined,
    doc: PaperDoc
  ): { fontSizePt: number; lineHeight: number; marginMm: number; fontFamily?: string } {
    return {
      fontSizePt: doc.style?.fontSizePt ?? base?.fontSizePt ?? 12,
      lineHeight: doc.style?.lineHeight ?? base?.lineHeight ?? 1.75,
      marginMm: doc.style?.marginMm ?? base?.marginMm ?? 22,
      fontFamily: doc.style?.fontFamily ?? base?.fontFamily
    }
  }

  /** 把论文按指定格式写到磁盘：md / docx / pdf / tex+bib / bib */
  async function writePaper(
    doc: PaperDoc,
    format: ExportFormat,
    style: RefStyle,
    scope: ExportScope,
    file: string
  ): Promise<{ ok: boolean; path?: string; extra?: string; error?: string }> {
    try {
      await fs.mkdir(path.dirname(file), { recursive: true })
      if (format === 'tex') {
        const bibBase = path.basename(file, '.tex')
        await fs.writeFile(file, paperToLatex(doc, bibBase), 'utf8')
        const bibPath = path.join(path.dirname(file), `${bibBase}.bib`)
        await fs.writeFile(bibPath, paperToBib(doc), 'utf8')
        return { ok: true, path: file, extra: bibPath }
      }
      if (format === 'bib') {
        await fs.writeFile(file, paperToBib(doc), 'utf8')
        return { ok: true, path: file }
      }
      if (format === 'docx') {
        const tpl = await findTemplate(doc.templateId)
        await fs.writeFile(file, await paperToDocx(doc, style, scope, mergeDocStyle(tpl?.style, doc)))
        return { ok: true, path: file }
      }
      if (format === 'pdf') {
        const tpl = await findTemplate(doc.templateId)
        const pdf = await htmlToPdf(paperToHtml(doc, style, scope, mergeDocStyle(tpl?.style, doc)))
        await fs.writeFile(file, pdf)
        return { ok: true, path: file }
      }
      await fs.writeFile(file, paperToMarkdown(doc, style, scope), 'utf8')
      return { ok: true, path: file }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      log(`写文件失败 ${file}: ${msg}`)
      return { ok: false, error: msg }
    }
  }

  /** 用离屏窗口打印 PDF：中文靠系统字体，排版与导出的 HTML 一致 */
  async function htmlToPdf(html: string): Promise<Buffer> {
    const tmp = path.join(dataDir(), 'runtime', `export-${Date.now()}.html`)
    await fs.writeFile(tmp, html, 'utf8')
    const win = new BrowserWindow({ show: false, backgroundColor: '#ffffff' })
    try {
      await win.loadFile(tmp)
      return await win.webContents.printToPDF({
        printBackground: true,
        pageSize: 'A4',
        margins: { top: 0.8, bottom: 0.8, left: 0.75, right: 0.75 }
      })
    } finally {
      win.destroy()
      void fs.rm(tmp, { force: true })
    }
  }

  /** A4 预览：与导出的 PDF 共用同一份 HTML */
  ipc.handle(
    'paper:previewHtml',
    async (_e, payload: { doc: PaperDoc; style?: RefStyle; scope?: ExportScope }) => {
      const doc = payload?.doc
      if (!doc) return ''
      const tpl = await findTemplate(doc.templateId)
      const style: RefStyle = refStyleOf(payload?.style)
      const scope: ExportScope = payload?.scope === 'body' || payload?.scope === 'refs' ? payload.scope : 'full'
      return paperToPreviewHtml(doc, style, scope, mergeDocStyle(tpl?.style, doc))
    }
  )

  ipc.handle(
    'paper:export',
    async (
      _e,
      payload: { doc: PaperDoc; style: ExportStyle; format?: ExportFormat; scope?: ExportScope }
    ) => {
      const owner = getMainWindow()
      if (!owner) return { ok: false, error: '窗口不可用' }
      const doc = payload?.doc
      if (!doc) return { ok: false, error: '没有内容可导出' }
      const format: ExportFormat =
        payload?.format ?? (payload?.style === 'latex' ? 'tex' : payload?.style === 'bib' ? 'bib' : 'md')
      const refStyle: RefStyle = refStyleOf(payload?.style)
      const scope: ExportScope = payload?.scope === 'body' || payload?.scope === 'refs' ? payload.scope : 'full'
      const meta = formatMeta(format)
      const base = safeFileName(doc.title)
      const tag =
        format === 'md' || format === 'docx' || format === 'pdf'
          ? { gbt: 'GB-T7714', apa: 'APA', mla: 'MLA', chicago: 'Chicago', ieee: 'IEEE' }[refStyle]
          : ''
      const picked = await dialog.showSaveDialog(owner, {
        title: '导出论文',
        defaultPath: path.join(documentsDir(), `${base}${tag ? `-${tag}` : ''}.${meta.ext}`),
        filters: [{ name: meta.label, extensions: [meta.ext] }]
      })
      if (picked.canceled || !picked.filePath) return { ok: false, canceled: true }
      const res = await writePaper(doc, format, refStyle, scope, picked.filePath)
      log(`导出 ${meta.label}${res.ok ? ` ${picked.filePath}` : ` 失败 ${res.error ?? ''}`}`)
      return res
    }
  )

  // 供自动化验证：不进对话框，直接把导出结果写到指定路径
  ipc.handle(
    'paper:exportTo',
    async (
      _e,
      payload: { doc: PaperDoc; style: ExportStyle; path: string; format?: ExportFormat; scope?: ExportScope }
    ) => {
      const format: ExportFormat =
        payload?.format ?? (payload?.style === 'latex' ? 'tex' : payload?.style === 'bib' ? 'bib' : 'md')
      const refStyle: RefStyle = refStyleOf(payload?.style)
      const scope: ExportScope = payload?.scope === 'body' || payload?.scope === 'refs' ? payload.scope : 'full'
      return writePaper(payload.doc, format, refStyle, scope, payload.path)
    }
  )
}
