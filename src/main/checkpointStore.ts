import { promises as fs } from 'fs'
import path from 'path'
import { asUserFileOperation, moveFileAtomic, writeBytesAtomic, writeTextAtomic } from './atomic.ts'
import { sha256Bytes } from './fileHash.ts'
import { buildChangeSet, hashText, type ChangeSet } from '../shared/changeSet.ts'
import { diffHunks, revertHunks } from '../shared/hunks.ts'

/**
 * Checkpoint：把一次工具变更记成可恢复的账。
 *
 * 现在先按「会话 + 轮次 + 工具调用」存单条 ChangeSet；A-07 的 TaskRun 会
 * 把多条 change 聚成步骤级 checkpoint。这里先把恢复能力打穿：
 * - update：用 backup 还原，并校验当前文件仍是 afterHash（防止覆盖用户后来手改）
 * - create：删除新建文件
 * - move：移回源路径；若目标原本存在，再从 backup 还原目标
 *
 * 恢复一律按字节做：工具的备份是 copyFile 出来的原件，直接按字节写回，
 * PDF、图片才不会因为一次 utf-8 解码被改掉。
 */
export interface CheckpointEntry {
  id: string
  sessionId: string
  seq: number
  toolCallId: string
  tool: string
  at: number
  change: ChangeSet
}

export interface RestoreResult {
  ok: boolean
  error?: string
  restored?: string
  /** 部分回退后还剩多少块没撤 */
  remaining?: number
  /** 部分回退后的新变更账（用于继续撤剩下的块）；已经撤干净时不再给 */
  change?: ChangeSet
  /** 这次回退把这条变更撤干净了：文件与变更前一致 */
  reverted?: boolean
}

export class CheckpointStore {
  private file: string

  constructor(file: string) {
    this.file = file
  }

  async append(entry: CheckpointEntry): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true })
    await fs.appendFile(this.file, `${JSON.stringify(entry)}\n`, 'utf-8')
  }

  async list(sessionId: string): Promise<CheckpointEntry[]> {
    let raw = ''
    try {
      raw = await fs.readFile(this.file, 'utf-8')
    } catch {
      return []
    }
    const out: CheckpointEntry[] = []
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      try {
        const row = JSON.parse(line) as CheckpointEntry
        if (row.sessionId === sessionId && row.change) out.push(row)
      } catch {
        /* 单行坏了不拖垮整个会话 */
      }
    }
    return out
  }

  async last(sessionId: string): Promise<CheckpointEntry | null> {
    const list = await this.list(sessionId)
    return list.length ? list[list.length - 1] : null
  }
}

/** 恢复一条 ChangeSet；调用前不删 checkpoint，失败可以再试。 */
export async function restoreChange(change: ChangeSet): Promise<RestoreResult> {
  if (!change?.path) return { ok: false, error: '变更缺少路径' }
  // 撤销是替用户把文件改回去：走用户文件边界，而不是「只许写数据目录」的应用存储边界
  return asUserFileOperation(async () => {
    if (change.kind === 'create') return restoreCreate(change)
    if (change.kind === 'update') return restoreUpdate(change)
    if (change.kind === 'move') return restoreMove(change)
    return { ok: false, error: `未知变更类型：${String(change.kind)}` }
  })
}

/**
 * 只回退选中的 hunk，未选中的改动留在文件里。
 * 必须先确认当前文件仍是 afterHash、备份仍是 beforeHash，否则拒绝覆盖。
 */
