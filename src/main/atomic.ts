import { promises as fs } from 'fs'
import { AsyncLocalStorage } from 'async_hooks'
import path from 'path'

/**
 * 落盘的全部写操作都从这里走。
 *
 * 三件事：
 * 1. 原子写：先写 `.tmp`，fsync 后 rename 覆盖。写到一半断电，磁盘上仍是旧版本。
 * 2. 回滚点：覆盖前把旧文件复制一份 `.bak`，读取失败时自动回退并上报。
 * 3. 串行化：同一个文件上的并发写排队执行，不会互相截断或覆盖字段。
 */

const chains = new Map<string, Promise<unknown>>()
/** 当前异步上下文已经持有哪些 key 的锁；用来允许「锁内再锁同一 key」直接执行，避免自锁 */
const holding = new AsyncLocalStorage<Set<string>>()
/**
 * 当前异步代码在替谁落盘：
 * - app：应用自己的存储（配置、会话、论文、译文），只许写数据目录与缓存目录；
 * - user：助手替用户做的文件操作（write_file / edit_file / move_file 及其撤销），
 *   用户目录放行，但应用自己的数据目录反而一律拒绝——助手不能绕过界面去改配置和会话。
 */
type FileActor = 'app' | 'user'
const actor = new AsyncLocalStorage<FileActor>()

/** 把一段代码标成「用户授权的文件操作」；里面的落盘按用户文件边界校验 */
export function asUserFileOperation<T>(job: () => Promise<T>): Promise<T> {
  return actor.run('user', job)
}

export function isUserFileOperation(): boolean {
  return actor.getStore() === 'user'
}

/** 同一 key 上的任务串行执行；前一个失败不影响后一个。锁内重入同一 key 时直接执行，不会自己等自己 */
export function serialize<T>(key: string, job: () => Promise<T>): Promise<T> {
  const held = holding.getStore()
  if (held?.has(key)) return job()

  const prev = chains.get(key) ?? Promise.resolve()
  const next = new Set(held ?? [])
  next.add(key)
  return holding.run(next, () => {
    const run = prev.then(job, job)
    const tail = run.then(
      () => undefined,
      () => undefined
    )
    chains.set(key, tail)
    void tail.then(() => {
      if (chains.get(key) === tail) chains.delete(key)
    })
    return run
  })
}

type RecoverReporter = (info: { file: string; kind: 'json' }) => void
let reportRecover: RecoverReporter | null = null

/** 写/删边界由主进程注入；单元测试没有 Electron，就不启用 */
type WriteGuard = (file: string, mode: 'write' | 'delete') => void
let writeGuard: WriteGuard | null = null

export function setWriteGuard(fn: WriteGuard | null): void {
  writeGuard = fn
}

function guard(file: string, mode: 'write' | 'delete'): void {
  writeGuard?.(file, mode)
}

/** 主进程启动后注册，用来把「从备份恢复」上报到界面 */
export function setRecoverReporter(fn: RecoverReporter | null): void {
  reportRecover = fn
}

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false
  )
}

/** 写文本：tmp → fsync → rename；默认先留一份 .bak */
export async function writeTextAtomic(
  file: string,
  text: string,
  opts: { bak?: boolean } = {}
): Promise<void> {
  if (opts.bak !== false && (await exists(file))) {
    await fs.copyFile(file, `${file}.bak`).catch(() => undefined)
  }
  const staged = await stageTextWrite(file, text)
  try {
    await staged.commit()
  } catch (err) {
    await staged.abort()
    throw err
  }
}

/**
 * 写字节：PDF、图片这类二进制文件必须走这里。
 * 用文本接口恢复它们时，utf-8 解码会把认不出的字节换成 U+FFFD，再写回去文件就坏了。
 * 是否留 .bak 由调用方决定：撤销恢复时备份本身就是原件，不需要再留。
 */
export async function writeBytesAtomic(file: string, data: Buffer, opts: { bak?: boolean } = {}): Promise<void> {
  if (opts.bak !== false && (await exists(file))) {
    await fs.copyFile(file, `${file}.bak`).catch(() => undefined)
  }
  const staged = await stageBytesWrite(file, data)
  try {
    await staged.commit()
  } catch (err) {
    await staged.abort()
    throw err
  }
}

export async function stageBytesWrite(file: string, data: Buffer): Promise<StagedTextWrite> {
  guard(file, 'write')
  const dir = path.dirname(file)
  await fs.mkdir(dir, { recursive: true })
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  const fh = await fs.open(temp, 'w')
  try {
    await fh.writeFile(data)
    await fh.sync()
  } catch (err) {
    await fh.close().catch(() => undefined)
    await fs.unlink(temp).catch(() => undefined)
    throw err
  } finally {
    await fh.close().catch(() => undefined)
  }
  return stagedWriteHandle(file, temp)
}

/**
 * 分段写：先把内容完整写进同目录临时文件并 fsync，但不碰目标文件。
 * commit 只做原子 rename（短暂占用时有限重试）；abort 只删临时文件。这样“确认前/确认后”有明确边界，
 * 写到一半失败时目标文件仍是旧版本。
 */
export interface StagedTextWrite {
  file: string
  temp: string
  commit: () => Promise<void>
  abort: () => Promise<void>
}

