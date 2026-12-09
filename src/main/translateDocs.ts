import { promises as fs } from 'fs'
import path from 'path'
import { dataDir, ensureDataDir } from './config'
import { moveToTrash } from './trash'
import { readJsonMemo, readJsonRecover, removeWithBackup, serialize, writeJsonAtomic } from './atomic'
import { invalidateIndex } from './indexCache'
import { alignOut } from '../shared/segments'
import { buildTranslationSegments, type TranslationSegment } from '../shared/translationDocument'
import type { TranslationReview } from '../shared/types'

/** 翻译文档：以前翻译结果只在内存里，切模块就没了；现在按文档落盘 */
export interface TranslateDoc {
  id: string
  name: string
  text: string
  out: string[]
  target: string
  style: 'academic' | 'literal' | 'plain'
  glossary: { src: string; dst: string }[]
  /** 本译文使用哪些术语库；不填 = all */
  glossaryUse?: { mode: 'off' | 'all' | 'selected'; libIds?: string[] }
  projectId: string
  pinned: boolean
  archived: boolean
  createdAt: number
  updatedAt: number
  /** 每次落盘 +1：渲染层带回自己读到的版本，迟到的自动保存写不进新稿 */
  rev?: number
  /** C-01 段对齐：由 text + out 派生，落盘供阅读器/预览直接读 */
  segments?: TranslationSegment[]
  /** 审阅状态绑定原文与译文快照，内容改变即失效。 */
  reviews?: TranslationReview[]
  /** 数据结构版本，见 normalize() */
  schemaVersion?: number
}

export interface TranslateDocMeta {
  id: string
  name: string
  chars: number
  segs: number
  target: string
  projectId: string
  pinned: boolean
  archived: boolean
  updatedAt: number
  reviewed?: number
  needsVerification?: number
}

function docsDir(): string {
  return path.join(dataDir(), 'translate')
}

function docPath(id: string): string {
  return path.join(docsDir(), `${String(id).replace(/[^a-zA-Z0-9_-]/g, '')}.json`)
}

