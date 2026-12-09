import { randomUUID } from 'crypto'
import { promises as fs } from 'fs'
import path from 'path'
import { dataDir } from './config'

export interface GlossaryItem {
  src: string
  dst: string
}

export interface GlossaryLib {
  id: string
  name: string
  category: string
  enabled: boolean
  entries: GlossaryItem[]
  /** global/project 是旧的两层术语，imported 是导入的术语库文件 */
  source: 'global' | 'project' | 'imported'
  projectId?: string
  /** 导入来源文件名 */
  origin?: string
  updatedAt: number
}

/** 文档级术语库开关：off 全不用；all 用所有已启用的库；selected 只用勾选的库 */
export interface GlossaryUse {
  mode: 'off' | 'all' | 'selected'
  libIds?: string[]
}

const libFile = (): string => path.join(dataDir(), 'glossary-libs.json')
const globalFile = (): string => path.join(dataDir(), 'glossary.json')
const projectFile = (): string => path.join(dataDir(), 'glossary-projects.json')

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T
  } catch {
    return fallback
  }
}

function cleanEntries(list: unknown): GlossaryItem[] {
  if (!Array.isArray(list)) return []
  const seen = new Set<string>()
  const out: GlossaryItem[] = []
  for (const raw of list) {
    const it = raw as Record<string, unknown>
    const src = String(it?.src ?? it?.source ?? it?.term ?? '').trim()
    const dst = String(it?.dst ?? it?.target ?? it?.translation ?? '').trim()
    if (!src || !dst) continue
    const key = `${src.toLowerCase()}\u0000${dst}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ src, dst })
  }
  return out
}

/** 导入的库（glossary-libs.json） */
async function readImported(): Promise<GlossaryLib[]> {
  const raw = await readJson<unknown[]>(libFile(), [])
  if (!Array.isArray(raw)) return []
  return raw
    .map((x) => {
      const r = x as Partial<GlossaryLib>
      const entries = cleanEntries(r.entries)
      return {
        id: String(r.id ?? randomUUID()),
        name: String(r.name ?? '未命名术语库'),
        category: String(r.category ?? '未分类'),
        enabled: r.enabled !== false,
        entries,
        source: 'imported' as const,
        origin: r.origin ? String(r.origin) : undefined,
        updatedAt: Number(r.updatedAt) || Date.now()
      }
    })
    .filter((l) => l.entries.length > 0 || l.name)
}

async function writeImported(libs: GlossaryLib[]): Promise<void> {
  await fs.mkdir(dataDir(), { recursive: true })
  await fs.writeFile(libFile(), JSON.stringify(libs, null, 2), 'utf8')
}

/** 列出所有库：历史全局术语 + 项目术语 + 导入库，统一成同一种结构 */
export async function listLibs(projectId?: string): Promise<GlossaryLib[]> {
  const [global, projAll, imported] = await Promise.all([
    readJson<unknown>(globalFile(), []),
    readJson<Record<string, unknown>>(projectFile(), {}),
    readImported()
  ])
  const out: GlossaryLib[] = []
  const g = cleanEntries(global)
  if (g.length) {
    out.push({
      id: 'global',
      name: '全局术语库',
      category: '全局',
      enabled: true,
      entries: g,
      source: 'global',
      updatedAt: 0
    })
  }
  const pid = String(projectId ?? '').trim()
  if (pid) {
    const p = cleanEntries(projAll[pid])
    if (p.length) {
      out.push({
        id: `project:${pid}`,
        name: '项目术语库',
        category: '项目',
        enabled: true,
        entries: p,
        source: 'project',
        projectId: pid,
        updatedAt: 0
      })
    }
  }
  return [...out, ...imported]
}

/** 保存一个库：global/project 回写老文件，imported 回写 glossary-libs.json */
export async function saveLib(lib: GlossaryLib): Promise<GlossaryLib[]> {
  const entries = cleanEntries(lib.entries)
  if (lib.id === 'global') {
    await fs.mkdir(dataDir(), { recursive: true })
    await fs.writeFile(globalFile(), JSON.stringify(entries, null, 2), 'utf8')
    return listLibs(lib.projectId)
  }
  if (lib.id.startsWith('project:')) {
    const pid = lib.id.slice('project:'.length)
    const all = await readJson<Record<string, unknown>>(projectFile(), {})
    all[pid] = entries
    await fs.mkdir(dataDir(), { recursive: true })
    await fs.writeFile(projectFile(), JSON.stringify(all, null, 2), 'utf8')
    return listLibs(pid)
  }
  const libs = await readImported()
  const next: GlossaryLib = {
    ...lib,
    entries,
    source: 'imported',
    updatedAt: Date.now()
  }
  const idx = libs.findIndex((l) => l.id === lib.id)
  if (idx >= 0) libs[idx] = next
  else libs.push(next)
  await writeImported(libs)
  return listLibs(lib.projectId)
}

export async function deleteLib(id: string, projectId?: string): Promise<GlossaryLib[]> {
  const libs = await readImported()
  await writeImported(libs.filter((l) => l.id !== id))
  return listLibs(projectId)
}

// ---------- 导入解析：TBX / TMX / CSV / TSV / XLSX / JSON / TXT ----------

const SRC_HINT = /^(src|source|term|原文|术语|source[_ ]?term|原词)$/i
const DST_HINT = /^(dst|target|translation|译文|译名|target[_ ]?term|对应译名)$/i

function splitCsvLine(line: string, sep: string): string[] {
  const out: string[] = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        cur += '"'
        i++
      } else quoted = !quoted
    } else if (ch === sep && !quoted) {
      out.push(cur)
      cur = ''
    } else cur += ch
  }
  out.push(cur)
  return out.map((s) => s.trim())
}

function fromDelimited(text: string): GlossaryItem[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim())
  if (!lines.length) return []
  const sep = lines[0].includes('\t') ? '\t' : lines[0].includes(',') ? ',' : lines[0].includes(';') ? ';' : '\t'
  const rows = lines.map((l) => splitCsvLine(l, sep))
  let srcCol = -1
  let dstCol = -1
  if (rows[0].length >= 2 && (SRC_HINT.test(rows[0][0]) || DST_HINT.test(rows[0][1]))) {
    rows[0].forEach((c, i) => {
      if (srcCol < 0 && SRC_HINT.test(c)) srcCol = i
      if (dstCol < 0 && DST_HINT.test(c)) dstCol = i
    })
    if (srcCol < 0) srcCol = 0
    if (dstCol < 0) dstCol = 1
    rows.shift()
  } else {
    srcCol = 0
    dstCol = 1
  }
  return cleanEntries(rows.map((r) => ({ src: r[srcCol] ?? '', dst: r[dstCol] ?? '' })))
}

function fromTmx(text: string): GlossaryItem[] {
  const out: GlossaryItem[] = []
  const tus = text.match(/<tu[\s>][\s\S]*?<\/tu>/gi) ?? []
  for (const tu of tus) {
    const segs = Array.from(tu.matchAll(/<seg[^>]*>([\s\S]*?)<\/seg>/gi)).map((m) =>
      m[1]
        .replace(/<[^>]+>/g, '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .trim()
    )
    if (segs.length >= 2 && segs[0] && segs[1]) out.push({ src: segs[0], dst: segs[1] })
  }
  return cleanEntries(out)
}

function fromTbx(text: string): GlossaryItem[] {
  const out: GlossaryItem[] = []
  const entries = text.match(/<termEntry[\s>][\s\S]*?<\/termEntry>/gi) ?? []
  for (const entry of entries) {
    const terms = Array.from(entry.matchAll(/<term[^>]*>([\s\S]*?)<\/term>/gi)).map((m) =>
      m[1]
        .replace(/<[^>]+>/g, '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .trim()
    )
    if (terms.length >= 2 && terms[0] && terms[1]) out.push({ src: terms[0], dst: terms[1] })
  }
  return cleanEntries(out)
}

function fromJson(text: string): GlossaryItem[] {
  const data = JSON.parse(text) as unknown
  if (Array.isArray(data)) return cleanEntries(data)
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>
    for (const key of ['entries', 'terms', 'items']) {
      if (Array.isArray(obj[key])) return cleanEntries(obj[key])
    }
    return cleanEntries(Object.entries(obj).map(([src, dst]) => ({ src, dst: String(dst ?? '') })))
  }
  return []
}

/** 按扩展名解析术语库文件内容 */
export async function parseGlossaryFile(file: string, name: string): Promise<GlossaryItem[]> {
  const ext = path.extname(name).toLowerCase()
  if (ext === '.xlsx' || ext === '.xls') {
    const XLSX = await import('xlsx')
    const wb = XLSX.read(await fs.readFile(file), { type: 'buffer' })
    const out: GlossaryItem[] = []
    for (const sheet of wb.SheetNames) {
      const rows = XLSX.utils.sheet_to_json<string[]>(wb.Sheets[sheet], { header: 1, blankrows: false })
      if (!rows.length) continue
      let start = 0
      let srcCol = 0
      let dstCol = 1
      const head = (rows[0] ?? []).map((c) => String(c ?? ''))
      if (SRC_HINT.test(head[0] ?? '') || DST_HINT.test(head[1] ?? '')) {
        head.forEach((c, i) => {
          if (SRC_HINT.test(c)) srcCol = i
          if (DST_HINT.test(c)) dstCol = i
        })
        start = 1
      }
      for (let i = start; i < rows.length; i++) {
        const r = rows[i] ?? []
        const src = String(r[srcCol] ?? '').trim()
        const dst = String(r[dstCol] ?? '').trim()
        if (src && dst) out.push({ src, dst })
      }
    }
    return cleanEntries(out)
  }

  const text = await fs.readFile(file, 'utf8')
  if (ext === '.tmx') return fromTmx(text)
  if (ext === '.tbx') return fromTbx(text)
  if (ext === '.json') {
    try {
      return fromJson(text)
    } catch {
      return fromDelimited(text)
    }
  }
  if (ext === '.csv' || ext === '.tsv' || ext === '.txt') return fromDelimited(text)
  // 未知扩展：先按结构化 XML，再按分隔文本
  if (/<tu[\s>]/i.test(text)) return fromTmx(text)
  if (/<termEntry[\s>]/i.test(text)) return fromTbx(text)
  return fromDelimited(text)
}

/** 把一个库解析成请求里用的术语对：文档开关优先，其次库自身开关 */
export function pickLibs(libs: GlossaryLib[], use?: GlossaryUse): GlossaryLib[] {
  if (use?.mode === 'off') return []
  const usable = libs.filter((l) => l.enabled)
  if (use?.mode === 'selected') {
    const ids = new Set(use.libIds ?? [])
    // 全局/项目术语是基础层，勾选模式下仍然生效，只挑导入库
    return usable.filter((l) => l.source !== 'imported' || ids.has(l.id))
  }
  return usable
}

export function flatten(libs: GlossaryLib[]): GlossaryItem[] {
  const map = new Map<string, GlossaryItem>()
  for (const lib of libs) {
    for (const e of lib.entries) {
      const k = e.src.toLowerCase()
      if (!map.has(k)) map.set(k, e)
    }
  }
  return Array.from(map.values())
}
