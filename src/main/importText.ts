import { promises as fs } from 'fs'
import path from 'path'

export interface ImportResult {
  name: string
  text: string
  pages?: number
  warn?: string
  /** 没有文字层，需要走 OCR */
  needsOcr?: boolean
  /** 源文件绝对路径，供渲染进程栅格化或再次识别 */
  path?: string
}

const TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.tex', '.csv', '.json', '.log', '.html', '.htm'])
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.bmp', '.webp', '.tif', '.tiff'])

export interface OutlineItem {
  title: string
  level: number
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
}

function cleanTexTitle(raw: string): string {
  return raw
    .replace(/\\[a-zA-Z]+\*?(\[[^\]]*\])?/g, '')
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 从 Markdown / LaTeX / Word 里抽章节树：导入模板与「按现有稿子重建结构」共用 */
export async function importOutline(file: string): Promise<{ name: string; items: OutlineItem[] }> {
  const ext = path.extname(file).toLowerCase()
  const name = path.basename(file)
  const items: OutlineItem[] = []
  const push = (title: string, level: number): void => {
    const t = title.trim()
    if (t && items.length < 40) items.push({ title: t.slice(0, 80), level: Math.min(3, Math.max(1, level)) })
  }

  if (ext === '.md' || ext === '.markdown' || ext === '.txt') {
    const text = await fs.readFile(file, 'utf8')
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/)
      if (m) push(m[2], m[1].length)
    }
  } else if (ext === '.tex') {
    const text = await fs.readFile(file, 'utf8')
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/\\(section|subsection|subsubsection|chapter)\*?\{([^}]*)\}/)
      if (!m) continue
      const level = m[1] === 'chapter' || m[1] === 'section' ? 1 : m[1] === 'subsection' ? 2 : 3
      push(cleanTexTitle(m[2]), level)
    }
  } else if (ext === '.docx') {
    const mammoth = await import('mammoth')
    const buffer = await fs.readFile(file)
    const out = await mammoth.convertToHtml({ buffer })
    const re = /<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi
    let m: RegExpExecArray | null
    while ((m = re.exec(out.value))) {
      push(stripTags(m[2]), Number(m[1]))
    }
  } else {
    throw new Error('只能从 .docx / .md / .tex 导入结构；PDF 请先转成 Word')
  }

  return { name, items }
}

/** PDF 抽出来的是一行行视觉文本，这里把折行拼回段落 */
function rebuildParagraphs(lines: string[]): string {
  const paras: string[] = []
  let buf = ''
  const enders = /[.。!！?？:：;；"”』】]$/
  for (const raw of lines) {
    const line = raw.replace(/\s+/g, ' ').trim()
    if (!line) {
      if (buf) {
        paras.push(buf.trim())
        buf = ''
      }
      continue
    }
    buf = buf ? `${buf} ${line}` : line
    const looksLikeHeading = line.length < 34 && !enders.test(line)
    if (enders.test(line) || looksLikeHeading) {
      paras.push(buf.trim())
      buf = ''
    }
  }
  if (buf.trim()) paras.push(buf.trim())
  return paras.join('\n\n')
}

async function readPdf(file: string): Promise<{ text: string; pages: number }> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const data = new Uint8Array(await fs.readFile(file))
  const task = pdfjs.getDocument({
    data,
    useWorkerFetch: false,
    useSystemFonts: false
  })
  const doc = await task.promise

  const lines: string[] = []
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p)
    const content = await page.getTextContent()
    let line = ''
    for (const item of content.items as Array<{ str?: string; hasEOL?: boolean }>) {
      if (typeof item.str !== 'string') continue
      line += item.str
      if (item.hasEOL) {
        lines.push(line)
        line = ''
      }
    }
    if (line.trim()) lines.push(line)
    lines.push('')
  }
  const pages = doc.numPages
  await task.destroy()
  return { text: rebuildParagraphs(lines), pages }
}

async function readDocx(file: string): Promise<string> {
  const mammoth = await import('mammoth')
  const buffer = await fs.readFile(file)
  const out = await mammoth.extractRawText({ buffer })
  return out.value
    .split('\n')
    .map((s) => s.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 统一入口：按扩展名抽取正文 */
export async function extractText(file: string): Promise<ImportResult> {
  const ext = path.extname(file).toLowerCase()
  const name = path.basename(file)

  if (TEXT_EXT.has(ext)) {
    const text = await fs.readFile(file, 'utf8')
    return { name, text, path: file }
  }

  if (ext === '.pdf') {
    const { text, pages } = await readPdf(file)
    const empty = text.replace(/\s/g, '').length < 40
    return {
      name,
      text,
      pages,
      path: file,
      needsOcr: empty,
      warn: empty ? '这份 PDF 几乎没有可抽取的文字，像是扫描件，可以用系统 OCR 识别成文字。' : undefined
    }
  }

  if (IMAGE_EXT.has(ext)) {
    return { name, text: '', path: file, needsOcr: true, warn: '这是一张图片，可以用系统 OCR 识别成文字。' }
  }

  if (ext === '.docx') {
    const text = await readDocx(file)
    return { name, text, path: file, warn: text ? undefined : '这个 docx 里没有抽到正文。' }
  }

  if (ext === '.doc') {
    throw new Error('旧版 .doc 无法直接解析，请在 Word/WPS 里另存为 .docx 或导出 PDF')
  }

  throw new Error(`不支持的文件类型：${ext || '未知'}`)
}
