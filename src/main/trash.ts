import { promises as fs } from 'fs'
import path from 'path'
import { dataDir } from './config'
import { assertDeletable } from './paths'

/** 回收站里的条目：文件本身搬到 data/trash，索引单独存一份，恢复时搬回去 */
export type TrashType = 'task' | 'doc' | 'paper'

export interface TrashEntry {
  id: string
  type: TrashType
  title: string
  projectId: string
  deletedAt: number
}

function trashDir(): string {
  return path.join(dataDir(), 'trash')
}

function indexPath(): string {
  return path.join(trashDir(), 'index.json')
}

function dirOf(type: TrashType): string {
  return path.join(dataDir(), type === 'task' ? 'sessions' : type === 'doc' ? 'translate' : 'papers')
}

function fileOf(type: TrashType, id: string): string {
  return `${type}__${id.replace(/[^a-zA-Z0-9_-]/g, '')}.json`
}

async function readIndex(): Promise<TrashEntry[]> {
  try {
    const raw = await fs.readFile(indexPath(), 'utf-8')
    const parsed = JSON.parse(raw) as TrashEntry[]
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

async function writeIndex(list: TrashEntry[]): Promise<void> {
  await fs.mkdir(trashDir(), { recursive: true })
  await fs.writeFile(indexPath(), JSON.stringify(list, null, 2), 'utf-8')
}

export async function listTrash(): Promise<TrashEntry[]> {
  const list = await readIndex()
  return list.sort((a, b) => b.deletedAt - a.deletedAt)
}

/** 把一条记录搬进回收站；找不到文件也算成功，避免删除按钮报错卡住 */
export async function moveToTrash(entry: Omit<TrashEntry, 'deletedAt'>): Promise<boolean> {
  await fs.mkdir(trashDir(), { recursive: true })
  const src = path.join(dirOf(entry.type), `${entry.id}.json`)
  const dst = path.join(trashDir(), fileOf(entry.type, entry.id))
  try {
    await fs.rename(src, dst)
  } catch {
    try {
      await fs.copyFile(src, dst)
      await fs.unlink(src)
    } catch {
      return false
    }
  }
  const list = await readIndex()
  const next = list.filter((e) => !(e.id === entry.id && e.type === entry.type))
  next.push({ ...entry, deletedAt: Date.now() })
  await writeIndex(next)
  return true
}

export async function restoreFromTrash(type: TrashType, id: string): Promise<boolean> {
  const list = await readIndex()
  const hit = list.find((e) => e.id === id && e.type === type)
  if (!hit) return false
  const src = path.join(trashDir(), fileOf(type, id))
  const dst = path.join(dirOf(type), `${id}.json`)
  try {
    await fs.mkdir(dirOf(type), { recursive: true })
    await fs.rename(src, dst)
  } catch {
    return false
  }
  await writeIndex(list.filter((e) => !(e.id === id && e.type === type)))
  return true
}

export async function purgeFromTrash(type: TrashType, id: string): Promise<boolean> {
  const list = await readIndex()
  const file = path.join(trashDir(), fileOf(type, id))
  try {
    assertDeletable(file)
    await fs.rm(file, { force: true })
  } catch {
    /* 文件可能已经不在了 */
  }
  await writeIndex(list.filter((e) => !(e.id === id && e.type === type)))
  return true
}

export async function emptyTrash(): Promise<boolean> {
  const list = await readIndex()
  for (const e of list) {
    const file = path.join(trashDir(), fileOf(e.type, e.id))
    try {
      assertDeletable(file)
      await fs.rm(file, { force: true })
    } catch {
      /* 单个文件删不掉不影响清空索引 */
    }
  }
  await writeIndex([])
  return true
}
