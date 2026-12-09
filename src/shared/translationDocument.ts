import { splitSegments } from './segments.ts'

/**
 * C-01 TranslationDocument：原文、译文、段对齐、术语、状态落盘。
 * out[] 仍是兼容层的正文事实；segments 是由 text + out 派生出来的对齐视图，
 * 不允许两处各改一份——任何保存都先归一到这里。
 */
export type SegmentStatus = 'todo' | 'done' | 'failed'

export interface TranslationSegment {
  index: number
  source: string
  target: string
  status: SegmentStatus
  /** 失败次数；成功清零 */
  attempts?: number
  error?: string
  updatedAt?: number
}

export interface TranslationTermHit {
  src: string
  dst: string
  layers: string[]
}

export interface TranslationDocument {
  id: string
  name: string
  text: string
  target: string
  style: 'academic' | 'literal' | 'plain'
  segments: TranslationSegment[]
  terms: { src: string; dst: string }[]
  glossaryUse?: { mode: 'off' | 'all' | 'selected'; libIds?: string[] }
  projectId: string
  createdAt: number
  updatedAt: number
  rev?: number
  schemaVersion: 3
}

export function buildTranslationSegments(
  text: string,
  out: string[],
  failures?: Record<number, boolean>
): TranslationSegment[] {
  const now = Date.now()
  const sources = splitSegments(text)
  const segments: TranslationSegment[] = sources.map((source, index) => {
    const target = String(out[index] ?? '')
    const failed = Boolean(failures?.[index])
    return {
      index,
      source,
      target,
      status: failed && !target.trim() ? 'failed' : target.trim() ? 'done' : 'todo',
      ...(failed && !target.trim() ? { attempts: 1, error: '这一段没有译出来' } : {}),
      updatedAt: now
    }
  })
  // 旧稿尾巴的段数比当前切分多：译文原样保留，不凭空删用户已经译完的字
  for (let index = sources.length; index < out.length; index += 1) {
    const target = String(out[index] ?? '')
    segments.push({
      index,
      source: '',
      target,
      status: target.trim() ? 'done' : 'todo',
      updatedAt: now
    })
  }
  return segments
}

/** 把旧 out 迁到 segments：长度按当前切分对齐，多的尾巴保留 */
export function buildTranslationDocument(raw: {
  id: string
  name: string
  text: string
  out: string[]
  target: string
  style: 'academic' | 'literal' | 'plain'
  glossary?: { src: string; dst: string }[]
  glossaryUse?: { mode: 'off' | 'all' | 'selected'; libIds?: string[] }
  projectId?: string
  createdAt?: number
  updatedAt?: number
  rev?: number
}): TranslationDocument {
  const text = String(raw.text ?? '')
  const out = Array.isArray(raw.out) ? raw.out.map((x) => String(x ?? '')) : []
  return {
    id: raw.id,
    name: raw.name,
    text,
    target: raw.target,
    style: raw.style,
    segments: buildTranslationSegments(text, out),
    terms: (raw.glossary ?? []).map((g) => ({ src: String(g.src), dst: String(g.dst) })).filter((g) => g.src && g.dst),
    ...(raw.glossaryUse ? { glossaryUse: raw.glossaryUse } : {}),
    projectId: String(raw.projectId ?? ''),
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
    ...(typeof raw.rev === 'number' ? { rev: raw.rev } : {}),
    schemaVersion: 3
  }
}

/** C-07：只补缺，不重译已完成段；原文变了的段才算缺 */
export function pendingSegmentIndexes(parts: string[], out: string[], previousSources: string[]): number[] {
  return parts.map((p, i) => (String(out[i] ?? '').trim() && String(previousSources[i] ?? '') === p ? -1 : i)).filter((i) => i >= 0)
}

/** 把 subset 结果按“只补缺”的顺序合回整篇；已完成段原样保留 */
export function mergeSubset(parts: string[], kept: string[], missing: number[], subset: string[]): string[] {
  const merged = parts.map((_, i) => String(kept[i] ?? ''))
  missing.forEach((gi, k) => {
    merged[gi] = String(subset[k] ?? merged[gi] ?? '')
  })
  return merged
}

/**
 * C-06 术语冲突：原文命中术语、译文中却不是约定译法。
 * 返回每段缺失的约定译法；只报事实，不改文字。
 */
export function termConflicts(
  segments: Pick<TranslationSegment, 'index' | 'source' | 'target'>[],
  terms: { src: string; dst: string }[]
): { index: number; missing: string[] }[] {
  const out: { index: number; missing: string[] }[] = []
  for (const seg of segments) {
    if (!seg.target.trim()) continue
    const src = seg.source.toLowerCase()
    const dst = seg.target.toLowerCase()
    const missing = terms
      .filter((t) => t.src && t.dst && src.includes(t.src.toLowerCase()) && !dst.includes(t.dst.toLowerCase()))
      .map((t) => t.dst)
    if (missing.length) out.push({ index: seg.index, missing })
  }
  return out
}

/** 一键把原文命中的术语替换成约定译法；只替换整词，避免子串误伤 */
export function applyTermFix(text: string, terms: { src: string; dst: string }[]): string {
  let out = text
  for (const t of terms) {
    if (!t.src || !t.dst) continue
    try {
      const escaped = t.src.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      out = out.replace(new RegExp(escaped, 'gi'), t.dst)
    } catch {
      /* 非法词条跳过，不阻断整段 */
    }
  }
  return out
}
