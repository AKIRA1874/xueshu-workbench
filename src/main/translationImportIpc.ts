import { promises as fs } from 'fs'
import path from 'path'
import { llmFor, loadConfig, resolveRef } from './config'
import { extractText } from './importText'
import { ocrBase64, ocrImageFile } from './ocr'
import { visionOcrBase64, visionOcrFile } from '../pi/vision'
import type { DocumentIpcDependencies } from './documentIpc'

export interface TranslationImportIpcDependencies extends Pick<DocumentIpcDependencies,
  'ipc' | 'dialog' | 'getMainWindow' | 'log' | 'allowRead' | 'isReadAllowed'> {}

/** Only imported files may be read again for PDF rasterization and OCR. */
export function registerTranslationImportIpc(deps: TranslationImportIpcDependencies): void {
  const { ipc, dialog, getMainWindow, log, allowRead, isReadAllowed } = deps
  ipc.handle('translate:import', async () => {
    const owner = getMainWindow()
    if (!owner) return null
    const picked = await dialog.showOpenDialog(owner, {
      title: '导入原文',
      properties: ['openFile'],
      filters: [
        { name: '论文、文本与扫描件', extensions: ['pdf', 'docx', 'txt', 'md', 'markdown', 'tex', 'csv', 'png', 'jpg', 'jpeg', 'bmp', 'webp', 'tif', 'tiff'] },
        { name: '全部文件', extensions: ['*'] }
      ]
    })
    if (picked.canceled || !picked.filePaths[0]) return null
    const file = picked.filePaths[0]
    try {
      allowRead(file)
      const result = await extractText(file)
      log(`导入 ${result.name} 页数=${result.pages ?? '-'} 字数=${result.text.length}${result.needsOcr ? ' 需要OCR' : ''}`)
      return result
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      log(`导入失败 ${path.basename(file)}: ${msg}`)
      return { name: path.basename(file), text: '', error: msg }
    }
  })

  ipc.handle('translate:importPath', async (_e, file: string) => {
    try {
      allowRead(String(file))
      const result = await extractText(String(file))
      log(`导入(路径) ${result.name} 页数=${result.pages ?? '-'} 字数=${result.text.length}${result.needsOcr ? ' 需要OCR' : ''}`)
      return result
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      log(`导入(路径)失败 ${file}: ${msg}`)
      return { name: file, text: '', error: msg }
    }
  })

  // ---------- 扫描件识别 ----------
  ipc.handle('file:readBinary', async (_e, file: string) => {
    const abs = path.resolve(String(file ?? ''))
    if (!isReadAllowed(abs)) return { ok: false, error: '这个文件不在本次导入的范围内' }
    try {
      const buf = await fs.readFile(abs)
      return { ok: true, base64: buf.toString('base64'), size: buf.length }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipc.handle('ocr:file', async (_e, file: string) => {
    const abs = path.resolve(String(file ?? ''))
    if (!isReadAllowed(abs)) return { ok: false, text: '', error: '这个文件不在本次导入的范围内' }
    const started = Date.now()
    let res = await ocrImageFile(abs)
    if (!res.ok) {
      const cfg = await loadConfig()
      const vhit = resolveRef(cfg, cfg.defaults.vision)
      if (vhit?.model.vision) {
        const vcfg = llmFor(cfg, cfg.defaults.vision)
        const v = await visionOcrFile(vcfg, abs)
        if (v.ok) {
          log(`OCR 单图 ${path.basename(abs)} 本地失败，视觉模型兜底成功 ${Date.now() - started}ms`)
          res = v
        } else {
          log(`OCR 单图 ${path.basename(abs)} 视觉兜底也失败：${v.error}`)
        }
      }
    }
    log(`OCR 单图 ${path.basename(abs)} ${Date.now() - started}ms ${res.ok ? res.text.length + '字' : res.error}`)
    return res
  })

  ipc.handle('ocr:image', async (_e, base64: string) => {
    let res = await ocrBase64(String(base64 ?? ''))
    if (!res.ok) {
      const cfg = await loadConfig()
      const vhit = resolveRef(cfg, cfg.defaults.vision)
      if (vhit?.model.vision) {
        const vcfg = llmFor(cfg, cfg.defaults.vision)
        const v = await visionOcrBase64(vcfg, String(base64 ?? ''))
        if (v.ok) {
          log('OCR 一页本地失败，视觉模型兜底成功')
          res = v
        } else {
          log(`OCR 一页视觉兜底失败 ${v.error}`)
        }
      }
    }
    if (!res.ok) log(`OCR 一页失败 ${res.error}`)
    return res
  })
}
