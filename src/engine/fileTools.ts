// 说明：写 / 改 / 移三类文件工具，从 tools.ts 拆出来单独成模块。
// 它们决定「助手能改哪些文件」，所以一律在 asUserFileOperation 里执行：
// 用户目录放行，黑猫自己的数据目录禁入（两条边界的定义见 main/writeGuard.ts）。
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { bool, int, nullable, obj, opt, str, unsafe, unknown } from '@earendil-works/pi-schema'
import { promises } from 'fs'
import path from 'path'
import { assertUserFileDeletable, assertUserFileWritable, defaultWorkspaceRoot } from '../main/paths.ts'
import { asUserFileOperation, moveFileAtomic, stageTextWrite } from '../main/atomic.ts'
import { sha256Bytes } from '../main/fileHash.ts'
import { diffBlockText } from '../shared/diffText.ts'
import { buildChangeSet } from '../shared/changeSet.ts'
import { fail, ok } from '../shared/toolResult.ts'

export interface FileToolCtx {
  /** 相对路径的解析起点；空 = 默认工作目录 */
  roots: string[]
  /** 覆盖前留原件的目录（数据目录下的 backups） */
  backupDir?: string
  log?: (line: string) => void
}

export function resolveInRoots(input: string, roots: string[]): { ok: true; full: string } | { ok: false; reason: string } {
  const raw = (input ?? '').trim()
  if (!raw) return { ok: false, reason: '路径为空' }
  const base = roots.find((r) => String(r ?? '').trim()) ?? defaultWorkspaceRoot()
  const full = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(base, raw)
  return { ok: true, full }
}

/** 写/改/移动前留一份原文件：备份目录由会话传入，文件名带时间戳，失败不阻断主操作 */
async function backupBeforeWrite(file: string, backupDir?: string): Promise<string | null> {
  if (!backupDir) return null
  try {
    const stat = await promises.stat(file)
    if (!stat.isFile()) return null
    await promises.mkdir(backupDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
    const base = path.basename(file).replace(/[^\w.\-\u4e00-\u9fa5]/g, '_')
    const dest = path.join(backupDir, `${base}.${stamp}-${Math.random().toString(36).slice(2, 6)}.bak`)
    // copyFile 是按字节复制的：PDF、图片的原件在这里不会被解码
    await promises.copyFile(file, dest)
    return dest
  } catch {
    return null
  }
}

/**
 * 动手之前先过一遍边界。真正的落盘（stageTextWrite / moveFileAtomic）也会再校验一次，
 * 但那是在建目录、留备份之后——被拒的操作不该在数据目录里留下备份或空目录。
 * 返回 null 表示放行，否则是给模型看的拒绝原因。
 */
function preflight(files: { path: string; mode: 'write' | 'delete' }[]): string | null {
  try {
    for (const f of files) {
      if (f.mode === 'delete') assertUserFileDeletable(f.path)
      else assertUserFileWritable(f.path)
    }
    return null
  } catch (err) {
    return String((err as Error)?.message ?? err)
  }
}

/** 前 8KB 里出现 NUL 字节就当二进制：不拿它当文本解码，diff 与文本 hash 留空 */
function looksBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8192).includes(0)
}

/** 读出文本与字节 hash；文件不存在时 existed=false */
async function readOriginal(file: string): Promise<{ existed: boolean; text: string; sha256?: string }> {
  try {
    const buf = await promises.readFile(file)
    return { existed: true, text: looksBinary(buf) ? '' : buf.toString('utf-8'), sha256: sha256Bytes(buf) }
  } catch {
    return { existed: false, text: '' }
  }
}

