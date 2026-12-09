import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
// @ts-ignore -- Vite 的 ?url 导入，类型由构建处理
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.mjs?url'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

export interface PdfOcrProgress {
  page: number
  total: number
}

export interface PdfOcrResult {
  ok: boolean
  text: string
  error?: string
  pages: number
}

/**
 * 扫描件 PDF：没有文字层，只能先把每页画到 canvas，再交给系统 OCR。
 * 放在渲染进程做是因为这里才有真正的 canvas，主进程没有绘制能力。
 */
export async function ocrPdfByPages(
  path: string,
  onProgress: (p: PdfOcrProgress) => void
): Promise<PdfOcrResult> {
  const bin = await window.api.readBinary(path)
  if (!bin.ok || !bin.base64) {
    return { ok: false, text: '', error: bin.error || '读不到这个文件', pages: 0 }
  }
  const raw = atob(bin.base64)
  const data = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i)

  const task = pdfjs.getDocument({ data, useSystemFonts: false })
  const doc = await task.promise
  const total = doc.numPages
  const limit = Math.min(total, 60)
  const parts: string[] = []
  const failures: string[] = []

  try {
    for (let p = 1; p <= limit; p++) {
      const page = await doc.getPage(p)
      const viewport = page.getViewport({ scale: 2 })
      const canvas = document.createElement('canvas')
      canvas.width = Math.ceil(viewport.width)
      canvas.height = Math.ceil(viewport.height)
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('画布不可用')
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      await page.render({ canvasContext: ctx, viewport, canvas } as never).promise
      const res = await window.api.ocrImage(canvas.toDataURL('image/png'))
      if (res.ok) parts.push(res.text)
      else failures.push(`第 ${p} 页：${res.error ?? '识别失败'}`)
      page.cleanup()
      canvas.width = 0
      canvas.height = 0
      onProgress({ page: p, total: limit })
    }
  } finally {
    await task.destroy().catch(() => undefined)
  }

  return {
    ok: parts.length > 0,
    text: parts.join('\n\n'),
    pages: total,
    error: failures.length ? `${failures.slice(0, 3).join('；')}${total > limit ? `；只识别了前 ${limit} 页` : ''}` : undefined
  }
}
