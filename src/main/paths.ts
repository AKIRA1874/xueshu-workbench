import { app } from 'electron'
import { promises as fs, existsSync, readFileSync, mkdirSync, writeFileSync, copyFileSync, statSync } from 'fs'
import path from 'path'

/**
 * 路径边界：一个地方定义「安装 / 缓存 / 数据 / 工作区」。
 *
 * 铁律：
 * 1. 安装目录只读。应用、Agent、迁移、备份、清理都不许往里写、改名、删除。
 * 2. Chromium 的 userData / sessionData / logs / crashDumps / temp 全部进 cacheRoot。
 * 3. 业务数据（配置、会话、论文、译文、图片、视频、任务）只进 dataRoot。
 * 4. 用户文件只进工作区；数据目录可以改，改的时候只复制、不删除。
 */

const APP_DIR = '黑猫'
const DATA_POINTER = 'data-path.txt'

function localAppData(): string {
  const fromEnv = String(process.env.LOCALAPPDATA ?? '').trim()
  if (fromEnv) return fromEnv
  return path.join(app.getPath('home'), 'AppData', 'Local')
}

/** 打包后是 exe 所在目录；开发时是工程根。永远只读。 */
export function installRoot(): string {
  return app.isPackaged ? path.dirname(app.getPath('exe')) : app.getAppPath()
}

export function cacheRoot(): string {
  // 缓存跟着数据根走，但放在 .cache 子目录里，备份时排除
  return path.join(dataRoot(), '.cache')
}

export function defaultDataRoot(): string {
  const configured = String(process.env.XUESHU_DEFAULT_DATA_ROOT ?? '').trim()
  if (configured && path.isAbsolute(configured)) return path.resolve(configured)
  return path.join(localAppData(), APP_DIR, 'data')
}

export function dataPointerPath(): string {
  return path.join(app.getPath('appData'), APP_DIR, DATA_POINTER)
}

/** 用户没指定工作目录时，默认使用系统文档目录下的工作区。 */
export function defaultWorkspaceRoot(): string {
  const configured = String(process.env.XUESHU_DEFAULT_WORKSPACE_ROOT ?? '').trim()
  if (configured && path.isAbsolute(configured)) return path.resolve(configured)
  try {
    return path.join(app.getPath('documents'), `${APP_DIR}工作区`)
  } catch {
    return path.join(app.getPath('home'), 'Documents', `${APP_DIR}工作区`)
  }
}

/**
 * 换数据根/换 userData 时，safeStorage 的主钥在 `runtime/Local State`。
 * 新目录没有主钥就直接建新的，旧配置里 `enc:` 开头的 Key 会全部解不开。
 * 这里把旧位置的主钥文件原样带过来；只读旧文件，只写新缓存目录。
 */
export function adoptLegacyCryptoState(cacheBase: string): string | null {
  const target = path.join(cacheBase, 'runtime', 'Local State')
  try {
    if (existsSync(target) && statSync(target).size > 16) return null
  } catch {
    /* 读不到就继续找旧主钥 */
  }
  const install = installRoot()
  const candidates = [
    path.join(install, 'data', 'runtime', 'Local State'),
    path.join(path.dirname(install), 'data', 'runtime', 'Local State'),
    path.join(path.dirname(install), '黑猫-data', 'runtime', 'Local State'),
    path.join(path.dirname(path.dirname(install)), '黑猫-data', 'runtime', 'Local State'),
    path.join(app.getPath('appData'), APP_DIR, 'Local State'),
    path.join(app.getPath('appData'), APP_DIR, 'runtime', 'Local State')
  ]
  for (const from of candidates) {
    try {
      if (!existsSync(from) || statSync(from).size <= 16) continue
      mkdirSync(path.dirname(target), { recursive: true })
      copyFileSync(from, target)
      return from
    } catch {
      /* 单个候选失败继续下一个 */
    }
  }
  return null
}

let cachedDataRoot = ''

/** 临时数据根只对本次进程生效，不能写回正式数据指针。 */
export function isDataRootOverridden(): boolean {
  const target = String(process.env.XUESHU_DATA_ROOT ?? '').trim()
  return Boolean(target && path.isAbsolute(target))
}

/**
 * 业务数据根。指针文件记在 %APPDATA%\黑猫\data-path.txt。
 * 指针指向安装目录（历史版本可能这样）时直接拒绝，回退到标准位置；
 * 旧目录原样留着，由迁移逻辑复制，不删除。
 */
