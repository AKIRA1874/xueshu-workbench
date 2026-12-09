import path from 'node:path'
import { promises as fs } from 'node:fs'
import type { TranslationExportPayload } from '../shared/types'
import { translationToDocx } from './translateExport'

export interface TranslationExportResult {
  ok: boolean
  path?: string
  error?: string
}

export interface TranslationExportDependencies {
  documentsDir: string
  chooseFile: (options: {
    title: string
    defaultPath: string
    filters: { name: string; extensions: string[] }[]
  }) => Promise<{ canceled: boolean; filePath?: string }>
  writeFile?: (file: string, content: Buffer | string) => Promise<void>
}

/** 导出只接收段落快照；弹窗、文件写入可替换，便于验证真正的交付内容。 */
export async function exportTranslation(payload: TranslationExportPayload, deps: TranslationExportDependencies): Promise<TranslationExportResult> {
  try {
    if (!payload || typeof payload !== 'object') throw new Error('缺少导出内容')
    const docx = 'format' in payload && payload.format === 'docx'
    let content: Buffer | string
    let title: string
    let extension: string
    if (docx) {
      if (!Array.isArray(payload.segments) || !Array.isArray(payload.out)) throw new Error('译文段落格式不正确')
      if (payload.mode !== 'mono' && payload.mode !== 'dual') throw new Error('请选择单语或双语对照')
      if (![...payload.segments, ...payload.out].every((part) => typeof part === 'string')) throw new Error('译文段落必须是文本')
      content = translationToDocx(payload, payload.mode)
      title = payload.mode === 'dual' ? '导出双语对照 Word' : '导出译文 Word'
      extension = 'docx'
    } else {
      if (!('markdown' in payload) || typeof payload.markdown !== 'string') throw new Error('缺少导出文本')
      content = payload.markdown
      title = '导出翻译'
      extension = path.extname(payload.name ?? '').toLowerCase() === '.txt' ? 'txt' : 'md'
    }
    const base = path.basename(String(payload.name || (docx && payload.mode === 'dual' ? '双语对照' : '译文')))
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .replace(/\.(?:md|txt|docx)$/i, '') || '译文'
    const picked = await deps.chooseFile({
      title,
      defaultPath: path.join(deps.documentsDir, `${base}.${extension}`),
      filters: [{ name: docx ? 'Word' : extension === 'txt' ? '文本' : 'Markdown', extensions: [extension] }]
    })
    if (picked.canceled || !picked.filePath) return { ok: false }
    const write = deps.writeFile ?? (async (file, data) => { await fs.writeFile(file, data) })
    await write(picked.filePath, content)
    return { ok: true, path: picked.filePath }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
