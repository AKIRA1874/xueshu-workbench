import { promises as fs } from 'fs'
import path from 'path'
import type { LlmConfig } from './config'
import { dataDir, loadConfig } from './config'
import { openStream } from '../pi/stream'
import { countPlainChars, parseBlocks, toMarkdown, type Inline } from '../shared/markup'
import { splitSegments } from '../shared/segments'
import { findTemplate } from './templates'
import { moveToTrash } from './trash'
import { readJsonMemo, readJsonRecover, removeWithBackup, serialize, writeJsonAtomic } from './atomic'
import { invalidateIndex } from './indexCache'
import { readDoc } from './translateDocs'
import { listSnippets } from './snippets'
import { flatten, listLibs, pickLibs } from './glossaryLibs'
import {
  acceptSection,
  blockWithin,
  consistencyIssues,
  dedupeSeam,
  dropRedundantTail,
  duplicateParagraphs,
  finalizeSectionText,
  intraParagraphRepeats,
  lintProse,
  shouldPrefetch,
  unsourcedStats
} from '../shared/paperText'

import type { SectionContract } from '../shared/sectionContract'
import {
  DEFAULT_SECTION_CHARS,
  compileSectionBudget,
  normalizeSectionContract,
  validateSectionOutput
} from '../shared/sectionContract'

// ---------- 数据结构 ----------

export interface PaperRef {
  key: string
  type: string
  title: string
  authors: string[]
  year: string
  container: string
  volume: string
  issue: string
  pages: string
  publisher: string
  doi: string
  url: string
}

export type PaperStage = 'draft' | 'outline' | 'write' | 'assemble' | 'polish'

export interface PaperSection {
  id: string
  title: string
  level: number
  content: string
  status: 'todo' | 'draft' | 'done'
  /** 这一节挂了哪些证据（译文段 / 素材），写作时作为 evidence pack 注入 */
  sources?: PaperSource[]
  /** 取材轮产出的事实卡（不流式、不进正文）：论点 / 证据 / 引用 key / 术语 */
  facts?: string[]
  /** 这一节的写作契约：目标区间、brief、必引、验收 */
  contract?: SectionContract
}

/** 一条证据：指向译文文档的某一段，或一条素材 */
export interface PaperSource {
  docId?: string
  segIndex?: number
  snippetId?: string
  /** 冗余存一份短标签，列表与提示词不必再回查 */
  label?: string
}

export interface PaperCover {
  enabled: boolean
  docType?: string
  title?: string
  subtitle?: string
  author?: string
  affiliation?: string
  date?: string
  extra?: string
  titleSizePt?: number
  fontFamily?: string
  metaSizePt?: number
}

export interface PaperDoc {
  id: string
  title: string
  author: string
  affiliation: string
  abstract: string
  keywords: string[]
  lang: 'zh' | 'en'
  sections: PaperSection[]
  refs: PaperRef[]
  /** 使用的模板：决定结构骨架、版式与检查规则 */
  templateId: string
  /** 导出时是否加一页封面；旧字段，仍兼容 */
  cover?: boolean
  /** 封面细节：逐项可改，导出 Word/PDF/HTML 共用 */
  coverInfo?: PaperCover
  /** 封面年份；留空时导出取当前年份 */
  year?: string
  /** Word 导出时插入目录域（打开后右键更新） */
  toc?: boolean
  /** 章节自动编号（1 / 2.1 / 2.1.1），缺省视为开启；渲染与导出统一走这里 */
  numbering?: boolean
  /** paper=论文；proposal=开题报告。两者共用一套章节/引用/导出能力 */
  kind?: 'paper' | 'proposal'
  /** 五阶段流水线的当前位置（v9 §4.1）：draft→outline→write→assemble→polish */
  stage?: PaperStage
  /** 断点：停止时记下写到哪一节、多少字，UI 据此给出唯一的「继续」 */
  resume?: { sectionId: string; chars: number; at: number }
  /**
   * 全文字数目标。**只是参考值**：v9 §4.2 定「节是唯一的字数契约单位，
   * 全文不设总额度」，所以没有 max，也不拿它拦生成/导出。
   * 旧文件里的 `max` 读时丢弃（不再有任何行为挂载在它上面）。
   */
  wordBudget?: { target: number; max?: number }
  /** 文档级版式：字体/字号/行距/页边距，编辑器与导出共用 */
  style?: { fontFamily?: string; fontSizePt?: number; lineHeight?: number; marginMm?: number }
  projectId: string
  /** 本论文使用哪些术语库：off 全不用；all 用所有启用库；selected 只用指定库 */
  glossaryUse?: { mode: 'off' | 'all' | 'selected'; libIds?: string[] }
  pinned: boolean
  archived: boolean
  createdAt: number
  updatedAt: number
  /** 每次落盘 +1：迟到的自动保存不能拿旧稿覆盖新稿 */
  rev?: number
  /** 数据结构版本：读旧文件时按它迁移，升版只加不删 */
  schemaVersion?: number
}

export interface PaperMeta {
  id: string
  title: string
  lang: 'zh' | 'en'
  kind: 'paper' | 'proposal'
  updatedAt: number
  sections: number
  refs: number
  chars: number
  projectId: string
  pinned: boolean
  archived: boolean
}

export type ExportStyle = 'gbt' | 'apa' | 'latex' | 'bib'

// ---------- 存储 ----------

function papersDir(): string {
  return path.join(dataDir(), 'papers')
}

function paperPath(id: string): string {
  return path.join(papersDir(), `${String(id).replace(/[^a-zA-Z0-9_-]/g, '')}.json`)
}

export function newPaperId(): string {
  return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

function section(id: string, title: string, level: number): PaperSection {
  return { id, title, level, content: '', status: 'todo', contract: normalizeSectionContract({ targetChars: 600 }) }
}

export function newPaperDoc(title = '未命名论文', kind: 'paper' | 'proposal' = 'paper'): PaperDoc {
  const stamp = Date.now()
  // 不再预置论文/开题模板大纲：新文档从一节空白正文开始，章节由作者自己加。
  const sections = [section('s1', '正文', 1)]
  return {
    id: newPaperId(),
    title,
    author: '',
    affiliation: '',
    abstract: '',
    keywords: [],
    lang: 'zh',
    sections,
    refs: [],
    templateId: '',
    kind,
    stage: 'draft',
    wordBudget: { target: kind === 'proposal' ? 4000 : 8000 },
    year: String(new Date().getFullYear()),
    cover: false,
    coverInfo: {
      enabled: false,
      docType: kind === 'proposal' ? '开题报告' : '学位论文',
      title: '',
      subtitle: '',
      author: '',
      affiliation: '',
      date: `${new Date().getFullYear()} 年`,
      extra: '',
      titleSizePt: 22,
      fontFamily: '宋体',
      metaSizePt: 14
    },
    projectId: '',
    pinned: false,
    archived: false,
    createdAt: stamp,
    updatedAt: stamp
  }
}

function sanitizeRef(raw: Partial<PaperRef>): PaperRef {
  return {
    key: String(raw.key ?? '').trim(),
    type: String(raw.type ?? 'misc').trim().toLowerCase() || 'misc',
    title: String(raw.title ?? '').trim(),
    authors: Array.isArray(raw.authors) ? raw.authors.map((a) => String(a).trim()).filter(Boolean) : [],
    year: String(raw.year ?? '').trim(),
    container: String(raw.container ?? '').trim(),
    volume: String(raw.volume ?? '').trim(),
    issue: String(raw.issue ?? '').trim(),
    pages: String(raw.pages ?? '').trim(),
    publisher: String(raw.publisher ?? '').trim(),
    doi: String(raw.doi ?? '').trim(),
    url: String(raw.url ?? '').trim()
  }
}

export function sanitizeDoc(doc: PaperDoc): PaperDoc {
  const seen = new Set<string>()
  const refs = (Array.isArray(doc.refs) ? doc.refs : [])
    .map(sanitizeRef)
    .filter((r) => {
      if (!r.key || seen.has(r.key)) return false
      seen.add(r.key)
      return true
    })
  const sections = (Array.isArray(doc.sections) ? doc.sections : []).map((s, i) => ({
    id: String(s.id || `s${i + 1}`),
    title: String(s.title ?? '').trim() || `第 ${i + 1} 节`,
    level: Math.min(3, Math.max(1, Number(s.level) || 1)),
    content: stripProcessTalk(String(s.content ?? '')),
    status: (s.status === 'done' || s.status === 'draft' ? s.status : 'todo') as PaperSection['status'],
    sources: (Array.isArray(s.sources) ? s.sources : [])
      .map((x) => ({
        docId: x?.docId ? String(x.docId) : undefined,
        segIndex: typeof x?.segIndex === 'number' && x.segIndex >= 0 ? Math.floor(x.segIndex) : undefined,
        snippetId: x?.snippetId ? String(x.snippetId) : undefined,
        label: x?.label ? String(x.label).slice(0, 80) : undefined
      }))
      .filter((x) => x.docId || x.snippetId),
    facts: (Array.isArray((s as PaperSection).facts) ? (s as PaperSection).facts! : [])
      .map((x) => String(x).trim())
      .filter(Boolean)
      .slice(0, 12),
    contract: normalizeSectionContract(
      (s as PaperSection).contract ?? { targetChars: Number((s as { targetChars?: number }).targetChars) || 600 }
    )
  }))
  return {
    id: String(doc.id || newPaperId()),
    title: String(doc.title ?? '').trim() || '未命名论文',
    author: String(doc.author ?? ''),
    affiliation: String(doc.affiliation ?? ''),
    abstract: String(doc.abstract ?? ''),
    keywords: Array.isArray(doc.keywords) ? doc.keywords.map((k) => String(k).trim()).filter(Boolean) : [],
    lang: doc.lang === 'en' ? 'en' : 'zh',
    sections,
    refs,
    templateId: String(doc.templateId ?? ''),
    cover: Boolean(doc.cover || doc.coverInfo?.enabled),
    coverInfo: {
      enabled: Boolean(doc.coverInfo?.enabled || doc.cover),
      docType: String(doc.coverInfo?.docType ?? '').slice(0, 30),
      title: String(doc.coverInfo?.title ?? '').slice(0, 200),
      subtitle: String(doc.coverInfo?.subtitle ?? '').slice(0, 200),
      author: String(doc.coverInfo?.author ?? '').slice(0, 80),
      affiliation: String(doc.coverInfo?.affiliation ?? '').slice(0, 160),
      date: String(doc.coverInfo?.date ?? '').slice(0, 40),
      extra: String(doc.coverInfo?.extra ?? '').slice(0, 800),
      titleSizePt: Math.max(16, Math.min(36, Number(doc.coverInfo?.titleSizePt) || 22)),
      fontFamily: String(doc.coverInfo?.fontFamily ?? '').slice(0, 40),
      metaSizePt: Math.max(9, Math.min(20, Number(doc.coverInfo?.metaSizePt) || 14))
    },
    year: String(doc.year ?? '').trim().slice(0, 20),
    toc: Boolean(doc.toc),
    numbering: doc.numbering !== false,
    kind: doc.kind === 'proposal' ? 'proposal' : 'paper',
    stage:
      doc.stage === 'outline' || doc.stage === 'write' || doc.stage === 'assemble' || doc.stage === 'polish'
        ? doc.stage
        : 'draft',
    resume:
      doc.resume && sections.some((s) => s.id === doc.resume!.sectionId)
        ? { sectionId: String(doc.resume.sectionId), chars: Math.max(0, Number(doc.resume.chars) || 0), at: Number(doc.resume.at) || Date.now() }
        : undefined,
    wordBudget: {
      target: Math.max(0, Math.min(200000, Number(doc.wordBudget?.target) || (doc.kind === 'proposal' ? 4000 : 8000)))
    },
    style: {
      fontFamily: doc.style?.fontFamily ? String(doc.style.fontFamily).slice(0, 60) : undefined,
      fontSizePt: Number(doc.style?.fontSizePt) > 0 ? Math.min(24, Number(doc.style?.fontSizePt)) : undefined,
      lineHeight: Number(doc.style?.lineHeight) > 0 ? Math.min(3, Number(doc.style?.lineHeight)) : undefined,
      marginMm: Number(doc.style?.marginMm) > 0 ? Math.min(60, Number(doc.style?.marginMm)) : undefined
    },
    projectId: String(doc.projectId ?? ''),
    glossaryUse:
      doc.glossaryUse?.mode === 'off' || doc.glossaryUse?.mode === 'selected'
        ? { mode: doc.glossaryUse.mode, libIds: Array.isArray(doc.glossaryUse.libIds) ? doc.glossaryUse.libIds.map(String) : undefined }
        : { mode: 'all' },
    pinned: Boolean(doc.pinned),
    archived: Boolean(doc.archived),
    createdAt: Number(doc.createdAt) || Date.now(),
    updatedAt: Date.now(),
    rev: Number(doc.rev) || 0,
    // 1 = 无 sources/schemaVersion 的老稿；2 = 当前结构。迁移在 sanitize 里就地补默认值
    schemaVersion: 2
  }
}

/** 数据结构版本：老文件补默认值，新文件原样通过。以后再加字段就在这里往上叠 */
export const PAPER_SCHEMA_VERSION = 2

function toMeta(doc: PaperDoc): PaperMeta {
  return {
    id: doc.id,
    title: doc.title || '未命名论文',
    lang: doc.lang === 'en' ? 'en' : 'zh',
    kind: doc.kind === 'proposal' ? 'proposal' : 'paper',
    updatedAt: Number(doc.updatedAt) || 0,
    sections: Array.isArray(doc.sections) ? doc.sections.length : 0,
    refs: Array.isArray(doc.refs) ? doc.refs.length : 0,
    chars: countChars(doc),
    projectId: String(doc.projectId ?? ''),
    pinned: Boolean(doc.pinned),
    archived: Boolean(doc.archived)
  }
}

/** 列表缓存：自动保存每 900ms 触发一次刷新，没必要每次把十万字全文重新 parse 一遍 */
let metaCache: { at: number; list: PaperMeta[] } | null = null
const META_TTL = 2000

function upsertMeta(doc: PaperDoc): void {
  if (!metaCache) return
  const meta = toMeta(doc)
  const next = metaCache.list.filter((m) => m.id !== meta.id)
  next.push(meta)
  metaCache = { at: Date.now(), list: next.sort((a, b) => b.updatedAt - a.updatedAt) }
}

export async function listPapers(force = false): Promise<PaperMeta[]> {
  if (!force && metaCache && Date.now() - metaCache.at < META_TTL) return metaCache.list
  try {
    const files = await fs.readdir(papersDir())
    const out: PaperMeta[] = []
    for (const file of files) {
      // 草稿与回滚点不参与列表
      if (!file.endsWith('.json') || file.endsWith('.draft.json') || file.endsWith('.bak')) continue
      try {
        const doc = await readJsonMemo<PaperDoc>(path.join(papersDir(), file))
        if (!doc?.id) continue
        out.push(toMeta(doc))
      } catch {
        /* 坏掉一个不影响其他 */
      }
    }
    const list = out.sort((a, b) => b.updatedAt - a.updatedAt)
    metaCache = { at: Date.now(), list }
    return list
  } catch {
    return []
  }
}

export async function readPaper(id: string): Promise<PaperDoc | null> {
  const { data } = await readJsonRecover<PaperDoc>(paperPath(id))
  if (!data || typeof data !== 'object') return null
  return sanitizeDoc({ ...data, id: data.id || id })
}

function samePaperContent(a: PaperDoc, b: PaperDoc): boolean {
  return paperContentKey(a) === paperContentKey(b)
}

/** 内容指纹：忽略时间戳/版本/归属这些“打开就会变”的字段，只比正文与结构 */
function paperContentKey(doc: PaperDoc): string {
  const { updatedAt, rev, projectId, createdAt, pinned, archived, ...rest } = doc as PaperDoc & Record<string, unknown>
  return JSON.stringify(rest)
}

export async function savePaper(doc: PaperDoc, opts?: { keepMeta?: boolean; createOnly?: boolean }): Promise<PaperDoc> {
  const id = String(doc.id || newPaperId())
  const file = paperPath(id)
  // 与 writeJsonAtomic 共用文件锁：读旧稿、验版本、合并与落盘是一个事务。
  return serialize(file, async () => {
    await fs.mkdir(papersDir(), { recursive: true })
    const clean = sanitizeDoc({ ...doc, id })
    const prev = await readPaper(id)
    if (prev) {
      if (opts?.createOnly) throw Object.assign(new Error('REV_CONFLICT：仅可新建，论文已存在，请重新读取'), { code: 'REV_CONFLICT' })
      if ((Number(doc.rev) || 0) !== (prev.rev ?? 0)) {
        throw Object.assign(new Error('论文版本冲突：文稿已更新，请重新加载后再保存'), { code: 'REV_CONFLICT' })
      }
      if (opts?.keepMeta !== false) {
        // 归属、创建时间、置顶、归档只由主进程修改。
        clean.projectId = prev.projectId
        clean.createdAt = prev.createdAt
        clean.pinned = prev.pinned
        clean.archived = prev.archived
      }
      // 原样回写不刷新时间；元信息补丁也必须比较，不能误当成无修改。
      if (samePaperContent(prev, clean) &&
          clean.projectId === prev.projectId && clean.createdAt === prev.createdAt &&
          clean.pinned === prev.pinned && clean.archived === prev.archived) return prev
      clean.rev = (prev.rev ?? 0) + (opts?.keepMeta === false ? 0 : 1)
    }
    await writeJsonAtomic(file, clean)
    upsertMeta(clean)
    invalidateIndex('papers')
    return clean
  })
}

/** 生成中的草稿：只写 sections/abstract，正文较长时也不至于一次全丢 */
export async function savePaperDraft(doc: PaperDoc): Promise<void> {
  const clean = sanitizeDoc(doc)
  const file = path.join(papersDir(), `${clean.id}.draft.json`)
  await writeJsonAtomic(file, { ...clean, draft: true, at: Date.now() }, { bak: false })
}

export async function readPaperDraft(id: string): Promise<PaperDoc | null> {
  const file = path.join(papersDir(), `${String(id).replace(/[^a-zA-Z0-9_-]/g, '')}.draft.json`)
  const { data } = await readJsonRecover<PaperDoc & { at?: number }>(file)
  return data && Array.isArray(data.sections) ? data : null
}

export async function clearPaperDraft(id: string): Promise<void> {
  const file = path.join(papersDir(), `${String(id).replace(/[^a-zA-Z0-9_-]/g, '')}.draft.json`)
  await removeWithBackup(file)
}

export async function deletePaper(id: string): Promise<boolean> {
  const doc = await readPaper(id)
  const ok = await moveToTrash({
    id,
    type: 'paper',
    title: doc?.title ?? '未命名论文',
    projectId: doc?.projectId ?? ''
  })
  if (!ok) {
    await removeWithBackup(paperPath(id)).catch(() => undefined)
  } else {
    // 主文件进了回收站，回滚点没必要留着，否则 papers 目录里会攒一堆孤儿 .bak
    await fs.unlink(`${paperPath(id)}.bak`).catch(() => undefined)
  }
  if (metaCache) metaCache = { at: Date.now(), list: metaCache.list.filter((m) => m.id !== id) }
  await clearPaperDraft(id).catch(() => undefined)
  invalidateIndex('papers')
  return true
}

/** 只改元信息（重命名 / 换项目 / 置顶），不动正文 */
export async function patchPaper(
  id: string,
  patch: { title?: string; projectId?: string; pinned?: boolean; archived?: boolean }
): Promise<PaperDoc | null> {
  return serialize(paperPath(id), async () => {
    const doc = await readPaper(id)
    if (!doc) return null
    return savePaper(
      {
        ...doc,
        title: patch.title !== undefined ? String(patch.title).trim() || doc.title : doc.title,
        projectId: patch.projectId !== undefined ? String(patch.projectId) : doc.projectId,
        pinned: patch.pinned !== undefined ? Boolean(patch.pinned) : doc.pinned,
        archived: patch.archived !== undefined ? Boolean(patch.archived) : Boolean(doc.archived)
      },
      { keepMeta: false }
    )
  })
}

/** 打开最近一篇；一篇都没有就按模板新建 */
export async function openOrCreate(id?: string): Promise<PaperDoc> {
  if (id) {
    const got = await readPaper(id)
    if (got) return got
  }
  const list = await listPapers()
  if (list.length > 0) {
    const latest = await readPaper(list[0].id)
    if (latest) return latest
  }
  return savePaper(newPaperDoc())
}

// ---------- 文本与引用 ----------

/** 字数口径：去掉标记与空白后的正文，与编辑器、导出、摘要共用一套 */
export function countChars(doc: PaperDoc): number {
  return (doc.sections ?? []).reduce((n, s) => n + countPlainChars(s.content), 0)
}

const CITE_BRACKET = /\[@([^\]]+)\]/g
const CITE_LATEX = /\\cite[a-zA-Z]*\{([^}]+)\}/g