async function renameStagedFile(temp: string, file: string): Promise<void> {
  // Windows 的短暂文件占用可能让原子替换报 EPERM/EBUSY；最多重试 4 次，共等待 150ms。
  // 不删旧目标、不回退到直接写入，重试耗尽时仍保留原文件。
  for (let retry = 0; ; retry += 1) {
    try {
      await fs.rename(temp, file)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if ((code !== 'EPERM' && code !== 'EBUSY') || retry >= 4) throw err
      await new Promise<void>((resolve) => setTimeout(resolve, 10 * 2 ** retry))
    }
  }
}

function stagedWriteHandle(file: string, temp: string): StagedTextWrite {
  let settled = false
  let committing: Promise<void> | undefined
  return {
    file,
    temp,
    commit: async () => {
      if (settled || committing) throw new Error(`staged write already settled: ${temp}`)
      committing = renameStagedFile(temp, file)
      try {
        await committing
        settled = true
        memo.delete(file)
      } finally {
        committing = undefined
      }
    },
    abort: async () => {
      // 正在提交时先等结果，避免重试途中删掉临时文件；失败后仍可清理。
      await committing?.catch(() => undefined)
      if (settled) return
      settled = true
      await fs.unlink(temp).catch(() => undefined)
    }
  }
}

export async function stageTextWrite(file: string, text: string): Promise<StagedTextWrite> {
  guard(file, 'write')
  const dir = path.dirname(file)
  await fs.mkdir(dir, { recursive: true })
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  const fh = await fs.open(temp, 'w')
  try {
    await fh.writeFile(text, 'utf8')
    await fh.sync()
  } catch (err) {
    await fh.close().catch(() => undefined)
    await fs.unlink(temp).catch(() => undefined)
    throw err
  } finally {
    await fh.close().catch(() => undefined)
  }
  return stagedWriteHandle(file, temp)
}

/** 移动文件：同盘优先 rename；跨盘回退为“临时文件 → fsync → rename → 删源”，不直接写目标 */
export async function moveFileAtomic(source: string, target: string): Promise<void> {
  guard(target, 'write')
  guard(source, 'delete')
  await fs.mkdir(path.dirname(target), { recursive: true })
  try {
    await fs.rename(source, target)
    memo.delete(target)
    return
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EXDEV') throw err
  }
  const temp = `${target}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    await fs.copyFile(source, temp)
    const fh = await fs.open(temp, 'r+')
    try {
      await fh.sync()
    } finally {
      await fh.close()
    }
    await fs.rename(temp, target)
    await fs.unlink(source)
    memo.delete(target)
  } catch (err) {
    await fs.unlink(temp).catch(() => undefined)
    throw err
  }
}

/** 写 JSON：串行 + 原子 + 回滚点 */
export async function writeJsonAtomic(file: string, data: unknown, opts: { bak?: boolean; indent?: number } = {}): Promise<void> {
  const text = JSON.stringify(data, null, opts.indent ?? 2)
  await serialize(file, () => writeTextAtomic(file, text, { bak: opts.bak }))
}

/**
 * 读 JSON：解析失败时回退 `.bak`，并把回退结果写回主文件。
 * 文件本来就不存在时返回 { data: null, recovered: false }，不当作错误。
 * 两份都坏时：记进 damaged 清单（界面会提示），并沿用这个文件上一次读到的内容，
 * 不让列表因为一个坏文件整段变空。
 */
const lastGood = new Map<string, unknown>()
const damaged = new Set<string>()

export function damagedFiles(): string[] {
  return [...damaged]
}

export async function readJsonRecover<T>(
  file: string
): Promise<{ data: T | null; recovered: boolean; stale?: boolean }> {
  const raw = await fs.readFile(file, 'utf8').catch(() => null)
  if (raw !== null) {
    try {
      const data = JSON.parse(raw) as T
      lastGood.set(file, data)
      return { data, recovered: false }
    } catch {
      /* 落到备份分支 */
    }
  } else if (!(await exists(`${file}.bak`))) {
    return { data: null, recovered: false }
  }

  try {
    const backup = await fs.readFile(`${file}.bak`, 'utf8')
    const data = JSON.parse(backup) as T
    lastGood.set(file, data)
    // 用备份覆盖坏文件，避免每次启动都走恢复分支
    await writeTextAtomic(file, backup, { bak: false }).catch(() => undefined)
    reportRecover?.({ file, kind: 'json' })
    return { data, recovered: true }
  } catch {
    damaged.add(file)
    const good = lastGood.get(file)
    return good !== undefined ? { data: good as T, recovered: false, stale: true } : { data: null, recovered: false }
  }
}

/** 删文件时顺手把回滚点一起带走 */
export async function removeWithBackup(file: string): Promise<void> {
  guard(file, 'delete')
  await serialize(file, async () => {
    await fs.unlink(file).catch(() => undefined)
    await fs.unlink(`${file}.bak`).catch(() => undefined)
    memo.delete(file)
  })
}

/**
 * 读 JSON 的进程内缓存：按 mtime + size 判新旧。
 * 侧栏索引每次都扫三个目录，以前是把每个 JSON 全量 parse 一遍；
 * 条目一多，每次落盘后的刷新就是几百次同步 IO。这里只重解析变过的文件。
 */
const memo = new Map<string, { mtimeMs: number; size: number; data: unknown }>()

export async function readJsonMemo<T>(file: string): Promise<T | null> {
  const st = await fs.stat(file).catch(() => null)
  if (!st) {
    memo.delete(file)
    return null
  }
  const hit = memo.get(file)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.data as T
  const { data } = await readJsonRecover<T>(file)
  if (data === null) {
    memo.delete(file)
    return null
  }
  memo.set(file, { mtimeMs: st.mtimeMs, size: st.size, data })
  return data
}