export function dataRoot(): string {
  if (cachedDataRoot) return cachedDataRoot
  let saved = ''
  const testRoot = String(process.env.XUESHU_DATA_ROOT ?? '').trim()
  if (testRoot && path.isAbsolute(testRoot)) {
    cachedDataRoot = path.resolve(testRoot)
    return cachedDataRoot
  }
  try {
    saved = readFileSync(dataPointerPath(), 'utf8').replace(/^\uFEFF/, '').trim()
  } catch {
    /* 首次启动还没有指针 */
  }
  let target = saved
  if (!target || !path.isAbsolute(target) || isInside(target, installRoot())) {
    target = defaultDataRoot()
  }
  cachedDataRoot = target
  return cachedDataRoot
}

/** 只给设置页「换数据位置」用；切换后要重启 */
export function setDataRoot(next: string): void {
  cachedDataRoot = path.resolve(next)
}

export function writeDataPointer(target: string): void {
  if (isDataRootOverridden()) return
  mkdirSync(path.dirname(dataPointerPath()), { recursive: true })
  mkdirSync(target, { recursive: true })
  // 同步写，保证切换后立刻重启也能读到；内容就是一个绝对路径
  writeFileSync(dataPointerPath(), path.resolve(target), 'utf8')
}

/** child 是否在 parent 内（等于也算） */
export function isInside(child: string, parent: string): boolean {
  const a = path.resolve(String(child ?? ''))
  const b = path.resolve(String(parent ?? ''))
  if (!a || !b) return false
  const rel = path.relative(b, a)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export function isInInstall(target: string): boolean {
  return isInside(target, installRoot())
}

/** 应用内部写：只允许数据目录与缓存目录 */
export function assertManagedWritable(target: string): void {
  const abs = path.resolve(String(target ?? ''))
  if (isInInstall(abs)) throw new Error(`拒绝写入安装目录：${abs}`)
  if (isInside(abs, dataRoot()) || isInside(abs, cacheRoot())) return
  throw new Error(`越界写入：只允许数据目录与缓存目录（${abs}）`)
}

/** 工具写文件：允许用户工作区，但安装目录一律拒绝 */
export function assertNotInstall(target: string): void {
  const abs = path.resolve(String(target ?? ''))
  if (isInInstall(abs)) throw new Error(`安装目录只读，拒绝改动：${abs}`)
}

function internalDataError(abs: string, verb: string): Error {
  return new Error(
    `${verb}被拒绝：${abs} 在黑猫自己的数据目录里，这是应用的内部存储（配置、会话、论文、译文、密钥都在里面），助手不能直接改。` +
      `要处理论文或译文请用对应的文稿功能；普通文件请写到用户的工作目录。`
  )
}

/**
 * 助手替用户做文件操作时的写边界（write_file / edit_file / move_file 及其撤销）。
 * 与「应用内部存储」正好相反：用户目录一律放行，应用自己的数据目录与缓存目录反而一律拒绝——
 * 否则助手可以把草稿写进 sessions/、改写 config.json，绕过界面把应用状态弄坏。
 */
export function assertUserFileWritable(target: string): void {
  const abs = path.resolve(String(target ?? ''))
  if (isInInstall(abs)) throw new Error(`安装目录只读，拒绝改动：${abs}`)
  if (isInside(abs, dataRoot()) || isInside(abs, cacheRoot())) throw internalDataError(abs, '写入')
}

/** 同上，针对删除与「把文件从数据目录挪走」 */
export function assertUserFileDeletable(target: string): void {
  const abs = path.resolve(String(target ?? ''))
  if (isInInstall(abs)) throw new Error(`安装目录只读，拒绝删除：${abs}`)
  if (isInside(abs, dataRoot()) || isInside(abs, cacheRoot())) throw internalDataError(abs, '删除')
}

/** 这条路径是不是应用自己的内部存储（数据目录或缓存目录之内） */
export function isInternalDataPath(target: string): boolean {
  const abs = path.resolve(String(target ?? ''))
  return isInside(abs, dataRoot()) || isInside(abs, cacheRoot())
}

/** 删除：只允许数据目录 / 缓存目录里的子路径；安装目录永远不行 */
export function assertDeletable(target: string): void {
  const abs = path.resolve(String(target ?? ''))
  if (isInInstall(abs)) throw new Error(`安装目录只读，拒绝删除：${abs}`)
  if (!isInside(abs, dataRoot()) && !isInside(abs, cacheRoot())) {
    throw new Error(`拒绝删除数据目录之外的路径：${abs}`)
  }
  if (path.resolve(abs) === path.resolve(dataRoot()) || path.resolve(abs) === path.resolve(cacheRoot())) {
    throw new Error('拒绝对数据根目录整体删除')
  }
}

export interface PathAudit {
  installRoot: string
  dataRoot: string
  cacheRoot: string
  workspaceRoot: string
  pointer: string
  violations: string[]
  legacy: { path: string; exists: boolean; hint: string }[]
}

/** 启动/设置页用的自检：只读，不修、不删 */
export function auditPaths(workspaceRoots: string[] = []): PathAudit {
  const install = installRoot()
  const data = dataRoot()
  const cache = cacheRoot()
  const violations: string[] = []
  if (isInside(data, install)) violations.push('数据目录位于安装目录内')
  if (isInside(cache, install)) violations.push('缓存目录位于安装目录内')
  for (const w of workspaceRoots) {
    if (w && isInside(w, install)) violations.push(`工作区位于安装目录内：${w}`)
  }
  const legacy = [
    { path: path.join(install, 'data'), hint: '旧版 Chromium 运行时，已不再写入，保留不动' },
    { path: path.join(path.dirname(install), '黑猫-data'), hint: '旧版业务数据，可复制到新位置后保留' },
    { path: path.join(app.getPath('appData'), APP_DIR, 'data'), hint: '更早版本的运行时目录' }
  ].map((x) => ({ ...x, exists: existsSync(x.path) }))
  return {
    installRoot: install,
    dataRoot: data,
    cacheRoot: cache,
    workspaceRoot: defaultWorkspaceRoot(),
    pointer: dataPointerPath(),
    violations,
    legacy
  }
}

/** 递归复制缺失文件；目标已有文件绝不覆盖 */
async function copyMissingTree(src: string, dst: string): Promise<{ files: number; bytes: number }> {
  let files = 0
  let bytes = 0
  let entries
  try {
    entries = await fs.readdir(src, { withFileTypes: true })
  } catch {
    return { files, bytes }
  }
  await fs.mkdir(dst, { recursive: true })
  for (const entry of entries) {
    const from = path.join(src, entry.name)
    const to = path.join(dst, entry.name)
    if (entry.isDirectory()) {
      const sub = await copyMissingTree(from, to)
      files += sub.files
      bytes += sub.bytes
      continue
    }
    try {
      await fs.access(to)
      continue
    } catch {
      /* 目标没有才复制 */
    }
    try {
      await fs.copyFile(from, to)
      const st = await fs.stat(to)
      files += 1
      bytes += st.size
    } catch {
      /* 单个文件失败不影响整体 */
    }
  }
  return { files, bytes }
}

export interface MigrateReport {
  ok: boolean
  from: string
  to: string
  files: number
  bytes: number
  error?: string
}

/**
 * 把当前数据目录复制到新位置，校验后切指针。
 * 不删除、不改名、不移动源目录。
 */
export async function migrateDataRoot(nextTarget?: string): Promise<MigrateReport> {
  const from = dataRoot()
  const to = path.resolve(nextTarget?.trim() || defaultDataRoot())
  if (from === to) return { ok: true, from, to, files: 0, bytes: 0 }
  if (isInside(to, installRoot())) {
    return { ok: false, from, to, files: 0, bytes: 0, error: '目标在安装目录内，拒绝迁移' }
  }
  try {
    const copied = await copyMissingTree(from, to)
    // 校验：配置能读、会话目录条数不少于源
    const countOf = async (dir: string): Promise<number> => {
      try {
        return (await fs.readdir(dir)).length
      } catch {
        return 0
      }
    }
    const srcSessions = await countOf(path.join(from, 'sessions'))
    const dstSessions = await countOf(path.join(to, 'sessions'))
    if (dstSessions < srcSessions) {
      return { ok: false, from, to, files: copied.files, bytes: copied.bytes, error: '复制校验失败：会话数量不一致' }
    }
    writeDataPointer(to)
    setDataRoot(to)
    return { ok: true, from, to, files: copied.files, bytes: copied.bytes }
  } catch (err) {
    return { ok: false, from, to, files: 0, bytes: 0, error: err instanceof Error ? err.message : String(err) }
  }
}