/** 拆 [@a; @b] 这类多引用：空格、@ 前缀、后缀参数都要清掉 */
function cleanKey(raw: string): string {
  return raw
    .replace(/@/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')[0]
}

/** 从一段正文里抽出被引用的 key，保持出现顺序并去重 */
export function citedKeys(text: string): string[] {
  const out: string[] = []
  const push = (raw: string): void => {
    for (const part of raw.split(/[;,]/)) {
      const key = cleanKey(part)
      if (key && !out.includes(key)) out.push(key)
    }
  }
  for (const m of String(text).matchAll(CITE_BRACKET)) push(m[1])
  for (const m of String(text).matchAll(CITE_LATEX)) push(m[1])
  return out
}

/** 按全文首次出现顺序编号，返回 key → 序号；文献表里没有的 key 不占号（渲染成 ?key，交给核验报错） */
export function numberCitations(doc: PaperDoc): Map<string, number> {
  const map = new Map<string, number>()
  const have = new Set((doc.refs ?? []).map((r) => r.key))
  const all = [...(doc.sections ?? []).map((s) => s.content), doc.abstract].join('\n')
  for (const key of citedKeys(all)) {
    if (have.has(key) && !map.has(key)) map.set(key, map.size + 1)
  }
  return map
}

/** 图表编号：图/表各自从 1 连续，显式 id 和序号都能被正文引用 */
export interface PaperCrossRef {
  kind: 'fig' | 'tbl'
  no: number
}

export function paperCrossRefMap(doc: Pick<PaperDoc, 'sections'>): Map<string, PaperCrossRef> {
  const map = new Map<string, PaperCrossRef>()
  let fig = 0
  let tbl = 0
  for (const sec of doc.sections ?? []) {
    for (const block of parseBlocks(sec.content ?? '')) {
      if (block.t === 'image') {
        fig += 1
        map.set(`fig:${fig}`, { kind: 'fig', no: fig })
        if (block.id) {
          const key = block.id.toLowerCase().replace(/^(?:fig|figure)[-_:]?/, '')
          map.set(`fig:${key}`, { kind: 'fig', no: fig })
        }
      } else if (block.t === 'table') {
        tbl += 1
        map.set(`tbl:${tbl}`, { kind: 'tbl', no: tbl })
        if (block.id) {
          const key = block.id.toLowerCase().replace(/^(?:tbl|table)[-_:]?/, '')
          map.set(`tbl:${key}`, { kind: 'tbl', no: tbl })
        }
      }
    }
  }
  return map
}

/**
 * 正文交叉引用：[[fig:key]] / [[图:key]] / [[tbl:key]] / [[表:key]]
 * 显式 id 或第几个都能查；编号来自全文预扫描，所以引用写在图前面也不会错。
 */
export function resolvePaperRefs(text: string, map: Map<string, PaperCrossRef>): string {
  return String(text ?? '').replace(
    /\[\[\s*(fig|figure|图|tbl|table|表)\s*[:：]\s*([^\]\n]+?)\s*\]\]/gi,
    (_m, rawKind: string, rawKey: string) => {
      const kind = /^(tbl|table|表)$/i.test(rawKind) ? 'tbl' : 'fig'
      const key = rawKey.trim().toLowerCase()
      const hit = map.get(`${kind}:${key}`)
      const label = kind === 'fig' ? '图' : '表'
      return hit ? `${label} ${hit.no}` : `${label} ?${rawKey.trim()}`
    }
  )
}


/** 预览/导出用：把 [@key] / \cite{} 换成顺序编号或作者-年份标记 */
export function renderCitations(
  text: string,
  numbers: Map<string, number>,
  label?: (keys: string[]) => string
): string {
  const toLabel = (raw: string): string => {
    const keys = raw
      .split(/[;,]/)
      .map((p) => cleanKey(p))
      .filter(Boolean)
    if (label) return label(keys)
    const nums = keys.map((k) => (numbers.has(k) ? String(numbers.get(k)) : `?${k}`))
    return nums.length ? `[${nums.join(',')}]` : ''
  }
  return String(text)
    .replace(CITE_BRACKET, (_m, inner: string) => toLabel(inner))
    .replace(CITE_LATEX, (_m, inner: string) => toLabel(inner))
}

// ---------- BibTeX ----------

const TYPE_ALIAS: Record<string, string> = {
  conference: 'inproceedings',
  proceedings: 'inproceedings',
  incollection: 'incollection',
  phdthesis: 'phdthesis',
  mastersthesis: 'mastersthesis',
  thesis: 'phdthesis',
  techreport: 'techreport',
  report: 'techreport',
  electronic: 'online',
  webpage: 'online',
  www: 'online'
}

/** 从 i 开始找与之配对的右花括号 */
function matchBrace(text: string, i: number): number {
  let depth = 0
  for (let p = i; p < text.length; p++) {
    if (text[p] === '{') depth++
    else if (text[p] === '}') {
      depth--
      if (depth === 0) return p
    }
  }
  return -1
}