export function createWriteFileTool(ctx: FileToolCtx): AgentTool<any> {
  return {
    name: 'write_file',
    label: '写文件',
    description:
      '把文本写入本机任意目录里的文件（覆盖写），但黑猫自己的数据目录除外——草稿、笔记、转换结果请写到用户的工作目录。文件已存在时会自动备份。写入超过 2MB 会被拒绝。',
    parameters: obj({
      path: str({ description: '目标文件路径', minLength: 1 }),
      content: str({ description: '要写入的完整文本' })
    }),
    outputSchema: obj({
      path: str(),
      bytes: int({ minimum: 0 }),
      backup: nullable(str()),
      change: opt(unsafe(unknown()))
    }),
    replay: 'never',
    executionMode: 'sequential',
    execute: async (_toolCallId: string, params: any): Promise<any> =>
      asUserFileOperation(async () => {
        const resolved = resolveInRoots(params?.path, ctx.roots)
        if (!resolved.ok) return fail(`写入失败：${resolved.reason}`)
        const denied = preflight([{ path: resolved.full, mode: 'write' }])
        if (denied) return fail(`写入失败：${denied}`)
        const content = String(params?.content ?? '')
        const bytes = Buffer.byteLength(content, 'utf-8')
        if (bytes > 2097152) return fail('写入失败：内容超过 2MB，请拆分成多个文件')
        try {
          await promises.mkdir(path.dirname(resolved.full), { recursive: true })
          const orig = await readOriginal(resolved.full)
          if (orig.existed && orig.text === content) {
            return ok(`内容未变化，未重复写入 ${resolved.full}`, { path: resolved.full, bytes, backup: null })
          }
          const backup = await backupBeforeWrite(resolved.full, ctx.backupDir)
          const staged = await stageTextWrite(resolved.full, content)
          try {
            await staged.commit()
          } catch (err) {
            await staged.abort()
            throw err
          }
          const diff = diffBlockText(orig.text, content)
          const change = buildChangeSet({
            tool: 'write_file',
            kind: orig.existed ? 'update' : 'create',
            path: resolved.full,
            before: orig.text,
            after: content,
            diff,
            backupPath: backup,
            backupSha256: orig.existed ? orig.sha256 : undefined
          })
          return ok(`已写入 ${resolved.full}（${bytes} 字节）${backup ? `\n原文件已备份到 ${backup}` : ''}${diff}`, {
            path: resolved.full,
            bytes,
            backup,
            change
          })
        } catch (err) {
          return fail(`写入失败：${String((err as Error)?.message ?? err)}`)
        }
      })
  }
}

export function createEditFileTool(ctx: FileToolCtx): AgentTool<any> {
  return {
    name: 'edit_file',
    label: '改文件',
    description:
      '在本机任意目录里的文件内做精确文本替换（黑猫自己的数据目录除外）：把 old_string 换成 new_string。old_string 必须与文件内容完全一致（含缩进）；若匹配到多处，需要提供更长的上下文或设置 replace_all。原文会先备份。',
    parameters: obj({
      path: str({ description: '要修改的文件路径', minLength: 1 }),
      old_string: str({ description: '被替换的原文片段（需唯一）', minLength: 1 }),
      new_string: str({ description: '替换后的文本，可为空字符串表示删除' }),
      replace_all: opt(bool({ description: '是否替换所有匹配项，默认 false' }))
    }),
    outputSchema: obj({
      path: str(),
      replaced: int({ minimum: 0 }),
      backup: nullable(str()),
      change: opt(unsafe(unknown()))
    }),
    replay: 'never',
    executionMode: 'sequential',
    execute: async (_toolCallId: string, params: any): Promise<any> =>
      asUserFileOperation(async () => {
        const resolved = resolveInRoots(params?.path, ctx.roots)
        if (!resolved.ok) return fail(`修改失败：${resolved.reason}`)
        const denied = preflight([{ path: resolved.full, mode: 'write' }])
        if (denied) return fail(`修改失败：${denied}`)
        const oldStr = String(params?.old_string ?? '')
        const newStr = String(params?.new_string ?? '')
        if (!oldStr) return fail('修改失败：old_string 不能为空')
        try {
          const orig = await readOriginal(resolved.full)
          if (!orig.existed) return fail(`修改失败：文件不存在 ${resolved.full}`)
          const before = orig.text
          const count = before.split(oldStr).length - 1
          if (count === 0) return fail('修改失败：文件里找不到 old_string，请先 read_file 核对原文（注意缩进和换行）')
          if (count > 1 && !params?.replace_all) {
            return fail(`修改失败：old_string 匹配到 ${count} 处，请补充更长的上下文，或设置 replace_all=true`)
          }
          const after = params?.replace_all ? before.split(oldStr).join(newStr) : before.replace(oldStr, newStr)
          if (after === before) {
            return ok(`替换前后内容相同，未重复写入 ${resolved.full}`, { path: resolved.full, replaced: 0, backup: null })
          }
          const backup = await backupBeforeWrite(resolved.full, ctx.backupDir)
          const staged = await stageTextWrite(resolved.full, after)
          try {
            await staged.commit()
          } catch (err) {
            await staged.abort()
            throw err
          }
          const diff = diffBlockText(before, after)
          const change = buildChangeSet({
            tool: 'edit_file',
            kind: 'update',
            path: resolved.full,
            before,
            after,
            diff,
            backupPath: backup,
            backupSha256: orig.sha256
          })
          return ok(
            `已修改 ${resolved.full}（替换 ${params?.replace_all ? count : 1} 处）${backup ? `\n原文件已备份到 ${backup}` : ''}${diff}`,
            { path: resolved.full, replaced: params?.replace_all ? count : 1, backup, change }
          )
        } catch (err) {
          return fail(`修改失败：${String((err as Error)?.message ?? err)}`)
        }
      })
  }
}

