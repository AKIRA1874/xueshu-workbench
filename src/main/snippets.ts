import { promises as fs } from 'fs'
import path from 'path'
import { dataDir, ensureDataDir } from './config'
import { readJsonRecover, writeJsonAtomic } from './atomic'

/** 素材类型：引文 / 译文 / 笔记 / 数据 */
export type SnippetKind = 'quote' | 'translation' | 'note' | 'data'

/** 素材出处：能落地的就落地，填不全也不拦着存 */
export interface SnippetSource {
  docId?: string
  docName?: string
  paperId?: string
  paperTitle?: string
  sectionTitle?: string
  sessionId?: string
  page?: string
  url?: string
  author?: string
  year?: string
}

/** 一条素材：任务 / 译文 / 论文三个模块共用的最小连接件 */
export interface Snippet {
  id: string
  projectId: string
  kind: SnippetKind
  text: string
  /** 译文素材成对保存的原文 */
  original?: string
  source: SnippetSource
  tags: string[]
  createdAt: number
  updatedAt: number
}

const KINDS: SnippetKind[] = ['quote', 'translation', 'note', 'data']

function file(): string {
  return path.join(dataDir(), 'snippets.json')
}

export function newSnippetId(): string {
  return `sn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
}

function str(v: unknown): string {
  return String(v ?? '').trim()
}

function normalize(raw: Partial<Snippet>): Snippet {
  const src = (raw.source ?? {}) as SnippetSource
  const source: SnippetSource = {}
  for (const key of ['docId', 'docName', 'paperId', 'paperTitle', 'sectionTitle', 'sessionId', 'page', 'url', 'author', 'year'] as const) {
    const v = str(src[key])
    if (v) source[key] = v
  }
  return {
    id: str(raw.id) || newSnippetId(),
    projectId: str(raw.projectId),
    kind: KINDS.includes(raw.kind as SnippetKind) ? (raw.kind as SnippetKind) : 'note',
    text: str(raw.text),
    original: str(raw.original) || undefined,
    source,
    tags: (Array.isArray(raw.tags) ? raw.tags : []).map((t) => str(t)).filter(Boolean).slice(0, 8),
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now()
  }
}

export async function listSnippets(projectId?: string): Promise<Snippet[]> {
  const { data } = await readJsonRecover<Partial<Snippet>[]>(file())
  const list = (Array.isArray(data) ? data : []).map(normalize).filter((s) => s.text)
  return list
    .filter((s) => !projectId || s.projectId === projectId)
    .sort((a, b) => b.createdAt - a.createdAt)
}

async function writeAll(list: Snippet[]): Promise<void> {
  await ensureDataDir()
  await writeJsonAtomic(file(), list)
}

export async function saveSnippet(input: Partial<Snippet>): Promise<Snippet> {
  const all = await listSnippets()
  const item = normalize({ ...input, updatedAt: Date.now() })
  if (!item.text) throw new Error('素材内容为空')
  // 同一出处同一段文字不重复存，避免论文里插一堆一样的引用块
  const dup = all.find(
    (s) => s.text === item.text && s.source.docId === item.source.docId && s.source.paperId === item.source.paperId
  )
  if (dup && !input.id) return dup
  const idx = all.findIndex((s) => s.id === item.id)
  if (idx >= 0) {
    item.createdAt = all[idx].createdAt
    all[idx] = item
  } else all.unshift(item)
  await writeAll(all)
  return item
}

export async function removeSnippet(id: string): Promise<boolean> {
  const all = await listSnippets()
  const next = all.filter((s) => s.id !== id)
  if (next.length === all.length) return false
  await writeAll(next)
  return true
}