/** 解析 BibTeX，容错优先：解析不了的条目跳过，不让整份文件失败 */
export function parseBibtex(text: string): PaperRef[] {
  const src = String(text ?? '').replace(/\r\n/g, '\n')
  const refs: PaperRef[] = []
  const startRe = /@([a-zA-Z]+)\s*[{(]/g
  let m: RegExpExecArray | null
  while ((m = startRe.exec(src))) {
    const type = m[1].toLowerCase()
    if (type === 'comment' || type === 'string' || type === 'preamble') continue
    const open = m.index + m[0].length - 1
    const close = src[open] === '{' ? matchBrace(src, open) : src.indexOf(')', open)
    if (close < 0) break
    const body = src.slice(open + 1, close)
    startRe.lastIndex = close + 1

    const comma = body.indexOf(',')
    if (comma < 0) continue
    const key = body.slice(0, comma).trim()
    if (!key) continue

    const fields: Record<string, string> = {}
    let p = comma + 1
    while (p < body.length) {
      while (p < body.length && /[\s,]/.test(body[p])) p++
      const eq = body.indexOf('=', p)
      if (eq < 0) break
      const name = body.slice(p, eq).trim().toLowerCase()
      if (!/^[a-z][a-z0-9_-]*$/.test(name)) {
        p = eq + 1
        continue
      }
      let q = eq + 1
      while (q < body.length && /\s/.test(body[q])) q++
      let value = ''
      if (body[q] === '{') {
        const end = matchBrace(body, q)
        if (end < 0) break
        value = body.slice(q + 1, end)
        q = end + 1
      } else if (body[q] === '"') {
        const end = body.indexOf('"', q + 1)
        if (end < 0) break
        value = body.slice(q + 1, end)
        q = end + 1
      } else {
        const end = body.indexOf(',', q)
        const stop = end < 0 ? body.length : end
        value = body.slice(q, stop)
        q = stop
      }
      fields[name] = value.replace(/[{}]/g, '').replace(/\s+/g, ' ').trim()
      p = q
    }

    const norm = TYPE_ALIAS[type] ?? type
    refs.push(
      sanitizeRef({
        key,
        type: norm,
        title: fields.title ?? fields.booktitle ?? '',
        authors: (fields.author ?? fields.editor ?? '')
          .split(/\s+and\s+/i)
          .map((s) => s.trim())
          .filter(Boolean),
        year: fields.year ?? (fields.date ?? '').slice(0, 4),
        container: fields.journal ?? fields.booktitle ?? fields.journaltitle ?? '',
        volume: fields.volume ?? '',
        issue: fields.number ?? fields.issue ?? '',
        pages: (fields.pages ?? '').replace(/--/g, '–'),
        publisher: fields.publisher ?? fields.school ?? fields.institution ?? '',
        doi: fields.doi ?? '',
        url: fields.url ?? ''
      })
    )
  }
  return refs
}

// ---------- 著录格式 ----------

const GB_TYPE: Record<string, string> = {
  article: 'J',
  inproceedings: 'C',
  incollection: 'M',
  book: 'M',
  phdthesis: 'D',
  mastersthesis: 'D',
  techreport: 'R',
  online: 'EB/OL',
  misc: 'Z'
}

const CJK = /[\u4e00-\u9fa5]/

/** 「Surname Initials」（如 Lewis P / Zhang San P）→ 拆出姓与缩写；否则 null */
function splitSurnameInitials(raw: string): { last: string; initials: string } | null {
  const m = raw.match(/^(.+?)\s+((?:[A-Z]\.?\s*){1,3})$/)
  if (!m) return null
  const last = m[1].trim()
  if (last.split(/\s+/).length > 3) return null
  const initials = m[2].replace(/[\s.]/g, '')
  if (!initials || initials.length > 3) return null
  return { last, initials }
}

/** "Last, First Middle" → "Last FM"；中文名原样保留 */
function gbtAuthor(name: string): string {
  const raw = name.trim()
  if (!raw || CJK.test(raw)) return raw
  const si = splitSurnameInitials(raw)
  if (si) return `${si.last} ${si.initials}`
  if (raw.includes(',')) {
    const [last, first] = raw.split(',')
    const initials = first
      .trim()
      .split(/[\s.-]+/)
      .filter(Boolean)
      .map((s) => s[0]?.toUpperCase() ?? '')
      .join('')
    return `${last.trim()} ${initials}`.trim()
  }
  const parts = raw.split(/\s+/)
  if (parts.length === 1) return raw
  const last = parts[parts.length - 1]
  const initials = parts
    .slice(0, -1)
    .map((s) => s[0]?.toUpperCase() ?? '')
    .join('')
  return `${last} ${initials}`
}

function gbtAuthors(authors: string[]): string {
  const list = authors.slice(0, 3).map(gbtAuthor).filter(Boolean)
  if (list.length === 0) return '佚名'
  const more = authors.length > 3
  if (!more) return list.join(', ')
  return `${list.join(', ')}, ${authors.some((a) => CJK.test(a)) ? '等' : 'et al.'}`
}

function yearOf(ref: PaperRef): string {
  return ref.year || 'n.d.'
}

/** GB/T 7714 风格（顺序编码制） */
export function formatGbt(ref: PaperRef, index: number): string {
  const type = GB_TYPE[ref.type] ?? 'Z'
  const authors = gbtAuthors(ref.authors).replace(/\.+$/, '')
  const head = `[${index}] ${authors}. ${ref.title || '无题名'}[${type}].`
  const tail: string[] = []
  if (ref.container && ref.type !== 'book') tail.push(ref.container)
  if (ref.type === 'book' || ref.type === 'phdthesis' || ref.type === 'mastersthesis' || ref.type === 'techreport') {
    if (ref.publisher) tail.push(ref.publisher)
  }
  tail.push(yearOf(ref))
  let body = tail.filter(Boolean).join(', ')
  if (ref.volume) body += `, ${ref.volume}`
  if (ref.issue) body += `(${ref.issue})`
  if (ref.pages) body += `: ${ref.pages}`
  let line = `${head} ${body}.`
  if (ref.doi) line += ` DOI: ${ref.doi}.`
  else if (ref.url) line += ` ${ref.url}.`
  return line.replace(/\s+/g, ' ').replace(/\.\.$/, '.').trim()
}

/** "First Last" → "Last, F."；中文名原样 */
function apaAuthor(name: string): string {
  const raw = name.trim()
  if (!raw || CJK.test(raw)) return raw
  const si = splitSurnameInitials(raw)
  if (si) return `${si.last}, ${si.initials.split('').map((c) => `${c}.`).join(' ')}`
  if (raw.includes(',')) {
    const [last, first] = raw.split(',')
    const initials = first
      .trim()
      .split(/[\s.-]+/)
      .filter(Boolean)
      .map((s) => `${s[0]?.toUpperCase() ?? ''}.`)
      .join(' ')
    return `${last.trim()}, ${initials}`.trim()
  }
  const parts = raw.split(/\s+/)
  if (parts.length === 1) return raw
  const last = parts[parts.length - 1]
  const initials = parts
    .slice(0, -1)
    .map((s) => `${s[0]?.toUpperCase() ?? ''}.`)
    .join(' ')
  return `${last}, ${initials}`
}

function apaAuthors(authors: string[]): string {
  const list = authors.slice(0, 20).map(apaAuthor).filter(Boolean)
  if (list.length === 0) return '佚名'
  if (list.length === 1) return list[0]
  if (list.length === 2) return `${list[0]}, & ${list[1]}`
  return `${list.slice(0, -1).join(', ')}, & ${list[list.length - 1]}`
}

/** APA 7 风格 */
export function formatApa(ref: PaperRef): string {
  const authors = apaAuthors(ref.authors)
  const year = yearOf(ref)
  const title = ref.title || '无题名'
  const bits: string[] = []
  if (ref.type === 'article') {
    bits.push(`${authors} (${year}). ${title}.`)
    const vol = ref.volume
      ? `*${ref.volume}*${ref.issue ? `(${ref.issue})` : ''}`
      : ref.issue
        ? `(${ref.issue})`
        : ''
    const journal = [ref.container, vol, ref.pages].filter(Boolean).join(', ')
    if (journal) bits.push(`${journal}.`)
  } else if (ref.type === 'book' || ref.type === 'phdthesis' || ref.type === 'mastersthesis') {
    bits.push(`${authors} (${year}). *${title}*.`)
    if (ref.publisher) bits.push(`${ref.publisher}.`)
  } else if (ref.type === 'inproceedings' || ref.type === 'incollection') {
    bits.push(`${authors} (${year}). ${title}.`)
    if (ref.container) bits.push(`In *${ref.container}*${ref.pages ? ` (pp. ${ref.pages})` : ''}.`)
    if (ref.publisher) bits.push(`${ref.publisher}.`)
  } else {
    bits.push(`${authors} (${year}). ${title}.`)
    if (ref.container) bits.push(`${ref.container}.`)
  }
  let line = bits.join(' ')
  if (ref.doi) line += ` https://doi.org/${ref.doi.replace(/^https?:\/\/doi\.org\//, '')}`
  else if (ref.url) line += ` ${ref.url}`
  return line.replace(/\s+/g, ' ').trim()
}

/** 五种常用参考文献样式：前两种数字制，后三种作者-年份制 */
export type CiteStyle = 'gbt' | 'apa' | 'mla' | 'chicago' | 'ieee'

/** 取姓：中文原名；英文 "Last, First" 取 Last，其余取最后一个词 */
function surnameOf(name: string): string {
  const raw = name.trim()
  if (!raw) return '佚名'
  if (CJK.test(raw)) return raw
  if (raw.includes(',')) return raw.split(',')[0].trim()
  const parts = raw.split(/\s+/)
  return parts[parts.length - 1]
}

/** MLA 文献表作者：第一作者「姓, 名」，其余「名 姓」 */
function mlaName(name: string, first: boolean): string {
  const raw = name.trim()
  if (!raw || CJK.test(raw)) return raw
  if (raw.includes(',')) return first ? raw : raw.split(',').slice(1).join(',').trim() + ' ' + raw.split(',')[0].trim()
  if (!first) return raw
  const parts = raw.split(/\s+/)
  if (parts.length === 1) return raw
  return `${parts[parts.length - 1]}, ${parts.slice(0, -1).join(' ')}`
}

function mlaAuthors(authors: string[]): string {
  const list = authors.map((a, i) => mlaName(a, i === 0)).filter(Boolean)
  if (!list.length) return '佚名'
  if (list.length === 1) return list[0]
  if (list.length === 2) return `${list[0]}, and ${list[1]}`
  return `${list[0]}, et al.`
}

/** MLA 9（作者-页码制，缺页码时只给作者） */
export function formatMla(ref: PaperRef): string {
  const authors = mlaAuthors(ref.authors)
  const title = ref.title || '无题名'
  const year = ref.year
  if (ref.type === 'book' || ref.type === 'phdthesis' || ref.type === 'mastersthesis') {
    return `${authors}. ${title}.${ref.publisher ? ` ${ref.publisher},` : ''}${year ? ` ${year}` : ''}.`
  }
  const bits = [`${authors}. "${title}."`]
  if (ref.container) bits.push(ref.container)
  if (ref.volume) bits.push(`vol. ${ref.volume}`)
  if (ref.issue) bits.push(`no. ${ref.issue}`)
  if (year) bits.push(String(year))
  if (ref.pages) bits.push(`pp. ${ref.pages}`)
  let line = bits[0]
  if (bits.length > 1) line += ` ${bits.slice(1).join(', ')}`
  if (!line.endsWith('.')) line += '.'
  if (ref.doi) line += ` https://doi.org/${ref.doi.replace(/^https?:\/\/doi\.org\//, '')}`
  else if (ref.url) line += ` ${ref.url}.`
  return line.replace(/\s+/g, ' ').trim()
}

/** Chicago 作者-年份制（参考书目） */
export function formatChicago(ref: PaperRef): string {
  const authors = mlaAuthors(ref.authors)
  const title = ref.title || '无题名'
  const year = yearOf(ref)
  if (ref.type === 'book' || ref.type === 'phdthesis' || ref.type === 'mastersthesis') {
    return `${authors}. ${year}. ${title}.${ref.publisher ? ` ${ref.publisher}` : ''}.`
  }
  const bits = [`${authors}. ${year}. "${title}."`]
  if (ref.container) {
    const vol = [ref.volume, ref.issue ? `(${ref.issue})` : ''].filter(Boolean).join(' ')
    bits.push(`${ref.container}${vol ? ` ${vol}` : ''}${ref.pages ? `: ${ref.pages}` : ''}.`)
  }
  let line = bits.join(' ')
  if (ref.doi) line += ` https://doi.org/${ref.doi.replace(/^https?:\/\/doi\.org\//, '')}`
  else if (ref.url) line += ` ${ref.url}`
  return line.replace(/\s+/g, ' ').trim()
}

/** IEEE：名缩写在前、姓在后 */
function ieeeAuthors(authors: string[]): string {
  const names = authors.map((raw) => {
    const name = raw.trim()
    if (!name || CJK.test(name)) return name
    if (name.includes(',')) {
      const [last, first] = name.split(',')
      const ini = first
        .trim()
        .split(/[\s.-]+/)
        .filter(Boolean)
        .map((s) => `${s[0]?.toUpperCase()}.`)
        .join(' ')
      return `${ini} ${last.trim()}`.trim()
    }
    const parts = name.split(/\s+/)
    if (parts.length === 1) return name
    const ini = parts
      .slice(0, -1)
      .map((s) => `${s[0]?.toUpperCase()}.`)
      .join(' ')
    return `${ini} ${parts[parts.length - 1]}`
  })
  if (!names.length) return '佚名'
  if (names.length === 1) return names[0]
  if (names.length === 2) return `${names[0]} and ${names[1]}`
  return `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`
}

/** IEEE（顺序编码制） */
export function formatIeee(ref: PaperRef, index: number): string {
  const authors = ieeeAuthors(ref.authors)
  const title = ref.title || 'Untitled'
  const tail: string[] = []
  if (ref.container) tail.push(ref.container)
  if (ref.volume) tail.push(`vol. ${ref.volume}`)
  if (ref.issue) tail.push(`no. ${ref.issue}`)
  if (ref.pages) tail.push(`pp. ${ref.pages}`)
  if (ref.year) tail.push(ref.year)
  let line = `[${index}] ${authors}, "${title},"`
  if (tail.length) line += ` ${tail.join(', ')}`
  line = line.replace(/,\s*$/, '') + '.'
  if (ref.doi) line += ` doi: ${ref.doi}.`
  else if (ref.url) line += ` [Online]. Available: ${ref.url}`
  return line.replace(/\s+/g, ' ').trim()
}

export function formatRef(ref: PaperRef, style: CiteStyle, index: number): string {
  if (style === 'gbt') return formatGbt(ref, index)
  if (style === 'ieee') return formatIeee(ref, index)
  if (style === 'mla') return formatMla(ref)
  if (style === 'chicago') return formatChicago(ref)
  return formatApa(ref)
}

/** 正文引用标记：数字制给 [1]，作者-年份制给 (Smith et al., 2020) */
export function makeCiteLabeler(
  doc: PaperDoc,
  style: CiteStyle,
  numbers: Map<string, number>
): (keys: string[]) => string {
  const byKey = new Map((doc.refs ?? []).map((r) => [r.key, r]))
  const numeric = style === 'gbt' || style === 'ieee'
  return (keys: string[]): string => {
    if (numeric) {
      const nums = [...new Set(keys.map((k) => numbers.get(k) ?? 0).filter((n) => n > 0))].sort((a, b) => a - b)
      const missing = keys.filter((k) => !numbers.has(k)).map((k) => `?${k}`)
      if (!nums.length) return missing.length ? `[${missing.join(',')}]` : ''
      if (style === 'ieee') {
        return nums.map((n) => `[${n}]`).join(', ') + (missing.length ? `, [${missing.join(',')}]` : '')
      }
      // GB/T：连续编号压成区间，[1,2,3,5] → [1-3,5]
      const parts: string[] = []
      for (let i = 0; i < nums.length; i++) {
        let j = i
        while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++
        parts.push(j - i >= 2 ? `${nums[i]}-${nums[j]}` : nums.slice(i, j + 1).join(','))
        i = j
      }
      if (missing.length) parts.push(missing.join(','))
      return `[${parts.join(',')}]`
    }
    const parts = keys.map((k) => {
      const ref = byKey.get(k)
      if (!ref) return `?${k}`
      const first = ref.authors?.[0] ?? ''
      const surname = surnameOf(first)
      const more = ref.authors?.length ?? 0
      if (style === 'mla') {
        if (more === 1) return surname
        if (more === 2) return `${surname} and ${surnameOf(ref.authors[1])}`
        return `${surname} et al.`
      }
      const names =
        more <= 1
          ? surname
          : more === 2
            ? `${surname} & ${surnameOf(ref.authors[1])}`
            : `${surname} et al.`
      return style === 'chicago' ? `${names} ${yearOf(ref)}` : `${names}, ${yearOf(ref)}`
    })
    if (!parts.length) return ''
    return `(${parts.join('; ')})`
  }
}

/** 参考文献表顺序：数字制按正文出现，作者-年份制按第一作者字母序 */
export function orderRefs(doc: PaperDoc, style: CiteStyle, numbers: Map<string, number>): string[] {
  const keys = [...numbers.keys()]
  if (style === 'gbt' || style === 'ieee') return keys
  const byKey = new Map((doc.refs ?? []).map((r) => [r.key, r]))
  return keys.sort((a, b) => {
    const ra = byKey.get(a)
    const rb = byKey.get(b)
    const sa = surnameOf(ra?.authors?.[0] ?? '').toLowerCase()
    const sb = surnameOf(rb?.authors?.[0] ?? '').toLowerCase()
    return sa.localeCompare(sb) || String(ra?.year ?? '').localeCompare(String(rb?.year ?? ''))
  })
}

function bibName(name: string): string {
  const raw = name.trim()
  if (!raw || CJK.test(raw)) return raw
  const si = splitSurnameInitials(raw)
  if (si) return `${si.last}, ${si.initials.split('').map((c) => `${c}.`).join(' ')}`
  if (raw.includes(',')) return raw
  const parts = raw.split(/\s+/)
  if (parts.length === 1) return raw
  const last = parts[parts.length - 1]
  const initials = parts
    .slice(0, -1)
    .map((s) => `${s[0]?.toUpperCase() ?? ''}.`)
    .join(' ')
  return `${last}, ${initials}`
}

/** 把 ref 还原成一条 BibTeX，导出 .bib 用 */
export function toBibtex(ref: PaperRef): string {
  const rows: string[] = []
  const add = (name: string, value: string): void => {
    if (value) rows.push(`  ${name} = {${value}}`)
  }
  add('title', ref.title)
  if (ref.authors.length) add('author', ref.authors.map(bibName).filter(Boolean).join(' and '))
  add(ref.type === 'article' ? 'journal' : 'booktitle', ref.container)
  add('year', ref.year)
  add('volume', ref.volume)
  add('number', ref.issue)
  add('pages', ref.pages.replace(/–/g, '--'))
  add('publisher', ref.publisher)
  add('doi', ref.doi)
  add('url', ref.url)
  return `@${ref.type}{${ref.key},\n${rows.join(',\n')}\n}`
}

/** 导出 .bib 全文：正文引用到但文献表里没有的 key 也补一条占位，免得 LaTeX 编不过 */
export function paperToBib(doc: PaperDoc): string {
  const refs = doc.refs ?? []
  const have = new Set(refs.map((r) => r.key))
  const parts = refs.map(toBibtex)
  const missing: string[] = []
  for (const key of citedKeys([...(doc.sections ?? []).map((s) => s.content), doc.abstract ?? ''].join('\n'))) {
    if (!key.trim()) continue
    if (!have.has(key) && !missing.includes(key)) missing.push(key)
  }
  for (const key of missing) {
    parts.push(`@misc{${key},\n  title = {（文献表里没有这一条：${key}）},\n  note = {正文引用了 ${key}，导出时自动补的占位}\n}`)
  }
  return parts.join('\n\n') + '\n'
}

// ---------- 核验 ----------
export interface CheckItem {
  level: 'error' | 'warn' | 'info'
  code: string
  message: string
  /** 这条问题落在哪：章节 id、文献 key，或 'abstract' */
  target?: string
  /** 问题所在的原文片段：界面据此在正文里定位（v11 B-05） */
  quote?: string
}

/** 没有来源的数字：待核实清单的一行（v11 B-04 / B-05） */
export interface UnsourcedNumber {
  /** 落在哪一节；摘要用 'abstract' */
  sectionId: string
  sectionTitle: string
  /** 命中的统计片段，如 r=0.73 */
  quote: string
  /** 所在的句子 */
  sentence: string
  /** 片段在该节正文里的起始位置 */
  index: number
}

export interface CheckResult {
  stats: { sections: number; empty: number; chars: number; citations: number; refs: number; cited: number }
  issues: CheckItem[]
  /** 逐条的「数字没有来源」，给待核实清单用；issues 里只按节汇总 */
  unsourced: UnsourcedNumber[]
}

export async function checkPaper(doc: PaperDoc): Promise<CheckResult> {
  const refs = doc.refs ?? []
  const byKey = new Map(refs.map((r) => [r.key, r]))
  const numbers = numberCitations(doc)
  const issues: CheckItem[] = []
  const empty = (doc.sections ?? []).filter((s) => !s.content.replace(/\s/g, ''))
  const allText = [...(doc.sections ?? []).map((s) => s.content), doc.abstract].join('\n')

  // 1. 正文引用了不存在的文献
  const missing = new Map<string, number>()
  for (const sec of doc.sections ?? []) {
    for (const key of citedKeys(sec.content)) {
      if (!byKey.has(key)) missing.set(key, (missing.get(key) ?? 0) + 1)
    }
  }
  for (const [key, n] of missing) {
    issues.push({ level: 'error', code: 'missing-ref', message: `正文引用了 [@${key}]，但文献表里没有这条（出现 ${n} 次）`, target: key })
  }

  // 2. 文献表里有但从没被引用
  for (const ref of refs) {
    if (!numbers.has(ref.key)) {
      issues.push({ level: 'warn', code: 'orphan-ref', message: `文献 ${ref.key} 没有被正文引用`, target: ref.key })
    }
  }

  // 3. 著录项不全
  for (const ref of refs) {
    const lacks: string[] = []
    if (!ref.authors.length) lacks.push('作者')
    if (!ref.title) lacks.push('题名')
    if (!ref.year) lacks.push('年份')
    if (ref.type === 'article' && !ref.container) lacks.push('刊名')
    if (ref.type === 'inproceedings' && !ref.container) lacks.push('会议名')
    if (lacks.length) {
      issues.push({ level: 'warn', code: 'incomplete-ref', message: `${ref.key} 缺 ${lacks.join('、')}`, target: ref.key })
    }
  }

  // 4. 结构检查
  for (const sec of empty) {
    issues.push({ level: 'info', code: 'empty-section', message: `「${sec.title}」还没有正文`, target: sec.id })
  }
  if (!doc.abstract.trim()) issues.push({ level: 'warn', code: 'no-abstract', message: '摘要还是空的' })
  if (doc.keywords.length < 3) issues.push({ level: 'info', code: 'few-keywords', message: `关键词 ${doc.keywords.length} 个，建议 3–6 个` })
  if (doc.sections.length === 0) issues.push({ level: 'error', code: 'no-section', message: '还没有任何章节' })

  // 5. 只引了编号却没写文献表的极端情况
  if (refs.length === 0 && citedKeys(allText).length > 0) {
    issues.push({ level: 'error', code: 'no-ref', message: '正文有引用标记，但文献表为空，先导入 BibTeX' })
  }

  // 6. 模板自带的检查规则：摘要区间、必备章节、文献下限
  const tpl = await findTemplate(doc.templateId)
  if (tpl) {
    const absChars = countPlainChars(doc.abstract)
    const [lo, hi] = tpl.rules.abstractRange
    if (hi > 0 && (absChars < lo || absChars > hi)) {
      issues.push({
        level: 'warn',
        code: 'tpl-abstract',
        message: `摘要 ${absChars} 字，模板「${tpl.name}」要求 ${lo}–${hi} 字`
      })
    }
    for (const need of tpl.rules.required) {
      const has = doc.sections.some((s) => s.title.toLowerCase().includes(need.toLowerCase()))
      if (!has) {
        issues.push({ level: 'warn', code: 'tpl-required', message: `模板要求有「${need}」这一节，当前没有` })
      }
    }
    if (doc.refs.length < tpl.rules.minRefs) {
      issues.push({
        level: 'info',
        code: 'tpl-refs',
        message: `模板建议至少 ${tpl.rules.minRefs} 条文献，当前 ${doc.refs.length} 条`
      })
    }
  }

  // 7. 文风 lint（v9 §4.3）：禁用语只标红，不自动改写；按短语聚合，避免一屏几十条
  const lintMap = new Map<string, { why: string; sections: string[] }>()
  for (const sec of doc.sections ?? []) {
    for (const hit of lintProse(sec.content)) {
      const cur = lintMap.get(hit.phrase) ?? { why: hit.why, sections: [] }
      if (!cur.sections.includes(sec.title)) cur.sections.push(sec.title)
      lintMap.set(hit.phrase, cur)
    }
  }
  for (const [phrase, info] of lintMap) {
    issues.push({
      level: 'warn',
      code: 'lint-prose',
      message: `禁用语「${phrase}」（${info.why}）：${info.sections.join('、')}`,
      target: phrase
    })
  }

  // 9. 重复检测（v9 §4.4）：相邻段重合超阈值只改那一段，不重写整节
  for (const sec of doc.sections ?? []) {
    const dups = duplicateParagraphs(sec.content)
    for (const idx of dups.slice(0, 5)) {
      issues.push({
        level: 'warn',
        code: 'dup-paragraph',
        message: `「${sec.title}」第 ${idx + 1} 段与前面的内容高度重复，建议改写这一段`,
        target: sec.id
      })
    }
  }

  // 8. 一致性（v9 §4.4）：图表编号、自称混用；引用缺失已在上面的 missing-ref 报过，这里不重复
  for (const issue of consistencyIssues(
    (doc.sections ?? []).map((s) => ({ id: s.id, title: s.title, content: s.content })),
    refs.map((r) => r.key)
  )) {
    if (issue.kind === '引用') continue
    issues.push({
      level: 'warn',
      code: 'consistency',
      message: issue.detail,
      target: issue.sectionId || undefined
    })
  }

  // 10. 字数契约（v11 B-04）：节是唯一的字数契约单位。超出上限要点名，不能只字面上「验收通过」
  for (const sec of doc.sections ?? []) {
    if (!sec.contract || !sec.content.trim()) continue
    const contract = normalizeSectionContract(sec.contract)
    const actual = countPlainChars(sec.content)
    if (actual > contract.maxChars) {
      issues.push({
        level: 'warn',
        code: 'length-over',
        message: `「${sec.title}」${actual} 字，超出契约上限 ${contract.maxChars} 字（目标 ${contract.targetChars}）`,
        target: sec.id
      })
    } else if (actual < contract.minChars) {
      issues.push({
        level: 'info',
        code: 'length-short',
        message: `「${sec.title}」${actual} 字，低于契约下限 ${contract.minChars} 字（目标 ${contract.targetChars}）`,
        target: sec.id
      })
    }
  }

  // 11. 无来源的统计（v11 B-04）：句子里有统计类数字，却没有任何引用标记
  const unsourced: UnsourcedNumber[] = []
  const collect = (sectionId: string, sectionTitle: string, text: string): void => {
    for (const s of unsourcedStats(text)) unsourced.push({ sectionId, sectionTitle, quote: s.quote, sentence: s.sentence, index: s.index })
  }
  for (const sec of doc.sections ?? []) collect(sec.id, sec.title, sec.content)
  if (doc.abstract.trim()) collect('abstract', '摘要', doc.abstract)
  const bySection = new Map<string, UnsourcedNumber[]>()
  for (const u of unsourced) bySection.set(u.sectionId, [...(bySection.get(u.sectionId) ?? []), u])
  for (const [sectionId, list] of bySection) {
    const shown = list.slice(0, 6).map((u) => u.quote).join('、')
    issues.push({
      level: 'warn',
      code: 'unsourced-stat',
      message: `「${list[0].sectionTitle}」有 ${list.length} 处数字没有来源：${shown}${list.length > 6 ? ' 等' : ''}`,
      target: sectionId,
      quote: list[0].quote
    })
  }

  // 12. 段内重复（v11 B-04）：同一段里隔了几个字又把一句话说了一遍（相邻段的重复由第 9 项负责）
  for (const sec of doc.sections ?? []) {
    for (const rep of intraParagraphRepeats(sec.content, doc.lang).slice(0, 5)) {
      issues.push({
        level: 'warn',
        code: 'dup-in-paragraph',
        message: `「${sec.title}」第 ${rep.paragraph} 段里重复出现了「${rep.quote}」`,
        target: sec.id,
        quote: rep.quote
      })
    }
  }

  return {
    stats: {
      sections: doc.sections.length,
      empty: empty.length,
      chars: countChars(doc),
      citations: [...numbers.keys()].length,
      refs: refs.length,
      cited: refs.filter((r) => numbers.has(r.key)).length
    },
    issues,
    unsourced
  }
}

// ---------- 导出 ----------

function heading(level: number): string {
  return '#'.repeat(Math.min(6, 1 + level))
}

export function paperToMarkdown(doc: PaperDoc, style: CiteStyle, scope: 'full' | 'body' | 'refs' = 'full'): string {
  const numbers = numberCitations(doc)
  const order = orderRefs(doc, style, numbers)
  const label = makeCiteLabeler(doc, style, numbers)
  const refMap = paperCrossRefMap(doc)
  const refsByKey = new Map(doc.refs.map((r) => [r.key, r]))
  const lines: string[] = []

  if (scope !== 'refs') {
    lines.push(`# ${doc.title}`, '')
    if (doc.author) {
      lines.push(doc.author + (doc.affiliation ? `　${doc.affiliation}` : ''), '')
    }
    if (doc.abstract.trim()) {
      lines.push(`**摘要**　${doc.abstract.trim()}`, '')
    }
    if (doc.keywords.length) {
      lines.push(`**关键词**　${doc.keywords.join('；')}`, '')
    }

    // 序号由用户自己写进标题，导出不再补号，保证「编辑区看到什么，导出就是什么」
    for (const sec of doc.sections) {
      lines.push(`${heading(sec.level)} ${sec.title}`, '')
      if (sec.content.trim())
        lines.push(toMarkdown(renderCitations(resolvePaperRefs(sec.content.trim(), refMap), numbers, label)), '')
    }
  }

  if (scope !== 'body') {
    lines.push('## 参考文献', '')
    order.forEach((key, i) => {
      const ref = refsByKey.get(key)
      if (!ref) {
        lines.push(`${i + 1}. 缺失条目 ${key}`, '')
        return
      }
      const numeric = style === 'gbt' || style === 'ieee'
      lines.push(numeric ? formatRef(ref, style, i + 1) : `- ${formatRef(ref, style, i + 1)}`, '')
    })
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
}

/** LaTeX 特殊字符转义；正文里的标记由 texInline 逐段处理，不走整段替换 */
function texEsc(s: string): string {
  return String(s ?? '')
    .replace(/\\/g, '\\textbackslash{}')
    .replace(/([&%$#_{}])/g, '\\$1')
    .replace(/~/g, '\\textasciitilde{}')
    .replace(/\^/g, '\\textasciicircum{}')
}

function texInline(inl: Inline[]): string {
  return inl
    .map((n) => {
      switch (n.t) {
        case 'text':
          return texEsc(n.v)
        case 'bold':
          return `\\textbf{${texEsc(n.v)}}`
        case 'italic':
          return `\\emph{${texEsc(n.v)}}`
        case 'sup':
          return `\\textsuperscript{${texEsc(n.v)}}`
        case 'sub':
          return `\\textsubscript{${texEsc(n.v)}}`
        case 'code':
          return `\\texttt{${texEsc(n.v)}}`
        case 'math':
          return `$${n.v}$`
        case 'cite': {
          // 空 key（比如刚敲了 [@] 还没填）不落地成 \cite{}
          const keys = n.keys.map((k) => k.replace(/[^\w:.\-]/g, '')).filter(Boolean)
          return keys.length ? `\\cite{${keys.join(',')}}` : ''
        }
        default:
          return ''
      }
    })
    .join('')
}

/** 段落 → LaTeX 环境：列表/引用块/表格/代码块/独立公式都按真正的环境输出，不再原样透传 Markdown */
function texBlocks(text: string): string {
  const out: string[] = []
  for (const b of parseBlocks(text)) {
    if (b.t === 'p') {
      out.push(texInline(b.inl))
    } else if (b.t === 'ul' || b.t === 'ol') {
      const env = b.t === 'ul' ? 'itemize' : 'enumerate'
      out.push(
        [`\\begin{${env}}`, ...b.items.map((it) => `  \\item ${texInline(it)}`), `\\end{${env}}`].join('\n')
      )
    } else if (b.t === 'quote') {
      out.push(`\\begin{quote}\n${texInline(b.inl)}\n\\end{quote}`)
    } else if (b.t === 'code') {
      out.push(`\\begin{verbatim}\n${b.v}\n\\end{verbatim}`)
    } else if (b.t === 'math') {
      out.push(`\\[\n${b.v}\n\\]`)
    } else if (b.t === 'table') {
      const width = Math.max(...b.rows.map((r) => r.length), 1)
      const line = (cells: Inline[][], bold = false): string =>
        Array.from({ length: width }, (_, i) => {
          const c = cells[i] ? texInline(cells[i]) : ''
          return bold && c ? `\\textbf{${c}}` : c
        }).join(' & ') + ' \\\\'
      const [head, ...rest] = b.rows
      const body = [
        `\\begin{table}[htbp]`,
        `\\centering`,
        `\\begin{tabular}{${'|' + Array.from({ length: width }, () => 'l').join('|') + '|'}}`,
        `\\hline`,
        head ? line(head, true) : '',
        `\\hline`,
        ...rest.map((r) => line(r)),
        `\\hline`,
        `\\end{tabular}`,
        `\\end{table}`
      ].filter(Boolean)
      out.push(body.join('\n'))
    }
  }
  return out.join('\n\n')
}

export function paperToLatex(doc: PaperDoc, bibBase = 'refs'): string {
  const body = doc.sections
    .map((sec) => {
      const cmd = sec.level === 1 ? 'section' : sec.level === 2 ? 'subsection' : 'subsubsection'
      const content = sec.content.trim() ? texBlocks(sec.content.trim()) : ''
      return `\\${cmd}{${texEsc(sec.title)}}\n\n${content}\n`
    })
    .join('\n')
  return [
    `% 由黑猫导出（${new Date().toLocaleString('zh-CN')}）`,
    `\\documentclass[UTF8]{ctexart}`,
    `\\usepackage{geometry}`,
    `\\usepackage{hyperref}`,
    `\\geometry{a4paper,left=2.5cm,right=2.5cm,top=2.5cm,bottom=2.5cm}`,
    `\\title{${texEsc(doc.title)}}`,
    `\\author{${texEsc(doc.author)}}`,
    `\\date{\\today}`,
    '',
    '\\begin{document}',
    '\\maketitle',
    doc.abstract.trim() ? `\\begin{abstract}\n${texEsc(doc.abstract.trim())}\n\\end{abstract}` : '',
    body,
    `\\bibliographystyle{plain}`,
    `\\bibliography{${bibBase || 'refs'}}`,
    '\\end{document}',
    ''
  ]
    .filter((s) => s !== '')
    .join('\n')
}

/** 导出时给一个安全的默认文件名 */
export function safeFileName(title: string): string {
  return (title || '论文').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60)
}

// ---------- 分节写作 ----------

export interface WriteRequest {
  /** 显式选择自主只读取材/写作；缺省保留固定分块流式。 */
  workflow?: 'fixed' | 'autonomous'
  /** 'resume' = 接着本节现有正文续写，只产出新增部分（v9 §4.5 断点继续） */
  mode?: 'resume'
  doc: PaperDoc
  sectionId: string
  instruction: string
  words: number
}

function refLines(doc: PaperDoc): string {
  return doc.refs
    .slice(0, 80)
    .map((r) => `- ${r.key}｜${r.authors[0] ?? '佚名'} ${r.year || ''}｜${r.title}`)
    .join('\n')
}

function outlineLines(doc: PaperDoc): string {
  return doc.sections.map((s) => `${'  '.repeat(s.level - 1)}${s.title}（${s.status === 'done' ? '已成稿' : s.status === 'draft' ? '草稿' : '未写'}）`).join('\n')
}

/** 把这一节挂的译文段 / 素材拼成简短证据包；读不到就跳过，不阻塞写作 */
async function evidencePack(sec: PaperSection | undefined, doc: PaperDoc): Promise<string> {
  const sources = sec?.sources ?? []
  if (!sources.length) return ''
  const snippets = await listSnippets(doc.projectId || undefined).catch(() => [])
  const out: string[] = []
  for (const s of sources.slice(0, 12)) {
    if (s.snippetId) {
      const sn = snippets.find((x) => x.id === s.snippetId)
      if (sn?.text) {
        out.push(`【素材】${sn.text.slice(0, 1200)}${sn.original ? `\n（原文）${sn.original.slice(0, 600)}` : ''}`)
      }
      continue
    }
    if (s.docId && typeof s.segIndex === 'number') {
      const d = await readDoc(s.docId).catch(() => null)
      if (!d) continue
      const src = splitSegments(d.text)[s.segIndex] ?? ''
      const dst = d.out[s.segIndex] ?? ''
      if (!src && !dst) continue
      out.push(`【译文段】${(dst || src).slice(0, 1200)}${dst ? `\n（原文）${src.slice(0, 600)}` : ''}`)
    }
  }
  return out.join('\n---\n').slice(0, 8000)
}

/** 一条证据在「资料」面板里的样子（v11 B-05） */
export interface SourceView {
  key: string
  label: string
  /** 用来和正文数字比对的文字：译文段是译文加原文，素材是素材正文 */
  text: string
  /** 译文段可以跳回翻译页核对 */
  canOpen: boolean
  /** 跳回翻译页要用的定位信息 */
  docId?: string
  segIndex?: number
  excerpt: string
}

/** 把一节挂的证据逐条取出来：界面据此显示「本节资料」，并把正文里的数字对回出处 */
export async function paperSources(projectId: string | undefined, sources: PaperSource[] | undefined): Promise<SourceView[]> {
  const list = (sources ?? []).slice(0, 12)
  if (!list.length) return []
  const snippets = await listSnippets(projectId || undefined).catch(() => [])
  const out: SourceView[] = []
  for (const [i, s] of list.entries()) {
    if (s.snippetId) {
      const sn = snippets.find((x) => x.id === s.snippetId)
      if (!sn?.text) continue
      out.push({
        key: `sn-${s.snippetId}-${i}`,
        label: sn.text.replace(/\s+/g, ' ').slice(0, 40),
        text: `${sn.text}\n${sn.original ?? ''}`,
        canOpen: false,
        excerpt: sn.text.slice(0, 260)
      })
      continue
    }
    if (s.docId && typeof s.segIndex === 'number') {
      const d = await readDoc(s.docId).catch(() => null)
      if (!d) continue
      const src = splitSegments(d.text)[s.segIndex] ?? ''
      const dst = d.out[s.segIndex] ?? ''
      if (!src && !dst) continue
      out.push({
        key: `doc-${s.docId}-${s.segIndex}`,
        label: s.label || `译文段 #${s.segIndex + 1}`,
        text: `${dst}\n${src}`,
        canOpen: true,
        docId: s.docId,
        segIndex: s.segIndex,
        excerpt: (dst || src).slice(0, 260)
      })
    }
  }
  return out
}

/**
 * 论据台账（v9 §4.4）：前面各节写过的核心论点与引用 key。
 * 长篇不重复只能靠台账——不把前面每节全文塞进来，只给事实摘要。
 */
function ledgerLines(doc: PaperDoc, exceptId: string): string {
  const lines: string[] = []
  for (const s of doc.sections ?? []) {
    if (s.id === exceptId) continue
    const content = String(s.content ?? '').trim()
    if (!content) continue
    const firstPara = content.split(/\n{2,}/)[0] ?? ''
    const firstSentence = (firstPara.split(/(?<=[。！？.!?])/)[0] ?? '').trim().slice(0, 90)
    const keys = citedKeys(content).slice(0, 8)
    if (!firstSentence && !keys.length) continue
    lines.push(
      `- 「${s.title}」${firstSentence}${keys.length ? `（已引用 ${keys.map((k) => `[@${k}]`).join(' ')}）` : ''}`
    )
  }
  return lines.slice(-10).join('\n')
}

function writePrompt(
  req: WriteRequest,
  evidence = '',
  glossary: { src: string; dst: string }[] = [],
  /** 续写时传入「还差多少字」算出的契约（v11 B-02）；不传就按小节契约 */
  contractOverride?: SectionContract
): { head: string; body: string } {
  const { doc, sectionId, instruction, words } = req
  const idx = doc.sections.findIndex((s) => s.id === sectionId)
  const sec = doc.sections[idx]
  const contract = contractOverride ?? normalizeSectionContract(sec?.contract ?? { targetChars: words })
  const budget = compileSectionBudget(contract.targetChars, doc.lang)
  const resume = req.mode === 'resume'
  const brief = contract.brief
  const prev = doc.sections
    .slice(0, Math.max(0, idx))
    .filter((s) => s.content.trim())
    .slice(-1)[0]
  const lang = doc.lang === 'en' ? '英文（English）' : '中文'
  const head = [
    `你就是这篇${doc.lang === 'en' ? '英文学术论文' : '中文学术论文'}的作者，正在写其中的一节；用作者本人的口吻直接写正文。`,
    `输出语言：${lang}；学术书面语，避免口语、避免营销腔。`,
    '',
    `论文题目：${doc.title}`,
    doc.abstract.trim() ? `摘要：${doc.abstract.trim().slice(0, 700)}` : '',
    doc.keywords.length ? `关键词：${doc.keywords.join('、')}` : '',
    '',
    '全文大纲：',
    outlineLines(doc),
    '',
    `本次要写的是：${sec?.title ?? '当前章节'}`,
    resume
      ? `本次是续写：只需新增约 ${contract.targetChars} 字，可接受区间 ${contract.minChars}–${contract.maxChars}；不得先写长再压缩。`
      : `本节契约：目标 ${contract.targetChars} 字，可接受区间 ${contract.minChars}–${contract.maxChars}；不得先写长再压缩。`,
    `段落预算（必须逐段落到位，每段不得超过硬上限）：${budget.blocks.map((b) => `第 ${b.index} 段 ${b.target} 字（≤${b.max}）`).join('；')}`,
    brief?.thesis ? `本节中心论点：${brief.thesis}` : '',
    brief?.mustCover?.length ? `必须覆盖：${brief.mustCover.join('；')}` : '',
    brief?.avoid?.length ? `禁止写：${brief.avoid.join('；')}` : '',
    brief?.requiredRefs?.length ? `必须引用：${brief.requiredRefs.map((k) => `[@${k}]`).join(' ')}` : '',
    brief?.reader ? `目标读者：${brief.reader}` : '',
    brief?.tone ? `语气：${brief.tone}` : '',
    prev ? `上一节「${prev.title}」结尾：${prev.content.trim().slice(-400)}` : '',
    '',
    doc.refs.length
      ? `可引用的文献（只能在正文里用 [@key] 标注，key 必须来自下表，不得编造）：\n${refLines(doc)}`
      : '文献表为空：这一节不要写引用标记，也不要编造文献；需要引证的地方写「（待补文献）」，其余照常写。',
    glossary.length
      ? `术语表（作者在翻译/写作里定下的译法，出现即照此写，不要另造译名）：\n${glossary
          .slice(0, 60)
          .map((g) => `${g.src} → ${g.dst}`)
          .join('\n')}`
      : '',
    evidence ? `\n这一节挂着的证据（作者从译文/素材里挑的，内容以它为准，不得与它矛盾）：\n${evidence}\n` : '',
    '',
    '正例片段（只看密度与骨架：论点句 → 证据 → 限定/反例；不要照抄内容）：',
    '例 1：2019—2023 年某市 312 家制造业企业的面板数据显示，数字化投入强度每提高 1 个标准差，全要素生产率提高约 0.14 个标准差（[@li2022]）。这一效应在国有企业中明显偏弱，预算软约束会削弱技术投入的边际回报，因此结论不能直接推广到全部所有制类型。',
    '例 2：18 位县域电商从业者中，14 位把物流时效列为首要约束（访谈记录 A-07、A-11）。与之相对，平台流量规则不透明并未直接抑制进入，而是通过抬高试错成本改变了经营者的品类选择——这一点与既有研究“规则透明度决定进入率”的判断并不一致。',
    '',
    '写作要求：',
    `1. 只输出这一节的正文，不要重复节标题，不要输出参考文献表；不要写“我先查看材料/资料”“以下是正文”这类过程说明。`,
    `2. 用受控标记写作：**粗体**、*斜体*、^上标^、~下标~、$行内公式$、$$独立公式$$；不要用 # 标题、不要用 HTML、不要用表格语法，正文以连贯段落为主。`,
    `3. 论断需要依据处，用 [@key] 引用上面的文献；没有依据就不要硬加引用。`,
    `4. 不编造实验数据、数字和结论；确实需要作者补的地方写「（待补实验数据）」。`,
    `5. 字数只对「${resume ? '本次新增的部分' : '这一节'}」负责：目标 ${budget.target} 字${doc.lang === 'en' ? `（英文按不含空格的字符数计，约合 ${Math.max(10, Math.round(budget.target / 6))} 个词）` : ''}，必须落在 ${budget.min}–${budget.max} 之间；按上面的段落预算逐段写，每段不得超过硬上限。**必须在完整的句子或段落处收尾，不要先写长再删，不要为凑字数重复，也不要写导语和总结套话**。`,
    `6. 每一段都必须落到一个可核验的具体项（数据、年份、案例、方法名、引用 key）；只写“具有重要意义”“受到广泛关注”这类空话的段落视为不合格。段落骨架：论点句 → 证据 → 限定条件或反例。`,
    `7. 以作者本人的口吻写：用“本文”“本研究”“笔者认为”直接陈述研究问题、方法、结果与判断；不要用“我们可以看到”“首先需要了解”“值得注意的是”“综上所述”这类面向读者的科普讲解口吻，不要解释学科常识，不要对读者说话。`,
    instruction.trim() ? `8. 作者补充要求：${instruction.trim()}` : '',
    '9. 无论材料多少都必须直接给出正文：没有文献/证据时按学科常识写正常的学术论述，不要拒写、不要向作者提问、不要只列“缺什么材料”，缺引证处写「（待补文献）」，缺数据处写「（待补实验数据）」。'
  ]
    .filter((s) => s !== '')
    .join('\n')
  return { head, body: req.mode === 'resume'
    ? `【续写】下面是本节已经写好的正文（末尾 800 字）。只输出从断点继续写出来的新内容：不要重述，不要重写全文，不要另起小标题，不要总结。\n\n${(sec?.content ?? '').trim().slice(-800)}`
    : sec?.content.trim()
      ? `本节已有草稿，请在此基础上重写或扩写：\n\n${sec.content}`
      : '从零开始写这一节。' }
}

function outlinePrompt(doc: PaperDoc): string {
  return [
    '你是学术写作助手。根据下面这篇论文的题目与摘要，给出一份章节大纲。',
    `论文题目：${doc.title}`,
    doc.abstract.trim() ? `摘要：${doc.abstract.trim().slice(0, 600)}` : '摘要：暂无',
    '',
    '要求：',
    '1. 只输出大纲，每行一节，用「1 引言」「1.1 问题定义」这样的编号开头。',
    '2. 一级 4–6 节，必要时给二级；中文论文用中文标题，英文论文用英文标题。',
    '3. 不要输出任何解释、不要空行以外的内容。'
  ].join('\n')
}

function isBlockedRequest(error: unknown): boolean {
  return (error as { retryable?: boolean } | null)?.retryable === false
}

type StreamPart = { ok: boolean; text: string; error: string; transient: boolean; thoughtOnly?: boolean }

/** 已有内容在流时，连续这么多秒没新字就算卡死 */
const IDLE_MS = 45000
/** 还没出第一个字时给端点多久（这类长上下文请求首字常常要 1–2 分钟） */
const FIRST_BYTE_MS = 150000

/** 把底层报错翻成能看懂的一句话，顺手标出「值不值得再试一次」 */
function describeError(raw: string, text: string): StreamPart {
  const msg = String(raw ?? '')
  if (/temporar|unavailable|overload|rate.?limit|try again later/i.test(msg) || /\b(429|500|502|503|504)\b/.test(msg)) {
    const code = msg.match(/\b(429|500|502|503|504)\b/)?.[1] ?? ''
    return {
      ok: false,
      text,
      error: `模型端点暂时不可用${code ? `（${code}）` : ''}：上游服务这次没接住请求。稍等一两分钟再点「生成」，或在「设置 → 模型与供应商」里换一个模型。${
        msg.length <= 160 ? ` 原始信息：${msg}` : ''
      }`,
      transient: true
    }
  }
  if (/401|403|invalid.*key|unauthor/i.test(msg)) {
    return { ok: false, text, error: `模型密钥无效或已过期：${msg}`, transient: false }
  }
  return { ok: false, text, error: msg || '模型请求失败', transient: false }
}

/**
 * 单次流式尝试。三道闸：
 * ① 用户停止 → 立刻 abort；② 连续 45 秒无输出 → 判卡死；③ 总时长到点 → 判超时。
 * 不管哪道闸，都会带着「已经收到的正文」返回，不会把写了一半的内容丢掉。
 */
async function streamOnce(
  cfg: LlmConfig,
  head: string,
  body: string,
  ms: number,
  temperature: number,
  maxTokens: number,
  outer: AbortSignal,
  onDelta?: (text: string) => void,
  onStatus?: (status: string, jobId?: string) => void,
  forceNoThinking = false
): Promise<StreamPart> {
  const local = new AbortController()
  const onAbort = (): void => local.abort()
  if (outer.aborted) local.abort()
  else outer.addEventListener('abort', onAbort, { once: true })

  const st: { reason: '' | 'idle' | 'deadline' } = { reason: '' }
  let lastBeat = Date.now()
  let seen = false
  const timer = setTimeout(() => {
    st.reason = 'deadline'
    local.abort()
  }, ms)
  const watch = setInterval(() => {
    const limit = seen ? IDLE_MS : FIRST_BYTE_MS
    if (Date.now() - lastBeat > limit) {
      st.reason = 'idle'
      local.abort()
    }
  }, 4000)
  let text = ''
  let thought = ''
  let stopReason = ''
  try {
    const stream = openStream({
      cfg,
      task: 'paper',
      messages: [{ role: 'user', content: `${head}\n\n-----\n\n${body}` }],
      maxTokens,
      temperature,
      signal: local.signal,
      disableThinking: forceNoThinking || (cfg.thinking ?? 'off') === 'off',
      reasoning: !forceNoThinking && cfg.thinking && cfg.thinking !== 'off' ? cfg.thinking : undefined,
      cacheRetention: (cfg.apiFormat ?? 'openai') === 'anthropic' ? 'long' : 'none'
    })
    const pump = (async (): Promise<void> => {
      for await (const event of stream as never as AsyncIterable<any>) {
        lastBeat = Date.now()
        seen = true
        if (event.type === 'text_delta') {
          const delta = String(event.delta ?? '')
          text += delta
          // 只发新增字符：渲染端累加。之前发累积全文，渲染端又整段替换，
          // 于是 60ms 一批地“跳块”。
          if (delta) onDelta?.(delta)
        }
        if (event.type === 'thinking_delta') thought += event.delta ?? ''
        if (event.type === 'deferred_wait') onStatus?.('模型转异步任务，正在等待结果…', String(event.jobId ?? ''))
        if (event.type === 'error') throw new Error(event.error?.errorMessage ?? '模型请求失败')
        if (event.type === 'done') {
          stopReason = String(event.message?.stopReason ?? event.reason ?? '')
          break
        }
      }
    })()
    // Timeout/idle abort the real request; do not settle while its iterator/accounting still runs.
    await pump
  } catch (err) {
    if (isBlockedRequest(err)) throw err
    const raw = String((err as Error)?.message ?? err)
    if (st.reason === 'idle') {
      return {
        ok: false,
        text,
        error: `模型 ${Math.round(IDLE_MS / 1000)} 秒没有输出新内容，已停止这次写作。已经写出来的部分保留在正文里。`,
        transient: true
      }
    }
    if (st.reason === 'deadline') {
      return {
        ok: false,
        text,
        error: `这次写作超过 ${Math.round(ms / 1000)} 秒仍未结束，已停止。已经写出来的部分保留在正文里。`,
        transient: true
      }
    }
    if (outer.aborted) return { ok: false, text, error: '已停止', transient: false }
    return describeError(raw, text)
  } finally {
    clearTimeout(timer)
    clearInterval(watch)
    outer.removeEventListener('abort', onAbort)
  }

  if (!text.trim() && thought.trim()) {
    // 绝不能把思考过程当正文写进论文：那会把“需要写…不要重复…”这类内心独白
    // 直接落进编辑器，字数还会翻几倍。交给上层关掉思考再试一次。
    return {
      ok: false,
      text: '',
      error: '模型这一轮只输出了思考过程，没有给出正文。正在关闭思考重试…',
      transient: true,
      thoughtOnly: true
    }
  }
  if (stopReason === 'length') {
    return {
      ok: false,
      text: text.trim(),
      error: '这次输出达到模型长度上限，已保留前半段。点「继续」可以接着往下写，或把本节拆成更小的段落。',
      transient: true
    }
  }
  return { ok: true, text: text.trim(), error: '', transient: false }
}

/**
 * 流式调用：只在「一个字都没收到」时才重试（端点偶发 503 很常见）；
 * 已经有正文的话，哪怕中途断了也直接把它交出去，不整段丢弃。
 * 请求受超时与空闲中止约束，返回前等待实际流与费用清理完成。
 */
async function streamText(
  cfg: LlmConfig,
  head: string,
  body: string,
  opts: { maxTokens: number; temperature: number; timeoutMs: number; signal: AbortSignal },
  onDelta?: (text: string) => void,
  onStatus?: (status: string, jobId?: string) => void
): Promise<string> {
  const deadline = Date.now() + opts.timeoutMs
  let last: StreamPart = { ok: false, text: '', error: '模型请求失败', transient: false }
  /** 上一轮只吐了思考没吐正文：下一轮强制关思考，别把内心独白当正文 */
  let noThinking = false
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const remain = deadline - Date.now()
    if (remain < 15000) break
    if (attempt > 0) {
      // 不在这里清空正文：上一次若已有内容就不会走到重试，能走到这里说明一个字都没收到
      await new Promise((r) => setTimeout(r, 1200))
      if (opts.signal.aborted) throw new Error('已停止')
    }
    last = await streamOnce(
      cfg,
      head,
      body,
      Math.min(remain, 180000),
      opts.temperature,
      opts.maxTokens,
      opts.signal,
      onDelta,
      onStatus,
      noThinking || last.thoughtOnly === true
    )
    noThinking = noThinking || last.thoughtOnly === true
    if (last.ok) return last.text
    // 已经有正文了：宁可交出这半篇，也不整段丢弃
    if (last.text.trim()) return last.text.trim()
    if (!last.transient) break
    if (deadline - Date.now() < 25000) break
  }
  throw new Error(last.error)
}

/**
 * 模型偶尔会把“我先查看材料/资料”“以下是正文”这类过程话写进正文。
 * 只在读取老数据时做一次清理；生成链路已改为「写作轮不给工具」，不再靠正则兜底。
 */
function stripProcessTalk(text: string): string {
  let t = String(text ?? '').trim()
  t = t.replace(/^```[a-zA-Z]*\s*\n?/, '').replace(/\n?```\s*$/, '').trim()
  for (let i = 0; i < 4; i += 1) {
    const before = t
    t = t
      .replace(
        /^(?:好的[，,]?|可以[，,]?|没问题[，,]?|明白[了。]?\s*)?(?:我(?:们)?(?:先|现在|接下来)?(?:查看|看|查|检索|梳理|阅读|分析|确认|检查|整理|找)[^。！？\n]{0,50}[。！？]\s*)/,
        ''
      )
      .replace(/^(?:I(?:'ll| will| need to| should)?\s+(?:check|look at|review|read|gather|examine|see)[^.!?\n]{0,100}[.!?]\s*)/i, '')
      .replace(/^(?:Let me\s+(?:check|look|review|read|gather|examine|see)[^.!?\n]{0,100}[.!?]\s*)/i, '')
      .replace(/^(?:以下是|下面是|如下是)(?:这一节的|本节的)?(?:正文|内容|草稿)[：:]\s*/, '')
      .replace(/^（?(?:以下|正文)约?\s*\d+\s*字[^）\n]*）?\s*/, '')
      .trim()
    if (t === before) break
  }
  return t.trim()
}

export { finalizeSectionText } from '../shared/paperText'

/** 模型有时会“讲条件”拒写（只列缺什么材料），这种回包不能当成正文 */
function looksRefusal(text: string): boolean {
  const t = String(text ?? '').trim()
  if (!t) return true
  if (t.length > 600) return false
  return /(材料|文献|证据|信息|资料)[^。\n]{0,10}(不足|为空|缺失|不够)|无法(动笔|撰写|完成|下笔)|请(先)?(提供|补充)/.test(t)
}

const ANTI_REFUSAL = [
  '补充要求：上一版没有给出正文，只说了缺少什么材料。现在直接写这一节正文，',
  '不解释、不提问、不列清单、不总结缺什么；没有文献就不写引用标记，',
  '缺引证处写「（待补文献）」，缺数据处写「（待补实验数据）」。'
].join('')

export interface WriteResult {
  ok: boolean
  text?: string
  error?: string
  /** 单节验收结果（v9 §4.2）：±10% + 完整句 + 必引 + 术语；只提示，不拦保存 */
  accept?: { target: number; actual: number; ok: boolean; ratio: number; issues?: string[] }
}

function tailOf(s: string, n: number): string {
  const t = String(s ?? '').trim()
  return t.length <= n ? t : t.slice(t.length - n)
}

/** 结尾是不是停在半句：没有句末标点（逗号、顿号不算说完） */
function openEnded(text: string): boolean {
  const s = String(text ?? '').replace(/```[a-zA-Z]*\s*$/, '').trimEnd()
  if (!s) return false
  return !/[。！？；…：」』”"'）)\]】.!?;:]\s*$/.test(s)
}

/** 断在句子中间：没有终止标点，且不是表格/公式的收尾 */
function looksTruncated(text: string): boolean {
  const s = String(text ?? '').replace(/```[a-zA-Z]*\s*$/, '').trimEnd()
  if (s.length < 160) return false
  return openEnded(s)
}

const lastSentenceEnd = (s: string): number =>
  Math.max(
    s.lastIndexOf('。'),
    s.lastIndexOf('！'),
    s.lastIndexOf('？'),
    s.lastIndexOf('；'),
    s.lastIndexOf('.'),
    s.lastIndexOf('!'),
    s.lastIndexOf('?'),
    s.lastIndexOf(';')
  )

/**
 * 收尾：停在半句就退回到最后一个句末标点，丢掉那半句。
 * 后半截连句末标点都没有（很长的句子）时，退到最后一个分句（逗号、顿号、冒号）并补上句号——
 * 形式上收成完整句，意思不会被截在半空。退回超过 220 字就不退了：宁可让验收报「结尾不是完整句」，也不砍掉一大段。
 */
function closeTail(text: string): string {
  const s = String(text ?? '').trimEnd()
  if (!openEnded(s)) return s
  const at = lastSentenceEnd(s)
  if (at >= 0 && s.length - at <= 220) return s.slice(0, at + 1)
  const clause = Math.max(s.lastIndexOf('，'), s.lastIndexOf(','), s.lastIndexOf('、'), s.lastIndexOf('：'), s.lastIndexOf(':'))
  if (clause >= 0 && s.length - clause <= 220) return `${s.slice(0, clause)}。`
  return s
}

/** 拼接：上一段已经说完就另起一段，停在半句就直接接上（续写的片段本来就是同一句） */
function joinText(left: string, right: string): string {
  const l = String(left ?? '').replace(/\s+$/, '')
  const r = String(right ?? '').replace(/^\s+/, '')
  if (!l) return r
  if (!r) return l
  return openEnded(l) ? `${l}${r}` : `${l}\n\n${r}`
}

/** 按完整句子保留到字数上限：只在模型压缩仍超限时兜底，绝不切在半句 */
function fitSentencesWithin(text: string, limit: number): string | null {
  const src = String(text ?? '').trim()
  if (!src) return null
  const sentences = src.split(/(?<=[。！？!?；;])\s*/).filter((s) => s.trim())
  const kept: string[] = []
  let used = 0
  let cut = sentences.length
  for (let i = 0; i < sentences.length; i += 1) {
    const s = sentences[i]
    // 末句没有终止标点 = 模型写了一半，整句丢掉，绝不收进来
    if (!/[。！？；…：」』”"'）)\]】.!?;:]\s*$/.test(s.trim())) {
      cut = i
      break
    }
    const n = countPlainChars(s)
    if (used + n > limit) {
      cut = i
      break
    }
    kept.push(s.trim())
    used += n
  }
  if (!kept.length) return null
  const latin = /[A-Za-z]/.test(src) && !/[\u4e00-\u9fa5]/.test(src.slice(0, 40))
  const out = kept.join(latin ? ' ' : '')
  // 丢掉的部分里不能有引用 key：宁可这一段不压，也不能把引用删了
  if (/\[@[^\]]+\]/.test(sentences.slice(cut).join(''))) return null
  return out
}

/** 一次「往正文里加字」的调用最少值得发多少字；预算比这还小就不发了 */
const MIN_CALL_CHARS = 40

/** 一节最多调用多少次模型（写作 + 压缩合计），随段数放大：3 段的节 18 次，6 段的节 30 次 */
export const maxSectionCalls = (blocks: number): number => Math.max(12, blocks * 4 + 6)
/** 一节最多花多少时间：端点再慢，到点就按已有内容收尾，并如实报验收 */
export const SECTION_DEADLINE_MS = 8 * 60_000

/**
 * 超字数时按「段」压缩：只在明显超出上限时调用，调用次数受 canCall 约束。
 * 每段单独压到自己的预算，保留 [@key]、数字、术语，完整句收尾；
 * 整节压不住时返回 null，由调用方按完整句收尾并如实报验收——绝不假装达标。
 */
async function shrinkSectionToTarget(
  full: string,
  words: number,
  canCall: () => boolean,
  request: (prompt: string, maxTokens: number) => Promise<string>,
  onStatus?: (status: string, jobId?: string) => void
): Promise<string | null> {
  const lo = Math.round(words * 0.9)
  const hi = Math.round(words * 1.1)
  const allKeys = [...new Set([...full.matchAll(/\[@([^\]]+)\]/g)].map((m) => m[1].trim()).filter(Boolean))]
  const keysOf = (p: string): string[] => [...new Set([...p.matchAll(/\[@([^\]]+)\]/g)].map((m) => m[1].trim()).filter(Boolean))]

  const call = async (prompt: string, target: number, limit: number, keys: string[]): Promise<string | null> => {
    if (!canCall()) return null
    try {
      const out = await request(prompt, Math.max(220, Math.round(limit * 1.5)))
      const text = String(out ?? '').trim()
      if (!text) return null
      let body = text
      let actual = countPlainChars(body)
      if (actual > limit || looksTruncated(body)) {
        // 模型仍超字数或断了半句：按完整句保留到上限；丢句里含引用就放弃
        const fitted = fitSentencesWithin(body, limit)
        if (!fitted) return null
        body = fitted
        actual = countPlainChars(body)
      }
      if (actual < Math.max(60, Math.round(target * 0.45)) || actual > limit) return null
      for (const k of keys) if (!body.includes(`[@${k}]`)) return null
      return body
    } catch (error) {
      if (isBlockedRequest(error)) throw error
      return null
    }
  }

  let text = full
  // 两遍：第一遍按原目标，第二遍把每段预算再收紧 10%，给模型留出超写余量；每遍最多压 4 段
  for (let pass = 0; pass < 2; pass += 1) {
    const n = countPlainChars(text)
    if (n <= hi) return n >= lo ? text : null
    if (!canCall()) return null
    const paras = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)
    const targetTotal = Math.round(words * (pass === 0 ? 1 : 0.9))
    const sizes = paras.map((p) => countPlainChars(p))
    const total = sizes.reduce((a, b) => a + b, 0) || 1
    const parts: string[] = []
    let compressed = 0
    for (let i = 0; i < paras.length; i += 1) {
      const p = paras[i]
      const maxAllowed = Math.max(60, Math.round((targetTotal * sizes[i]) / total))
      if (countPlainChars(p) <= Math.round(maxAllowed * 1.12) || compressed >= 4 || !canCall()) {
        parts.push(p)
        continue
      }
      compressed += 1
      onStatus?.(`内容偏长，压缩第 ${i + 1}/${paras.length} 段`, undefined)
      // 给模型的“目标”留 25% 余量，验收仍按 maxAllowed 卡死
      const ask = Math.max(50, Math.round(maxAllowed * 0.75))
      const out = await call(
        `【压缩第 ${i + 1}/${paras.length} 段】把下面这一段压到约 ${ask} 字（不得超过 ${maxAllowed} 字）。保留原意、全部 [@key] 引用、数字、年份、方法名与术语；只输出这一段，必须在完整句子处收尾，不要标题、不要解释。\n\n${p}`,
        ask,
        maxAllowed,
        keysOf(p)
      )
      parts.push(out ?? p)
    }
    text = parts.join('\n\n')
    const got = countPlainChars(text)
    if (got <= hi) return got >= lo ? text : null
  }

  // 段压不行（比如只有一段）：整节再试一次，仍然严格验收
  const n2 = countPlainChars(text)
  onStatus?.('压缩整节', undefined)
  const whole = await call(
    `【压缩】这一节现在约 ${n2} 字，目标 ${words} 字（必须落在 ${lo}–${hi} 字）。把下面正文压缩到目标区间：保留原意、段落顺序与段落数，保留全部 [@key] 引用、数字、年份、方法与术语；不新增观点，不写半句。只输出正文。\n\n${text}`,
    words,
    hi,
    allKeys
  )
  if (!whole) return null
  const finalN = countPlainChars(whole)
  if (finalN < lo || finalN > hi) return null
  for (const k of allKeys) if (!whole.includes(`[@${k}]`)) return null
  return whole
}

/**
 * 写一节正文。
 *
 * 字数契约对「不服从指令的模型」也成立（v11 B-01），靠的不是提示词而是三道硬约束：
 * 1. 每一次往正文里加字的调用（分块、拒写重试、本块补齐、断点续写、补写）都从 streamCapped 走，
 *    流式输出一超过这一回的预算就中止，只保留到最后一个完整句；
 * 2. 每一回的预算都不超过「本节上限 − 已有字数」，所以无论模型写多长，累加起来越不过契约上限；
 * 3. 单节调用次数与耗时都有上限，到顶就按已有内容收尾，并在验收里如实说明，不假装达标。
 *
 * 续写模式（v11 A-03 / B-02 / B-03）：只产出新增部分，以传入的剩余字数规划；
 * 返回前先对接缝去重；原文由界面原样保留，这里不碰。
 */
/** 一节的上限：调用次数与耗时。界面不传就用默认值；测试可以调小来验证「到顶会停」 */
export interface SectionLimits {
  maxCalls?: number
  deadlineMs?: number
}

export async function writeSection(
  cfg: LlmConfig,
  req: WriteRequest,
  signal: AbortSignal,
  onDelta: (text: string) => void,
  onStatus?: (status: string, jobId?: string) => void,
  limits: SectionLimits = {}
): Promise<WriteResult> {
  const sec = req.doc.sections.find((s) => s.id === req.sectionId)
  const evidence = await evidencePack(sec, req.doc)
  // 台账与证据分开写：证据是本节材料，台账是「前面已经讲过什么」，防止跨节重复
  const ledger = ledgerLines(req.doc, req.sectionId)
  const pack = [
    evidence,
    ledger
      ? `【前文论据台账】这些论点/数据/引用前面已经用过，不要重复解释；需要时只做承接、对照或推进：\n${ledger}`
      : '',
    (sec?.facts ?? []).length
      ? `【本节事实卡（取材轮产出，正文必须落到这些论据上）】\n${(sec?.facts ?? []).map((f) => `- ${f}`).join('\n')}`
      : ''
  ]
    .filter(Boolean)
    .join('\n\n')
  // 术语库：本论文的开关优先，未设置就吃所有启用的库（含导入库与旧两层术语）
  const libs = await listLibs(req.doc.projectId)
  const glossary = flatten(pickLibs(libs, req.doc.glossaryUse))
  const resume = req.mode === 'resume'
  const existing = String(sec?.content ?? '').trim()
  // 续写以「还差多少字」为准（v11 B-02）：界面传入的就是剩余字数，
  // 不再拿小节契约的目标去规划——否则界面说补 200 字、执行却按 600 字写。
  const contract = normalizeSectionContract(
    resume
      ? { targetChars: Math.max(100, Number(req.words) || DEFAULT_SECTION_CHARS), brief: sec?.contract?.brief, requiredRefs: sec?.contract?.requiredRefs }
      : (sec?.contract ?? { targetChars: Number(req.words) || DEFAULT_SECTION_CHARS })
  )
  const words = contract.targetChars
  const secTitle = sec?.title ?? ''
  const lang: 'zh' | 'en' = req.doc.lang === 'en' ? 'en' : 'zh'
  const { head, body } = writePrompt(req, pack, glossary, contract)
  if (req.workflow === 'autonomous') {
    // One SDK session owns planning/tools/summary/retry. Never nest the fixed block loop
    // or fall back after a failed autonomous request; documentJobs owns native persistence.
    try {
      if (!sec) return { ok: false, error: '找不到这一节' }
      if (signal.aborted) return { ok: false, error: '已停止' }
      const { writeWithTools } = await import('./paperAgent')
      onStatus?.('自主取材与写作', undefined)
      const result = await writeWithTools(await loadConfig(), cfg, {
        evidence: pack, glossary,
        sections: req.doc.sections.filter((section) => section.id !== req.sectionId),
        outline: outlineLines(req.doc), refs: refLines(req.doc), lang, words,
        instruction: req.instruction, title: req.doc.title, abstract: req.doc.abstract,
        keywords: req.doc.keywords, sectionTitle: secTitle,
        prevTail: req.doc.sections.slice(0, req.doc.sections.indexOf(sec)).filter((section) => section.content.trim()).at(-1)?.content.slice(-400) ?? '',
        writingPrompt: { head, body }
      }, signal, () => {}, limits.deadlineMs ?? SECTION_DEADLINE_MS,
      limits.maxCalls ?? maxSectionCalls(compileSectionBudget(words, lang).blocks.length))
      if (signal.aborted) return { ok: false, error: '已停止' }
      if (!result.ok) return { ok: false, error: result.error }
      let text = finalizeSectionText(result.text, secTitle, words, lang)
      if (resume && existing) text = dedupeSeam(existing, text, lang).text.trim()
      // Apply the same sentence-only final cap as native fixed writing; preserve citations.
      if (countPlainChars(text) > contract.maxChars) {
        const fitted = fitSentencesWithin(text, contract.maxChars)
        if (fitted && countPlainChars(fitted) >= contract.minChars) text = fitted
      }
      if (!text.trim()) return { ok: false, error: '模型没有返回新的内容，可以再试一次' }
      const actual = countPlainChars(text)
      const validation = validateSectionOutput(text, contract, { glossary, lang })
      const acc = acceptSection(actual, words)
      if (!acc.ok && !validation.issues.some((issue) => issue.includes('字数'))) validation.issues.unshift(`字数偏离：${actual} / ${words}`)
      if (validation.issues.length) onStatus?.(`本节验收：${validation.issues.join('；')}`, undefined)
      // Emit only the authoritative settled draft: tool narration, failed attempts and
      // compaction deltas never enter the append-only native document snapshot.
      onDelta(text)
      return { ok: true, text, accept: { target: words, actual, ok: validation.ok && acc.ok, ratio: acc.ratio, issues: validation.issues } }
    } catch (error) {
      return { ok: false, error: signal.aborted ? '已停止' : error instanceof Error ? error.message : String(error) }
    }
  }
  const plan = compileSectionBudget(words, lang)
  const k = plan.blocks.length
  const maxCalls = limits.maxCalls ?? maxSectionCalls(k)
  let full = ''
  /** 这一节一共发了几次模型请求（预取的也算） */
  let calls = 0
  const deadlineMs = limits.deadlineMs ?? SECTION_DEADLINE_MS
  const startedAt = Date.now()
  /** 到顶后确实有计划内的步骤没做：'calls' 调用次数到顶，'time' 到点；验收里如实写出来 */
  let cutShort: string = ''
  let requestFailure: unknown
  const aheadBox: { cur: { i: number; promise: Promise<string> } | null } = { cur: null }

  const maxFor = (target: number): number =>
    Math.max(140, Math.min(4000, Math.round(target * (lang === 'en' ? 1.55 : 1.35) + 60)))

  const count = (): number => countPlainChars(full)
  /** 还能再写多少字：所有往正文里加字的调用都受它约束，加起来越不过契约上限 */
  const room = (): number => Math.max(0, contract.maxChars - count())
  /** 预算还够不够发下一次请求（预取这类可选优化只问这个，不记「到顶」） */
  const hasBudget = (): boolean =>
    !requestFailure && !signal.aborted && calls < maxCalls && Date.now() - startedAt <= deadlineMs - Math.min(15000, deadlineMs / 4)
  /** 还能不能再发请求：不够就记下原因——之后确实有计划内的步骤没做，验收里如实写出来 */
  const budgetLeft = (): boolean => {
    if (requestFailure) throw requestFailure
    if (signal.aborted) return false
    if (calls >= maxCalls) {
      cutShort ||= 'calls'
      return false
    }
    if (!hasBudget()) {
      cutShort ||= 'time'
      return false
    }
    return true
  }
  /** 单次请求的时限：不超过这一回自己的时限，也不越过本节的到点时间 */
  const timeoutFor = (ms: number): number => Math.max(15000, Math.min(ms, deadlineMs - (Date.now() - startedAt)))

  try {
    // 提前发下一块（v9 §4.5）：当前块写到 ~80% 就并行启动下一块，
    // 下一块的增量先不转发（否则会插到当前块中间），等轮到它时整段按序补上。

    const chunkBodyFor = (i: number, target: number, tailOverride?: string): string => {
      const block = plan.blocks[i]
      const note = `【本段任务】只写第 ${i + 1}/${k} 段：目标约 ${block?.target ?? target} 字，硬上限 ${block?.max ?? Math.round(target * 1.12)} 字；写到上限前必须在完整句处停，不要接着写下一段，也不要总结本节。`
      return i === 0
        ? `${body}\n\n${note}`
        : `${body}\n\n【续段 ${i + 1}/${k}】\n上一段结尾：…${tailOverride ?? tailOf(full, 150)}…\n只接着往下写：不要重述已经写过的内容，不要另起小标题，不要总结，不要写过程说明。${note}`
    }
    /** 块的硬上限。段落预算给模型的是「目标 +12%」，真正卡住的是「目标 +6%」：模型每段都顶着上限写时，整节落在 +6% 附近，不必再靠压缩拉回来 */
    const blockCapOf = (i: number, target: number): number =>
      Math.min(plan.blocks[i]?.max ?? Math.round(target * 1.12), Math.round(target * 1.06))
    /** 接缝去重的对照基准：续写时原文也在前面——新增内容重述原文的结尾同样要去掉 */
    const seamBase = (): string => (resume && existing ? `${existing}\n\n${full}` : full)

    /**
     * 块级硬停：到本块上限就停在完整句，绝不把下一段吃进来。
     * 先按「去标记后的字数」定位到正好不超上限的位置，再往回找句末标点：
     * 找得到就停在完整句；这一段后半截一个句号都没有（长句）才硬切在上限处，交给断点续写补完。
     * 无论哪种情况，交出去的字数都不会超过上限。
     */
    const trimAtLimit = (text: string, limit: number): string => {
      let lo = 0
      let hi = text.length
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        if (countPlainChars(text.slice(0, mid)) <= limit) lo = mid
        else hi = mid - 1
      }
      const fit = text.slice(0, lo)
      const at = lastSentenceEnd(fit)
      if (at >= 0 && countPlainChars(fit.slice(0, at + 1)) >= Math.floor(limit * 0.7)) return fit.slice(0, at + 1).trim()
      return fit.trim()
    }

    /** 结果到手后再按「此刻的余量」卡一次：预取块是在上一块还没写完时发出的，这期间余量可能被续写用掉 */
    const fitRoom = (text: string): string => {
      const spare = room()
      if (countPlainChars(text) <= spare) return text
      return spare >= MIN_CALL_CHARS ? trimAtLimit(text, spare) : ''
    }

    /** 流式显示时扣住末尾这么多字不转发：到上限要裁回完整句时，界面看到的始终是最终正文的前缀 */
    const holdBack = (cap: number): number => Math.max(80, Math.round(cap * 0.45))

    interface CappedCall {
      /** 这一回最多新增多少字（去标记后计）；到了就在完整句处停 */
      cap: number
      maxTokens?: number
      temperature?: number
      timeoutMs?: number
      /** 流式增量要不要转发给界面（预取块不转发） */
      forward?: boolean
      /** 写的是第几块：写到 ~80% 时提前把下一块发出去（v9 §4.5） */
      chunk?: number
      /** 第一次往界面转发之前先做这件事（补发换段符） */
      beforeFirst?: () => void
    }

    /**
     * 所有「往正文里加字」的调用都从这里走（v11 B-01 的关键）：
     * 预算按「本节还剩多少余量」夹住，不足 40 字就不发；
     * 流式一超过预算就中止，只留到最后一个完整句。
     */
    const streamCapped = async (prompt: string, opts: CappedCall): Promise<string> => {
      const cap = Math.min(opts.cap, room())
      if (cap < MIN_CALL_CHARS || !budgetLeft()) return ''
      calls += 1
      let partSoFar = ''
      let limitHit = false
      let sent = 0
      const local = new AbortController()
      const relay = (): void => local.abort(signal.reason)
      if (signal.aborted) local.abort()
      else signal.addEventListener('abort', relay, { once: true })
      const forward = opts.forward !== false
      const hold = holdBack(cap)
      let announced = false
      /** 先扣住末尾一段不转发：到上限要裁回完整句时，界面看到的始终是最终正文的前缀 */
      const emit = (flush: boolean): void => {
        if (!forward) return
        const upto = flush ? partSoFar.length : Math.max(0, partSoFar.length - hold)
        if (upto > sent) {
          if (!announced) {
            announced = true
            opts.beforeFirst?.()
          }
          onDelta(partSoFar.slice(sent, upto))
          sent = upto
        }
      }
      const onWire = (t: string): void => {
        if (limitHit) return
        partSoFar += t
        if (countPlainChars(partSoFar) > cap) {
          // 到上限：只保留完整句，停这一块；后面的块接着写
          partSoFar = trimAtLimit(partSoFar, cap)
          limitHit = true
          local.abort('block-limit')
          return
        }
        emit(false)
        const i = opts.chunk
        const spread = i === undefined ? 0 : Math.round((words - count()) / (k - i))
        if (
          i !== undefined &&
          forward &&
          !aheadBox.cur &&
          !limitHit &&
          !signal.aborted &&
          hasBudget() &&
          shouldPrefetch(countPlainChars(partSoFar), spread, i + 1 < k)
        ) {
          const nextI = i + 1
          const nextSpread = Math.round((words - count() - countPlainChars(partSoFar)) / (k - nextI))
          // 预取块的预算要把当前块「还会写出来的部分」扣掉：两块加起来同样越不过本节上限
          const reserve = Math.max(0, cap - countPlainChars(partSoFar))
          aheadBox.cur = {
            i: nextI,
            // 注意：这里用当前块已有的结尾当“上一段结尾”，预取块的 prompt 可能略早于定稿，但保序拼接不受影响
            promise: streamCapped(chunkBodyFor(nextI, nextSpread, tailOf(full + partSoFar, 150)), {
              cap: Math.min(blockCapOf(nextI, nextSpread), room() - reserve),
              forward: false
            }).catch((error) => {
              if (isBlockedRequest(error)) requestFailure ??= error
              return ''
            })
          }
        }
      }
      try {
        const out = await streamText(
          cfg,
          head,
          prompt,
          {
            maxTokens: opts.maxTokens ?? Math.min(maxFor(cap), plan.blocks[opts.chunk ?? -1]?.hardMaxTokens ?? 4000),
            temperature: opts.temperature ?? 0.45,
            timeoutMs: timeoutFor(opts.timeoutMs ?? 240000),
            signal: local.signal
          },
          onWire,
          onStatus
        )
        // 到上限被裁回完整句：partSoFar 就是定稿，把扣着的尾巴补发出去，界面与定稿对齐
        if (limitHit) {
          emit(true)
          return partSoFar
        }
        // 流正常结束：以收到的增量为准，把扣着的尾巴补发出去
        emit(true)
        const text = partSoFar.trim() ? partSoFar.trim() : out.trim()
        if (text && !partSoFar && forward) {
          opts.beforeFirst?.()
          onDelta(text)
        }
        return text
      } catch (err) {
        if (isBlockedRequest(err)) { requestFailure ??= err; throw err }
        if (limitHit && !signal.aborted) {
          emit(true)
          return partSoFar
        }
        throw err
      } finally {
        signal.removeEventListener('abort', relay)
      }
    }

    /** 转发这一回的文字之前先补发换段符：上一段已经说完，这一回要另起一段 */
    const beforeFirst = (): void => {
      if (full && !openEnded(full)) onDelta('\n\n')
    }
    /** 把定稿的一段接进正文。unstreamed 时连同换段符一起补发给界面——界面看到的始终是最终正文的前缀 */
    const appendPart = (part: string, unstreamed: boolean): void => {
      const before = full
      full = joinText(full, part)
      if (unstreamed && part.trim()) onDelta(full.slice(before.length))
    }

    for (let i = 0; i < k; i += 1) {
      if (signal.aborted) return { ok: false, error: '已停止' }
      if (!budgetLeft()) break
      const done = count()
      // 块目标动态回调（v9 §4.2）：剩余字数 / 剩余块数，写多了后面的块自动回落。
      // 这里不用 blockTarget（它夹了 220 的下限）：小节的块目标本来就是 100–200，夹到 220 会把「写够了」误判成「偏短」
      const target = Math.round((words - done) / (k - i))
      onStatus?.(`正在写本节 ${done}/${words} 字`, undefined)
      const blockCap = blockCapOf(i, target)
      let part: string
      /** 这一块的文字还没转发给界面（预取块的结果要等轮到它时按序补发） */
      let unstreamed = false
      if (aheadBox.cur && aheadBox.cur.i === i) {
        // 这一块已经在上一块写到 80% 时提前发出去了：直接取它的结果，按序补上
        const inFlight = aheadBox.cur.promise
        aheadBox.cur = null
        unstreamed = true
        part = await inFlight.catch(() => '')
        if (!part.trim()) {
          part = await streamCapped(chunkBodyFor(i, target), { cap: blockCap, chunk: i, beforeFirst })
          unstreamed = false
        }
      } else {
        part = await streamCapped(chunkBodyFor(i, target), { cap: blockCap, chunk: i, beforeFirst })
      }
      part = fitRoom(part)
      if (looksRefusal(part)) {
        // 只在“拒写”时补一次：把要求写死，失败就交出原回复；同样受字数硬停约束
        const second = await streamCapped(`${ANTI_REFUSAL}\n\n${chunkBodyFor(i, target)}`, { cap: blockCap, forward: false })
        if (second.trim()) {
          part = fitRoom(second)
          unstreamed = true
        } else unstreamed = false
      }
      // 接缝去重（v11 B-03）：新的一段开头把上一段的结尾重述了一遍时去掉
      appendPart(dedupeSeam(seamBase(), part, lang).text, unstreamed)

      // 块级 ±15%（v9 §4.2）：偏短就在同一块内补写，不换块、不重述；预算不超过本节余量
      const partChars = countPlainChars(part)
      if (!signal.aborted && partChars > 0 && partChars < Math.round(target * 0.85)) {
        if (budgetLeft()) {
          const lack = Math.max(60, Math.round(target * 0.9) - partChars)
          const more = await streamCapped(
            `【本块补齐】这一块只写了约 ${partChars} 字，本块目标约 ${target} 字。接着把这一块写满：补论证、数据或限定条件，不要重述，不要另起小标题，不要总结。`,
            { cap: lack, temperature: 0.4, timeoutMs: 180000, beforeFirst }
          )
          if (more.trim()) appendPart(dedupeSeam(seamBase(), more, lang).text, false)
        } else cutShort ||= 'calls'
      }

      // 断在句子中间 → 续写把它补完（不截断、不丢）；没有余量就删掉这半句
      let guard = 0
      while (openEnded(full) && guard < 2 && !signal.aborted) {
        if (!budgetLeft()) break
        guard += 1
        const extra = Math.min(160, room())
        if (extra < 30) break
        onStatus?.('断点续写', undefined)
        const cont = await streamCapped(
          `【断点续写】上一个片段在句子中间断开了。最后的内容：…${tailOf(full, 220)}…\n直接从断点继续写下去，把这一句补完即可，不要重述，不要加小标题，不要总结，不要换段。`,
          { cap: extra, temperature: 0.4, timeoutMs: 180000, beforeFirst }
        )
        if (!cont.trim()) break
        appendPart(dedupeSeam(seamBase(), cont, lang).text, false)
      }
    }
    // Unused prefetch still owns a provider request and accounting; drain it before settling.
    await aheadBox.cur?.promise
    aheadBox.cur = null
    if (requestFailure) throw requestFailure
    full = closeTail(full)

    // 节级字数校正：只做“补论证”或“按段压缩”，绝不字符串截断
    let n = count()
    if (n < contract.minChars && !signal.aborted) {
      if (budgetLeft()) {
        onStatus?.('内容偏短，补论证', undefined)
        const want = Math.round(contract.minChars) - n + Math.round(words * 0.05)
        const add = await streamCapped(
          `【补写】本节目前约 ${n} 字，目标 ${words} 字。不要重复已有内容；补 1–2 个段落，补的是论证（数据、案例、限定条件、反例），不是同义反复，也不要写总结。已有正文结尾：…${tailOf(full, 300)}…`,
          { cap: want, temperature: 0.4, timeoutMs: 180000, beforeFirst }
        )
        if (add.trim()) appendPart(dedupeSeam(seamBase(), add, lang).text, false)
        n = count()
      } else cutShort ||= 'calls'
    }
    if (n > contract.maxChars && !signal.aborted) {
      if (budgetLeft()) {
        // 先按目标压缩（保留引用、完整句、段落数）；调用次数受同一份预算约束
        onStatus?.('内容偏长，压缩到目标', undefined)
        const shrunk = await shrinkSectionToTarget(full, words, budgetLeft, async (prompt, maxTokens) => {
          if (!budgetLeft()) return ''
          calls += 1
          try {
            return await streamText(cfg, head, prompt, { maxTokens, temperature: 0.2, timeoutMs: timeoutFor(180000), signal }, undefined, onStatus)
          } catch (error) {
            if (isBlockedRequest(error)) throw error
            return ''
          }
        }, onStatus)
        if (shrunk) {
          full = shrunk
          n = count()
          onStatus?.('压缩完成', undefined)
        }
      } else cutShort ||= 'calls'
      if (n > contract.maxChars) {
        // 偏离已声明（v9 §4.2 原写「让模型按段压缩」）：压缩不达标或没预算压时，
        // 只删结尾与前面高度重复的段落，不改写、不截断、不低于目标 90%。
        const { text: kept, dropped } = dropRedundantTail(full, words)
        if (dropped > 0) {
          full = kept
          n = count()
          onStatus?.(`去掉 ${dropped} 段重复内容`, undefined)
        }
      }
    }

    // 最后一道闸：段级压缩后仍略超，就按完整句保留到上限（丢句里含引用则不动）。
    // 这一步只收尾，不切半句；低于 90% 就不采用，宁可保留超字也不把正文砍空。
    if (n > contract.maxChars && !signal.aborted) {
      const fitted = fitSentencesWithin(full, contract.maxChars)
      if (fitted) {
        const fittedN = countPlainChars(fitted)
        if (fittedN >= contract.minChars) {
          full = fitted
          n = fittedN
          onStatus?.('已按完整句收尾到目标', undefined)
        }
      }
    }

    if (!full.trim()) return { ok: false, error: '模型没有返回正文，可以再试一次' }
    let finalText = finalizeSectionText(full, secTitle, words, lang)
    // 续写：只交出新增部分，并且不把原文的结尾再重说一遍（v11 A-03 / B-03）
    if (resume && existing) finalText = dedupeSeam(existing, finalText, lang).text.trim()
    if (!finalText.trim()) return { ok: false, error: '模型没有返回新的内容，可以再点一次「继续」' }
    const actual = countPlainChars(finalText)
    const validation = validateSectionOutput(finalText, contract, { glossary, lang })
    const acc = acceptSection(actual, words)
    const issues = validation.issues
    if (!acc.ok && !issues.some((x) => x.includes('字数'))) issues.unshift(`字数偏离：${actual} / ${words}`)
    // 到顶收尾：如实写进验收，不假装达标（v11 B-01）
    if (cutShort === 'calls') issues.push(`已达到单节调用上限（${maxCalls} 次），按已写出的内容收尾`)
    if (cutShort === 'time') {
      issues.push(`写作超过 ${deadlineMs >= 60_000 ? `${Math.round(deadlineMs / 60_000)} 分钟` : `${Math.round(deadlineMs / 1000)} 秒`}，按已写出的内容收尾`)
    }
    if (issues.length) onStatus?.(`本节验收：${issues.join('；')}`, undefined)
    return {
      ok: true,
      text: finalText,
      accept: { target: words, actual, ok: validation.ok && acc.ok, ratio: acc.ratio, issues }
    }
  } catch (err) {
    if (signal.aborted) return { ok: false, error: '已停止' }
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    await aheadBox.cur?.promise.catch(() => undefined)
  }
}

/**
 * assemble 阶段（v9 §4.1）：纯拼接，**不调模型**。
 * 一旦交给模型就会顺手改写、字数漂移、引用错位，所以这里只做字符串拼装。
 */
export function assemblePaper(doc: PaperDoc): string {
  const parts: string[] = [`# ${doc.title || '未命名论文'}`]
  if (doc.keywords.length) parts.push(`关键词：${doc.keywords.join('；')}`)
  if (doc.abstract.trim()) parts.push('## 摘要', doc.abstract.trim())
  for (const sec of doc.sections) {
    if (!sec.content.trim()) continue
    parts.push(`${'#'.repeat(Math.min(4, sec.level + 1))} ${sec.title}`, sec.content.trim())
  }
  return parts.join('\n\n')
}

/**
 * 取材轮（v9 §4.3）：不流式、不出正文，只产事实卡。这轮输出永不进编辑器，
 * 只作为写作轮的事实依据；写作轮不挂任何工具，就不存在「先查材料」的动作。
 */
export async function gatherFacts(
  cfg: LlmConfig,
  doc: PaperDoc,
  sectionId: string,
  signal?: AbortSignal
): Promise<{ ok: boolean; cards: string[]; error?: string }> {
  const sec = doc.sections.find((s) => s.id === sectionId)
  if (!sec) return { ok: false, cards: [], error: '找不到这一节' }
  const libs = await listLibs(doc.projectId)
  const glossary = flatten(pickLibs(libs, doc.glossaryUse)).slice(0, 40)
  const evidence = await evidencePack(sec, doc)
  const head = [
    '你只是论文写作的研究助理，这一轮不写正文，只做取材。',
    `论文题目：${doc.title}`,
    doc.abstract.trim() ? `摘要：${doc.abstract.trim().slice(0, 500)}` : '',
    `本节标题：${sec.title}`,
    '请只输出最多 8 行事实卡，每行以「- 」开头，覆盖：',
    '1）本节要证明的核心论点；2）可用的数据/年份/案例/方法名；3）可引用的文献 key（只能用下面表里的）；4）必须遵守的术语写法。',
    '没有把握的条目写「（待补）」，不要编造数字，不要写正文，不要输出解释或寒暄。',
    evidence ? `本节已挂资料（数据与年份只能来自以下片段；不要把同值当作同一结论）：\n${evidence}` : '本节没有提供来源片段：数字和经验性结果写「（待补）」，文献著录不代表已读到文献内容。',
    doc.refs.length ? `可引用文献：\n${refLines(doc)}` : '文献表为空：事实卡里不要给引用 key。',
    glossary.length ? `术语表：\n${glossary.map((g) => `${g.src} → ${g.dst}`).join('\n')}` : ''
  ]
    .filter(Boolean)
    .join('\n')
  try {
    const text = await streamText(
      cfg,
      head,
      `为「${sec.title}」做取材。`,
      { maxTokens: 1000, temperature: 0.2, timeoutMs: 180000, signal: signal ?? new AbortController().signal },
      () => {}
    )
    const cards = String(text ?? '')
      .split('\n')
      .map((l) => l.replace(/^[-*•]\s*/, '').trim())
      .filter((l) => l && !/^[（(]?取材[）)]?/.test(l))
      .slice(0, 8)
    return { ok: true, cards }
  } catch (err) {
    if (signal?.aborted) return { ok: false, cards: [], error: '已停止' }
    return { ok: false, cards: [], error: err instanceof Error ? err.message : String(err) }
  }
}

/** 全局 + 项目术语表：翻译和论文共用这一份，一处改两处生效 */async function sharedGlossary(projectId?: string): Promise<{ src: string; dst: string }[]> {
  const read = async (file: string): Promise<unknown> => {
    try {
      return JSON.parse(await fs.readFile(file, 'utf8'))
    } catch {
      return null
    }
  }
  const base = path.join(dataDir(), 'glossary.json')
  const perProject = path.join(dataDir(), 'glossary-projects.json')
  const all = await read(base)
  const proj = await read(perProject)
  const pick = (v: unknown): { src: string; dst: string }[] =>
    Array.isArray(v)
      ? v
          .map((x) => x as { src?: unknown; dst?: unknown })
          .filter((x) => String(x?.src ?? '').trim() && String(x?.dst ?? '').trim())
          .map((x) => ({ src: String(x.src), dst: String(x.dst) }))
      : []
  const scoped = projectId && proj && typeof proj === 'object' ? pick((proj as Record<string, unknown>)[projectId]) : []
  const seen = new Set<string>()
  const out: { src: string; dst: string }[] = []
  for (const item of [...pick(all), ...scoped]) {
    const key = item.src.trim()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out.slice(0, 80)
}

/** 生成大纲，返回节标题与层级 */
export async function suggestOutline(
  cfg: LlmConfig,
  doc: PaperDoc,
  signal: AbortSignal
): Promise<{ ok: boolean; items?: { title: string; level: number }[]; error?: string }> {
  try {
    const text = await streamText(
      cfg,
      outlinePrompt(doc),
      '请输出大纲。',
      { maxTokens: 700, temperature: 0.3, timeoutMs: 90000, signal }
    )
    const items = text
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const m = line.match(/^(\d+(?:\.\d+)*)[.、\s]+(.+)$/)
        if (!m) {
          const clean = line.replace(/^[-*#\s]+/, '').trim()
          return clean ? { title: clean, level: 1 } : null
        }
        const level = Math.min(3, m[1].split('.').length)
        return { title: m[2].replace(/[*#]/g, '').trim(), level }
      })
      .filter((x): x is { title: string; level: number } => Boolean(x && x.title))
      .slice(0, 24)
    if (!items.length) return { ok: false, error: '没能解析出大纲，可以重试或手动加节' }
    return { ok: true, items }
  } catch (err) {
    if (signal.aborted) return { ok: false, error: '已停止' }
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

// ---------- 摘要 AI：从正文提炼，不凭空写 ----------

export interface AbstractElements {
  question: string
  method: string
  result: string
  contribution: string
}

export interface AbstractVersion {
  abstract: string
  keywords: string[]
}

export interface AbstractResult {
  ok: boolean
  elements?: AbstractElements
  versions?: AbstractVersion[]
  error?: string
}

function abstractPrompt(doc: PaperDoc): { head: string; body: string } {
  const written = doc.sections.filter((s) => s.content.trim())
  const body = written
    .slice(0, 12)
    .map((s) => `## ${s.title}\n${s.content.trim().slice(0, 1600)}`)
    .join('\n\n')
  const head = [
    '你是学术写作助手。请只根据作者已经写好的正文，提炼这篇论文的摘要与关键词。',
    `语言：${doc.lang === 'en' ? 'English' : '中文'}。不要编造正文里没有的数据、结论和方法。`,
    `题目：${doc.title}`,
    doc.keywords.length ? `作者已有的关键词：${doc.keywords.join('、')}` : '',
    '',
    '输出要求：',
    '1. 先给出四要素：研究问题、方法、主要结果、贡献，各一句话，必须来自正文。',
    `2. 再给 3 个不同侧重的版本：问题导向 / 方法导向 / 结果导向。${
      doc.lang === 'en' ? '每版 150–250 words' : '每版 150–250 字'
    }。`,
    '3. 每版配 5 个关键词，优先沿用作者已有的说法。',
    '4. 只输出 JSON，不要 Markdown 代码块、不要解释。结构：',
    '{"elements":{"question":"","method":"","result":"","contribution":""},' +
      '"versions":[{"abstract":"","keywords":["","","","",""]}]}'
  ]
    .filter((s) => s !== '')
    .join('\n')
  return { head, body: body || `（正文还没写，只有摘要草稿：${doc.abstract.slice(0, 800)}）` }
}

function parseJsonLoose(text: string): Record<string, unknown> | null {
  const clean = String(text).replace(/```json/gi, '```')
  const start = clean.indexOf('{')
  const end = clean.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(clean.slice(start, end + 1)) as Record<string, unknown>
  } catch {
    return null
  }
}

export interface AskResult {
  ok: boolean
  text?: string
  error?: string
}

/** 论文页右侧 AI 助手：带着当前论文/当前节回答，必要时可以改写选中段落 */
export async function askPaper(
  cfg: LlmConfig,
  doc: PaperDoc,
  question: string,
  sectionId: string,
  history: { role: 'user' | 'assistant'; content: string }[],
  signal: AbortSignal,
  onDelta?: (text: string) => void
): Promise<AskResult> {
  const q = String(question ?? '').trim()
  if (!q) return { ok: false, error: '问题不能为空' }
  const sec = doc.sections.find((s) => s.id === sectionId)
  const outline = doc.sections.map((s) => `${'  '.repeat(Math.max(0, s.level - 1))}${s.title}`).join('\n')
  const current = sec
    ? `当前正在编辑：${sec.title}\n${sec.content.trim().slice(0, 8000) || '（本节还没有正文）'}`
    : `全文正文（截断）：\n${doc.sections
        .filter((s) => s.content.trim())
        .map((s) => `## ${s.title}\n${s.content.trim()}`)
        .join('\n\n')
        .slice(0, 14000)}`
  const head = [
    '你是论文写作助手，熟悉学术写作、论证结构、文献综述与投稿规范。',
    '回答要具体、可执行；需要改稿时直接给出可粘贴的段落，不要只说原则。',
    '不要编造数据、文献或实验结果；不确定的地方明确说需要作者补充。',
    `论文标题：${doc.title}`,
    `语言：${doc.lang === 'en' ? 'English' : '中文'}`,
    `章节结构：\n${outline}`,
    current
  ].join('\n\n')
  const body = [
    ...history.slice(-8).map((m) => `${m.role === 'user' ? '作者' : '助手'}：${m.content}`),
    `作者：${q}`
  ].join('\n\n')
  try {
    const text = await streamText(cfg, head, body, {
      maxTokens: 2400,
      temperature: 0.4,
      timeoutMs: 150000,
      signal
    }, onDelta)
    return { ok: true, text: String(text ?? '').trim() }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function suggestAbstract(
  cfg: LlmConfig,
  doc: PaperDoc,
  signal: AbortSignal
): Promise<AbstractResult> {
  if (!doc.sections.some((s) => s.content.trim()) && !doc.abstract.trim()) {
    return { ok: false, error: '正文和摘要都是空的，先写点东西再提炼' }
  }
  const { head, body } = abstractPrompt(doc)
  try {
    const text = await streamText(cfg, head, body, {
      maxTokens: 2200,
      temperature: 0.5,
      timeoutMs: 120000,
      signal
    })
    const json = parseJsonLoose(text)
    if (!json) return { ok: false, error: '模型没有按 JSON 结构返回，可以重试一次' }
    const el = (json.elements ?? {}) as Record<string, unknown>
    const rawVersions = Array.isArray(json.versions) ? json.versions : []
    const versions: AbstractVersion[] = rawVersions
      .map((v) => {
        const item = (v ?? {}) as Record<string, unknown>
        return {
          abstract: String(item.abstract ?? '').trim(),
          keywords: (Array.isArray(item.keywords) ? item.keywords : [])
            .map((k) => String(k).trim())
            .filter(Boolean)
            .slice(0, 8)
        }
      })
      .filter((v) => v.abstract)
      .slice(0, 3)
    if (!versions.length) return { ok: false, error: '模型返回的摘要是空的，可以重试' }
    return {
      ok: true,
      elements: {
        question: String(el.question ?? '').trim(),
        method: String(el.method ?? '').trim(),
        result: String(el.result ?? '').trim(),
        contribution: String(el.contribution ?? '').trim()
      },
      versions
    }
  } catch (err) {
    if (signal.aborted) return { ok: false, error: '已停止' }
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
