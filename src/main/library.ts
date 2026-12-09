import { promises as fs } from 'fs'
import path from 'path'
import { createHash } from 'crypto'
import { dataDir } from './config'
import { readJsonRecover, writeJsonAtomic } from './atomic'
import { extractText } from './importText'

export interface BookMeta {
  id: string
  title: string
  /** 原始文件位置，只用于显示；不复制原文件，避免占空间 */
  path: string
  ext: string
  chars: number
  pages?: number
  addedAt: number
  /** 抽不出文字（扫描版 PDF）时提示走 OCR */
  needsOcr?: boolean
}

export interface BookHit {
  bookId: string
  title: string
  /** 段号，从 0 开始 */
  index: number
  text: string
}

function root(): string {
  return path.join(dataDir(), 'library')
}

function indexPath(): string {
  return path.join(root(), 'index.json')
}

function textPath(id: string): string {
  return path.join(root(), `${String(id).replace(/[^a-zA-Z0-9_-]/g, '')}.txt`)
}

function bookId(file: string, stamp: number): string {
  return `bk-${createHash('sha1').update(`${file}|${stamp}`).digest('hex').slice(0, 10)}`
}

export async function listBooks(): Promise<BookMeta[]> {
  const { data } = await readJsonRecover<BookMeta[]>(indexPath())
  return Array.isArray(data) ? data.sort((a, b) => b.addedAt - a.addedAt) : []
}

async function saveIndex(list: BookMeta[]): Promise<void> {
  await fs.mkdir(root(), { recursive: true })
  await writeJsonAtomic(indexPath(), list, { bak: true })
}

/** 导入本地书籍/论文 PDF：抽全文落到 data/library，之后可搜索、按段引用 */
export async function importBooks(files: string[]): Promise<{ ok: boolean; added: BookMeta[]; errors: string[] }> {
  const list = await listBooks()
  const added: BookMeta[] = []
  const errors: string[] = []
  for (const file of files) {
    try {
      const res = await extractText(file)
      const text = String(res.text ?? '').replace(/\r\n/g, '\n').trim()
      if (text.replace(/\s/g, '').length < 20) {
        errors.push(`${path.basename(file)}：没有抽到可用正文${res.needsOcr ? '（扫描版，需先 OCR）' : ''}`)
        continue
      }
      const id = bookId(file, Date.now())
      await fs.mkdir(root(), { recursive: true })
      await fs.writeFile(textPath(id), text, 'utf8')
      const meta: BookMeta = {
        id,
        title: path.basename(file, path.extname(file)),
        path: file,
        ext: path.extname(file).toLowerCase(),
        chars: text.replace(/\s/g, '').length,
        pages: res.pages,
        addedAt: Date.now(),
        needsOcr: res.needsOcr
      }
      list.push(meta)
      added.push(meta)
    } catch (err) {
      errors.push(`${path.basename(file)}：${err instanceof Error ? err.message : String(err)}`)
    }
  }
  await saveIndex(list)
  return { ok: added.length > 0, added, errors }
}

export async function removeBook(id: string): Promise<boolean> {
  const list = await listBooks()
  const hit = list.find((b) => b.id === id)
  if (!hit) return false
  await saveIndex(list.filter((b) => b.id !== id))
  await fs.unlink(textPath(id)).catch(() => undefined)
  return true
}

function paragraphs(text: string): string[] {
  return text
    .replace(/\r\n/g, '\n')
    .split(/\n\s*\n/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
}

/** 全文检索：返回命中的段落与段号，点一下就能引用 */
export async function searchBooks(query: string, bookIdFilter = '', limit = 30): Promise<BookHit[]> {
  const q = String(query ?? '').trim().toLowerCase()
  if (q.length < 2) return []
  const books = (await listBooks()).filter((b) => !bookIdFilter || b.id === bookIdFilter)
  const hits: BookHit[] = []
  for (const b of books) {
    try {
      const text = await fs.readFile(textPath(b.id), 'utf8')
      const paras = paragraphs(text)
      for (let i = 0; i < paras.length && hits.length < limit; i++) {
        const p = paras[i]
        const at = p.toLowerCase().indexOf(q)
        if (at < 0) continue
        const start = Math.max(0, at - 120)
        const end = Math.min(p.length, at + q.length + 240)
        hits.push({
          bookId: b.id,
          title: b.title,
          index: i,
          text: `${start > 0 ? '…' : ''}${p.slice(start, end)}${end < p.length ? '…' : ''}`
        })
      }
    } catch {
      /* 单个坏文件跳过 */
    }
    if (hits.length >= limit) break
  }
  return hits
}

/** 按段读取，供「查看上下文」 */
export async function readBookChunk(id: string, index = 0, count = 8): Promise<{ ok: boolean; title: string; text: string; error?: string }> {
  try {
    const meta = (await listBooks()).find((b) => b.id === id)
    if (!meta) return { ok: false, title: '', text: '', error: '书不在书架里' }
    const text = await fs.readFile(textPath(id), 'utf8')
    const paras = paragraphs(text)
    return {
      ok: true,
      title: meta.title,
      text: paras.slice(Math.max(0, index), Math.max(0, index) + Math.max(1, Math.min(30, count))).join('\n\n')
    }
  } catch (err) {
    return { ok: false, title: '', text: '', error: err instanceof Error ? err.message : String(err) }
  }
}

/** 引用条目所需的元数据：作者/年份尽量从文件名里猜，猜不到留空让用户补 */
export function bookRef(meta: BookMeta): { key: string; title: string; type: string; year: string; publisher: string } {
  const m = meta.title.match(/(19|20)\d{2}/)
  return {
    key: `book-${meta.id}`,
    title: meta.title,
    type: 'book',
    year: m ? m[0] : '',
    publisher: ''
  }
}