export async function revertChangeHunks(change: ChangeSet, selected: number[]): Promise<RestoreResult> {
  if (!change?.path) return { ok: false, error: '变更缺少路径' }
  if (change.kind !== 'update') return { ok: false, error: '只有 update 变更能逐块回退' }
  if (!change.backupPath) return { ok: false, error: '这条变更没有备份，无法逐块回退' }
  if (!Array.isArray(selected) || selected.length === 0) return { ok: false, error: '没有选中任何块' }
  const backupPath = change.backupPath
  return asUserFileOperation(async () => {
    const current = await readText(change.path)
    if (current === null) return { ok: false, error: '目标文件已不存在' }
    if (hashText(current) !== change.afterHash) return { ok: false, error: '文件在变更后又被修改，拒绝覆盖' }
    const backup = await readText(backupPath)
    if (backup === null) return { ok: false, error: '备份文件不存在或不可读' }
    if (hashText(backup) !== change.beforeHash) return { ok: false, error: '备份内容与变更前 hash 不一致，拒绝覆盖' }
    const hunks = diffHunks(backup, current)
    const indexes = [...new Set(selected.filter((i) => Number.isInteger(i) && i >= 0 && i < hunks.length))]
    if (indexes.length === 0) return { ok: false, error: '选中的块不在这次变更里' }
    try {
      const next = revertHunks(current, hunks, indexes)
      await writeTextAtomic(change.path, next, { bak: false })
      const remaining = hunks.length - indexes.length
      if (remaining <= 0) return { ok: true, restored: change.path, remaining: 0, reverted: true }
      // 新账仍然以「原始备份 + 原始 beforeHash」为基线，而不是以撤了一半的中间态为基线：
      // 否则再点「全部撤销」会把文件退回「两处都改过」的状态，方向正好反了。
      const nextChange = buildChangeSet({
        tool: change.tool,
        kind: 'update',
        path: change.path,
        before: backup,
        after: next,
        diff: '',
        backupPath
      })
      return { ok: true, restored: change.path, remaining, change: nextChange }
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) }
    }
  })
}

async function restoreCreate(change: ChangeSet): Promise<RestoreResult> {
  const current = await readText(change.path)
  if (current === null) return { ok: true, restored: change.path }
  if (hashText(current) !== change.afterHash) {
    return { ok: false, error: '文件在变更后又被修改，拒绝删除' }
  }
  await fs.unlink(change.path)
  return { ok: true, restored: change.path }
}

async function restoreUpdate(change: ChangeSet): Promise<RestoreResult> {
  if (!change.backupPath) return { ok: false, error: '这条变更没有备份，无法还原' }
  const current = await readText(change.path)
  if (current === null) return { ok: false, error: '目标文件已不存在' }
  if (hashText(current) !== change.afterHash) {
    return { ok: false, error: '文件在变更后又被修改，拒绝覆盖' }
  }
  const backupBytes = await readBytes(change.backupPath)
  if (backupBytes === null) return { ok: false, error: '备份文件不存在或不可读' }
  if (hashText(backupBytes.toString('utf-8')) !== change.beforeHash) {
    return { ok: false, error: '备份内容与变更前 hash 不一致，拒绝覆盖' }
  }
  if (change.backupSha256 && sha256Bytes(backupBytes) !== change.backupSha256) {
    return { ok: false, error: '备份与变更前的字节哈希不一致，拒绝覆盖' }
  }
  // 按字节写回备份原件：原文件若是二进制或含特殊编码，经 utf-8 解码再编码就不是原来的字节了
  await writeBytesAtomic(change.path, backupBytes, { bak: false })
  return { ok: true, restored: change.path }
}

async function restoreMove(change: ChangeSet): Promise<RestoreResult> {
  if (!change.fromPath) return { ok: false, error: '移动变更缺少源路径' }
  // 三件事都核对完再动文件：任何一步不过，文件原地不动
  const movedBytes = await readBytes(change.path)
  if (movedBytes === null) return { ok: false, error: '移动后的目标文件已不存在' }
  const movedOk = change.afterSha256
    ? sha256Bytes(movedBytes) === change.afterSha256
    : hashText(movedBytes.toString('utf-8')) === change.afterHash
  if (!movedOk) return { ok: false, error: '移动后的文件又被修改，拒绝移回' }
  if (await exists(change.fromPath)) {
    return { ok: false, error: '源路径已被占用，拒绝移回' }
  }
  // 覆盖移动：目标原本存在，先备份了它；先把备份按字节核对清楚
  let targetBytes: Buffer | null = null
  if (change.backupPath) {
    targetBytes = await readBytes(change.backupPath)
    if (targetBytes === null) return { ok: false, error: '被覆盖原件的备份不存在或不可读，拒绝移回' }
    if (change.backupSha256 && sha256Bytes(targetBytes) !== change.backupSha256) {
      return { ok: false, error: '备份与被覆盖原件的字节哈希不一致，拒绝移回' }
    }
  }
  await moveFileAtomic(change.path, change.fromPath)
  // 移回源之后，把被覆盖的目标按字节恢复回来
  if (targetBytes) await writeBytesAtomic(change.path, targetBytes, { bak: false })
  return { ok: true, restored: change.fromPath }
}

async function readText(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf-8')
  } catch {
    return null
  }
}

async function readBytes(file: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(file)
  } catch {
    return null
  }
}

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false
  )
}