export function createMoveFileTool(ctx: FileToolCtx): AgentTool<any> {
  return {
    name: 'move_file',
    label: '移动文件',
    description:
      '在本机任意目录内移动或重命名文件（黑猫自己的数据目录除外）。目标已存在时会拒绝，除非显式设置 overwrite=true（会先按字节备份目标，可撤销）。',
    parameters: obj({
      source: str({ description: '源文件路径', minLength: 1 }),
      target: str({ description: '目标路径', minLength: 1 }),
      overwrite: opt(bool({ description: '是否覆盖已存在的目标文件' }))
    }),
    outputSchema: obj({
      from: str(),
      to: str(),
      backup: nullable(str()),
      change: opt(unsafe(unknown()))
    }),
    prepareArguments: (args: any) => {
      const a = args ?? {}
      return { source: a.source ?? a.from ?? '', target: a.target ?? a.to ?? '', overwrite: a.overwrite }
    },
    replay: 'never',
    executionMode: 'sequential',
    execute: async (_toolCallId: string, params: any): Promise<any> =>
      asUserFileOperation(async () => {
        const fromArg = params?.source ?? params?.from ?? ''
        const toArg = params?.target ?? params?.to ?? ''
        const src = resolveInRoots(fromArg, ctx.roots)
        if (!src.ok) return fail(`移动失败：${src.reason}`)
        const dst = resolveInRoots(toArg, ctx.roots)
        if (!dst.ok) return fail(`移动失败：${dst.reason}`)
        const denied = preflight([
          { path: src.full, mode: 'delete' },
          { path: dst.full, mode: 'write' }
        ])
        if (denied) return fail(`移动失败：${denied}`)
        try {
          if (!(await promises.stat(src.full)).isFile()) return fail('移动失败：源路径不是文件')
          await promises.mkdir(path.dirname(dst.full), { recursive: true })
          const exists = await promises.stat(dst.full).then(() => true, () => false)
          if (exists && !params?.overwrite) return fail(`移动失败：目标已存在 ${dst.full}，如需覆盖请设置 overwrite=true`)
          // 先把两边的字节 hash 都记下来：撤销时按它核对「移过来的还是当初那份」「备份没坏」
          const moving = await promises.readFile(src.full)
          const targetHash = exists ? await promises.readFile(dst.full).then(sha256Bytes, () => undefined) : undefined
          const backup = exists ? await backupBeforeWrite(dst.full, ctx.backupDir) : null
          await moveFileAtomic(src.full, dst.full)
          const movedContent = looksBinary(moving) ? '' : moving.toString('utf-8')
          const change = buildChangeSet({
            tool: 'move_file',
            kind: 'move',
            path: dst.full,
            fromPath: src.full,
            before: movedContent,
            after: movedContent,
            diff: `${src.full} → ${dst.full}`,
            backupPath: backup,
            afterSha256: sha256Bytes(moving),
            backupSha256: targetHash
          })
          return ok(`已移动 ${src.full} → ${dst.full}${backup ? `\n原目标已备份到 ${backup}` : ''}`, {
            from: src.full,
            to: dst.full,
            backup,
            change
          })
        } catch (err) {
          return fail(`移动失败：${String((err as Error)?.message ?? err)}`)
        }
      })
  }
}
