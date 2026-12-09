import { diffHunks, type Hunk } from './hunks.ts'

/**
 * ChangeSet：一次写操作的“可审事务”契约。
 *
 * 以前工具只返回一句“已写入”，diff 和备份埋在文本里，界面没法逐块审、
 * 也没法用同一个 token 回滚。这里把一次变更固定成结构化对象：
 * 谁改的、改了哪个文件、前后 hash、diff、备份、undoToken。
 *
 * 注意：这是契约层，不负责写盘；写盘事务由 A-04 接。
 */
export type ChangeKind = 'create' | 'update' | 'move'

export interface ChangeSet {
  id: string
  tool: string
  kind: ChangeKind
  /** 变更后的路径（move 的目标） */
  path: string
  /** 仅 move 有：源路径 */
  fromPath?: string
  beforeHash: string
  afterHash: string
  beforeBytes: number
  afterBytes: number
  /** 统一 diff 文本；move 时是“源 → 目标”的说明 */
  diff: string
  /** 行级 hunk：界面逐块接受/拒绝，主进程按同一坐标回退 */
  hunks: Hunk[]
  addedLines: number
  removedLines: number
  backupPath: string | null
  /** 回滚凭据；A-04 用它找到 backup / 新建文件记录 */
  undoToken: string
  createdAt: number
  /** 变更后文件的字节 SHA-256（move_file 必带）：二进制文件撤销时按它核对 */
  afterSha256?: string
  /** 被覆盖的那份原件的字节 SHA-256（覆盖移动必带）：恢复前先核对备份没坏 */
  backupSha256?: string
}

export interface BuildChangeInput {
  tool: string
  kind: ChangeKind
  path: string
  fromPath?: string
  before: string
  after: string
  diff?: string
  hunks?: Hunk[]
  backupPath?: string | null
  /** 测试可固定 id/时间；生产不传 */
  id?: string
  now?: number
  afterSha256?: string
  backupSha256?: string
}

/** 32 位 FNV-1a：只用于“内容是否相同/回滚后是否还原”的快速校验，不做密码学。 */
export function hashText(text: string): string {
  let hash = 0x811c9dc5
  const value = String(text ?? '')
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

export function buildChangeSet(input: BuildChangeInput): ChangeSet {
  const before = String(input.before ?? '')
  const after = String(input.after ?? '')
  const id = input.id ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const diff = input.diff ?? ''
  const stat = diffStat(diff)
  return {
    id,
    tool: input.tool,
    kind: input.kind,
    path: input.path,
    ...(input.fromPath ? { fromPath: input.fromPath } : {}),
    beforeHash: hashText(before),
    afterHash: hashText(after),
    beforeBytes: byteLength(before),
    afterBytes: byteLength(after),
    diff,
    hunks: input.hunks ?? diffHunks(before, after),
    addedLines: stat.added,
    removedLines: stat.removed,
    backupPath: input.backupPath ?? null,
    undoToken: `undo:${id}`,
    createdAt: input.now ?? Date.now(),
    ...(input.afterSha256 ? { afterSha256: input.afterSha256 } : {}),
    ...(input.backupSha256 ? { backupSha256: input.backupSha256 } : {})
  }
}

/** 只统计正文的 +/-，不把 diff 头 `+++ / ---` 算进去。 */
export function diffStat(diff: string): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of String(diff ?? '').split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) added += 1
    else if (line.startsWith('-')) removed += 1
  }
  return { added, removed }
}

export function changeSetSummary(change: ChangeSet): string {
  const target = change.kind === 'move' && change.fromPath ? `${change.fromPath} → ${change.path}` : change.path
  return `${change.kind} ${target} · +${change.addedLines} -${change.removedLines}`
}

function byteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x7f) bytes += 1
    else if (code <= 0x7ff) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4
      i += 1
    } else bytes += 3
  }
  return bytes
}