export function newDocId(): string {
  return `td-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

function normalize(raw: Partial<TranslateDoc>): TranslateDoc {
  const style = raw.style === 'literal' || raw.style === 'plain' ? raw.style : 'academic'
  const text = String(raw.text ?? '')
  // 旧文档迁移（v9 §5 第 9 条）：out 长度不齐按段补齐，缺的段就是「未译」，
  // 多出来的尾巴保留（删掉等于丢用户已译的字）。这样打开老文件时左右两边永远对齐。
  const out = alignOut(Array.isArray(raw.out) ? raw.out.map((s) => String(s)) : [], text)
  const segments = buildTranslationSegments(text, out)
  const reviews: TranslationReview[] = segments.map((seg, index) => {
    const review = raw.reviews?.[index]
    const current = review?.source === seg.source && review?.translation === seg.target
    const state = current && (review.state === 'reviewed' || review.state === 'needs-verification')
      ? review.state : 'unreviewed'
    return { state, source: seg.source, translation: seg.target }
  })
  return {
    id: String(raw.id ?? '') || newDocId(),
    name: String(raw.name ?? '').trim().slice(0, 120) || '未命名翻译',
    text,
    out,
    target: String(raw.target ?? '').trim() || '中文',
    style,
    glossary: (Array.isArray(raw.glossary) ? raw.glossary : [])
      .map((g) => ({ src: String(g?.src ?? '').trim(), dst: String(g?.dst ?? '').trim() }))
      .filter((g) => g.src && g.dst),
    glossaryUse: normalizeGlossaryUse(raw.glossaryUse),
    projectId: String(raw.projectId ?? '').trim(),
    pinned: Boolean(raw.pinned),
    archived: Boolean(raw.archived),
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
    rev: Number(raw.rev) || 0,
    segments,
    reviews,
    // 老文件没有版本号，归一化时就地升级到 3（段对齐、状态、术语视图）
    schemaVersion: 3
  }
}

function normalizeGlossaryUse(raw: unknown): { mode: 'off' | 'all' | 'selected'; libIds?: string[] } {
  const r = (raw ?? {}) as { mode?: unknown; libIds?: unknown }
  const mode = r.mode === 'off' || r.mode === 'selected' ? r.mode : 'all'
  const libIds = Array.isArray(r.libIds) ? r.libIds.map((x) => String(x)) : undefined
  return mode === 'selected' ? { mode, libIds } : { mode }
}

export async function listDocs(): Promise<TranslateDocMeta[]> {
  try {
    const files = await fs.readdir(docsDir())
    const out: TranslateDocMeta[] = []
    for (const file of files) {
      if (!file.endsWith('.json') || file.endsWith('.bak')) continue
      try {
        const parsed = await readJsonMemo<Partial<TranslateDoc>>(path.join(docsDir(), file))
        if (!parsed) continue
        const doc = normalize(parsed)
        if (!doc.id) continue
        out.push({
          id: doc.id,
          name: doc.name,
          chars: doc.text.replace(/\s/g, '').length,
          segs: doc.out.filter(Boolean).length,
          target: doc.target,
          projectId: doc.projectId,
          pinned: doc.pinned,
          archived: Boolean(doc.archived),
          updatedAt: doc.updatedAt,
          reviewed: doc.reviews?.filter((review) => review.state === 'reviewed').length ?? 0,
          needsVerification: doc.reviews?.filter((review) => review.state === 'needs-verification').length ?? 0
        })
      } catch {
        /* 坏一个不影响其他 */
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  } catch {
    return []
  }
}

export async function readDoc(id: string): Promise<TranslateDoc | null> {
  const { data } = await readJsonRecover<Partial<TranslateDoc>>(docPath(id))
  if (!data || typeof data !== 'object') return null
  return normalize(data)
}

/** 判断一次保存是不是“原样回写”：是就不刷新 updatedAt，避免侧栏重排 */
function sameDocContent(a: TranslateDoc, b: TranslateDoc): boolean {
  return (
    a.name === b.name &&
    a.text === b.text &&
    a.target === b.target &&
    a.style === b.style &&
    a.out.length === b.out.length &&
    a.out.every((seg, i) => seg === b.out[i]) &&
    JSON.stringify(a.glossary) === JSON.stringify(b.glossary) &&
    JSON.stringify(a.glossaryUse ?? null) === JSON.stringify(b.glossaryUse ?? null) &&
    JSON.stringify(a.reviews ?? []) === JSON.stringify(b.reviews ?? [])
  )
}

export async function saveDoc(input: Partial<TranslateDoc>, opts?: { keepMeta?: boolean; createOnly?: boolean }): Promise<TranslateDoc> {
  const id = String(input.id || newDocId())
  const file = docPath(id)
  return serialize(file, async () => {
    await ensureDataDir()
    await fs.mkdir(docsDir(), { recursive: true })
    let doc = normalize({ ...input, id, updatedAt: Date.now() })
    const prev = await readDoc(id)
    if (prev) {
      if (opts?.createOnly) throw Object.assign(new Error('REV_CONFLICT：仅可新建，译文已存在，请重新读取'), { code: 'REV_CONFLICT' })
      if ((Number(input.rev) || 0) !== (prev.rev ?? 0)) {
        throw Object.assign(new Error('译文版本冲突：文稿已更新，请重新加载后再保存'), { code: 'REV_CONFLICT' })
      }
      if (opts?.keepMeta !== false) {
        doc.projectId = prev.projectId
        doc.createdAt = prev.createdAt
        doc.pinned = prev.pinned
        doc.archived = prev.archived
        // 兼容尚未携带 reviews 的调用方，不能因一次旧客户端保存清掉审阅。
        if (input.reviews === undefined) doc = normalize({ ...doc, reviews: prev.reviews })
        const prevHas = prev.out.some((t) => t && t.trim())
        const nextHas = doc.out.some((t) => t && t.trim())
        if (prevHas && !nextHas && prev.text.trim() === doc.text.trim()) {
          // 派生段与审阅快照必须根据最终保留的译文重新生成。
          doc = normalize({ ...doc, out: prev.out, reviews: input.reviews ?? prev.reviews })
        }
      }
      if (sameDocContent(prev, doc) &&
          doc.projectId === prev.projectId && doc.createdAt === prev.createdAt &&
          doc.pinned === prev.pinned && doc.archived === prev.archived) return prev
      doc.rev = (prev.rev ?? 0) + (opts?.keepMeta === false ? 0 : 1)
    }
    await writeJsonAtomic(file, doc)
    invalidateIndex('docs')
    return doc
  })
}

export async function deleteDoc(id: string): Promise<boolean> {
  const doc = await readDoc(id)
  const ok = await moveToTrash({
    id,
    type: 'doc',
    title: doc?.name ?? '未命名翻译',
    projectId: doc?.projectId ?? ''
  })
  if (!ok) {
    await removeWithBackup(docPath(id)).catch(() => undefined)
    invalidateIndex('docs')
    return true
  }
  await fs.unlink(`${docPath(id)}.bak`).catch(() => undefined)
  invalidateIndex('docs')
  return true
}

export async function patchDoc(
  id: string,
  patch: { name?: string; projectId?: string; pinned?: boolean; archived?: boolean }
): Promise<TranslateDoc | null> {
  return serialize(docPath(id), async () => {
    const doc = await readDoc(id)
    if (!doc) return null
    return saveDoc(
      {
        ...doc,
        name: patch.name !== undefined ? String(patch.name).trim() || doc.name : doc.name,
        projectId: patch.projectId !== undefined ? String(patch.projectId) : doc.projectId,
        pinned: patch.pinned !== undefined ? Boolean(patch.pinned) : doc.pinned,
        archived: patch.archived !== undefined ? Boolean(patch.archived) : Boolean(doc.archived)
      },
      { keepMeta: false }
    )
  })
}
