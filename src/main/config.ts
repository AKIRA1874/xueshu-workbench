import { app, safeStorage } from 'electron'
import { promises as fs, existsSync, readFileSync } from 'fs'
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'crypto'
import { execFileSync } from 'child_process'
import path from 'path'
import { classifyModelKind, inferModel, type ModelCaps, type ModelKind } from './modelCatalog'
import { serialize, writeJsonAtomic } from './atomic'
import {
  assertManagedWritable,
  dataPointerPath,
  dataRoot,
  defaultWorkspaceRoot,
  installRoot as pathInstallRoot,
  isDataRootOverridden,
  writeDataPointer
} from './paths'

export type ApiFormat = 'openai' | 'anthropic' | 'ollama'

/** 思考档：off 表示不发推理参数 */
export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high'

/** 生成类参数，按模型用途解释；对话/翻译忽略 */
export interface MediaParams {
  size?: string
  aspectRatio?: string
  seconds?: number
  mode?: 'text' | 'keyframe' | 'reference'
  n?: number
}

/**
 * 模型槽：模型 + 本槽位的思考档 + 生成参数。
 * 所有「能选模型」的地方都用它，不再各自读全局开关。
 */
export interface ModelSlot {
  providerId: string
  modelId: string
  /** 不填 = 跟随全局默认（runtime.thinkingLevel） */
  thinking?: ThinkingLevel
  params?: MediaParams
}

export interface LlmConfig {
  baseUrl: string
  apiKey: string
  model: string
  temperature: number
  maxTokens: number
  /** 官方标注的上下文窗口，给预算提示用 */
  contextWindow: number
  /** 协议：openai 兼容 / anthropic messages / ollama */
  apiFormat?: ApiFormat
  /** 该模型是否支持推理档位 */
  reasoning?: boolean
  /** 推理参数怎么发：openai=reasoning_effort；none=不发 */
  reasoningDialect?: 'openai' | 'none'
  /** 本槽位实际要用的思考档；由 resolveSlot 写入 */
  thinking?: ThinkingLevel
  /** 该模型是否支持图片输入 */
  vision?: boolean
  /** 价格口径快照，成本账本用 */
  pricing?: PricingConfig
  /** 命中的供应商 id；builtin: 开头表示走 pi 内置 provider */
  providerId?: string
}

/** 任务权限：计划只出方案，确认在动手前问一句，自主不打断，完全访问全部放行 */
export type PermissionMode = 'plan' | 'confirm' | 'auto' | 'full'

export interface ProviderModel extends ModelCaps {
  id: string
  label: string
  /** 这条模型拿来干什么：对话 / 生图 / 视频。旧配置没有这个字段，读的时候按名字补 */
  kind: ModelKind
  enabled: boolean
  source: 'fetched' | 'manual' | 'preset'
  addedAt: number
  /** 推理参数方言；没填时按 reasoning 推断（true → openai） */
  reasoningDialect?: 'openai' | 'none'
  /** 视频按秒计价，只用于预估和账本 */
  pricePerSecond?: number
  priceCurrency?: string
}

export interface Provider {
  id: string
  name: string
  baseUrl: string
  apiFormat: ApiFormat
  /** 内存里是明文，落盘时由 safeStorage 加密 */
  apiKey: string
  enabled: boolean
  models: ProviderModel[]
  lastCheck?: { at: number; ok: boolean; ms: number; message?: string }
}

export interface ModelRef {
  providerId: string
  modelId: string
}

export interface PricingConfig {
  currency: string
  inputPerMillion: number
  outputPerMillion: number
}

export interface WorkspaceConfig {
  /** 唯一默认工作目录；未指定具体目录的任务都落在这里 */
  defaultRoot: string
  /** 与 defaultRoot 同步的单元素数组，保留给旧代码按 roots 读 */
  roots: string[]
}

/** 翻译模块的默认值：这些以前散落在翻译页顶部，现在集中在设置里 */
export interface TranslatePrefs {
  target: string
  style: 'academic' | 'literal' | 'plain'
  exportFormat: 'mono' | 'dual' | 'txt'
}

/** 论文模块的默认值 */
export interface PaperPrefs {
  words: number
  exportStyle: 'gbt' | 'apa' | 'mla' | 'chicago' | 'ieee' | 'latex' | 'bib'
}

export interface UiPrefs {
  /** 模块侧栏宽度，记忆到像素 */
  sidebarWidth: number
  /** 界面整体缩放：小 0.96 / 标准 1.06 / 大 1.14 / 特大 1.22 */
  fontScale: number
  /** 主题：深色 / 浅色 / 跟随系统 */
  theme: 'dark' | 'light' | 'system'
}

export interface MediaModelRef {
  provider: string
  model: string
}

export interface MediaPrefs {
  imageModel?: ModelSlot
  classifierModel?: ModelSlot
  videoModel?: ModelSlot
}

/** 视频生成的默认参数；具体值仍按模型能力裁剪 */
export interface VideoPrefs {
  mode: 'text' | 'keyframe' | 'reference'
  seconds: number
  size: string
  aspectRatio: string
}

/** 会话运行参数，全部透传给 pi Agent / Models */
export interface RuntimePrefs {
  thinkingLevel: 'off' | 'low' | 'medium' | 'high'
  cacheRetention: 'none' | 'short' | 'long'
  transport: 'auto' | 'sse' | 'websocket' | 'websocket-cached'
  /** 采样参数 JSON，直接透传给 pi Models，例如 {"top_p":0.9} */
  sampling: string
  /** 按思考档覆盖采样参数，例如 {"high":{"top_p":0.8}} */
  samplingByThinking: string
  maxTurns: number
  tokenBudget: number
  steeringMode: 'one-at-a-time' | 'all'
  followUpMode: 'one-at-a-time' | 'all'
  telemetry: boolean
  /** 兼容旧配置；后台预热暂时禁用，不派发额外请求。 */
  cacheWarming: boolean
  /** 附加请求头 JSON，例如 {"x-gateway-key":"..."} */
  headers: string
  /** 远程运行时：把模型请求转发到自建代理 */
  remoteMode: boolean
  remoteUrl: string
  remoteToken: string
}

/** 一个 MCP 服务器条目；兼容 Claude/Codex 的 mcpServers 形状 */
export interface McpServerEntry {
  type?: 'stdio' | 'http'
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  enabled?: boolean
  description?: string
  /** 单次请求超时，秒 */
  timeout?: number
}

export interface AppConfig {
  version: number
  /** 供应商 → 端点 → 模型 */
  providers: Provider[]
  /** 对话默认用哪个 */
  activeModel: ModelRef
  /** 按工序分配：翻译要快、论文要长上下文、图片走视觉模型；每项都带自己的思考档 */
  defaults: { chat: ModelSlot; translate: ModelSlot; paper: ModelSlot; vision: ModelSlot }
  /**
   * 曾经指定过、但供应商/模型现在已不存在的引用。
   * 这类槽位在归一化时已经被改成「自动」，这里只留一条只读记录给设置页备查（v9 §3 包2 第5条）。
   */
  legacyRefs?: LegacyRef[]
  /** 当前生效的对话模型快照，兼容老代码路径 */
  llm: LlmConfig
  permission: PermissionMode
  pricing: PricingConfig
  workspace: WorkspaceConfig
  /** 上次选中的工作区目录 */
  project: string
  /** 一次性的默认工作区迁移标记 */
  workspaceMigrated?: boolean
  /** 翻译并发路数（1-8） */
  translateConcurrency: number
  translate: TranslatePrefs
  paper: PaperPrefs
  ui: UiPrefs
  /** 运行参数：思考档、缓存、队列、预算、遥测 */
  runtime: RuntimePrefs
  /** 图像/分类/视频模型选择 */
  media: MediaPrefs
  /** 视频生成默认参数 */
  video: VideoPrefs
  /** 外部 MCP 服务器，键是服务器名 */
  mcpServers: Record<string, McpServerEntry>
  /** 网络：HTTP/HTTPS 代理，留空直连 */
  network: { proxyUrl: string }
}

const EMPTY_REF: ModelRef = { providerId: '', modelId: '' }

/** 悬空引用记录：只读、可审计，不会再被当成可用模型 */
export interface LegacyRef {
  providerId: string
  modelId: string
  /** 原来用在哪：defaults.chat / translate / paper / vision / activeModel */
  where: string
  /** 发现时间（毫秒） */
  at: number
}

export const DEFAULT_CONFIG: AppConfig = {
  version: 3,
  providers: [],
  activeModel: { ...EMPTY_REF },
  defaults: {
    chat: { ...EMPTY_REF },
    translate: { ...EMPTY_REF, thinking: 'off' },
    paper: { ...EMPTY_REF, thinking: 'low' },
    vision: { ...EMPTY_REF, thinking: 'off' }
  },
  llm: {
    baseUrl: '',
    apiKey: '',
    model: '',
    temperature: 0.7,
    maxTokens: 4096,
    contextWindow: 128000,
    apiFormat: 'openai'
  },
  permission: 'full',
  pricing: {
    currency: 'CNY',
    inputPerMillion: 0,
    outputPerMillion: 0
  },
  workspace: {
    defaultRoot: defaultWorkspaceRoot(),
    roots: [defaultWorkspaceRoot()]
  },
  project: defaultWorkspaceRoot(),
  translateConcurrency: 3,
  translate: {
    target: '中文',
    style: 'academic',
    exportFormat: 'dual'
  },
  paper: {
    words: 600,
    exportStyle: 'gbt'
  },
  ui: {
    sidebarWidth: 264,
    fontScale: 1.12,
    theme: 'dark'
  },
  runtime: {
    thinkingLevel: 'medium',
    cacheRetention: 'short',
    transport: 'auto',
    sampling: '{}',
    samplingByThinking: '{}',
    maxTurns: 30,
    tokenBudget: 2_000_000,
    steeringMode: 'one-at-a-time',
    followUpMode: 'one-at-a-time',
    telemetry: true,
    cacheWarming: false,
    headers: '',
    remoteMode: false,
    remoteUrl: '',
    remoteToken: ''
  },
  media: {},
  video: {
    mode: 'text',
    seconds: 5,
    size: '720P',
    aspectRatio: '16:9'
  },
  mcpServers: {},
  network: { proxyUrl: '' }
}

/** 安装根目录：打包后为 exe 所在目录，开发时工程根目录。只读，不在这里写任何东西。 */
export function installRoot(): string {
  return pathInstallRoot()
}

/**
 * 所有业务数据落在 dataRoot()。
 * 首次启动会把实际路径写进 %APPDATA%\黑猫\data-path.txt；
 * 以后覆盖安装、换安装目录，仍然读回同一个位置。
 */
export function dataDir(): string {
  return dataRoot()
}

/** 可能存着旧版本数据的位置，按可信度排序；只读取，不删除 */
function legacyDataDirs(): string[] {
  const install = installRoot()
  const parent = path.dirname(install)
  const configuredInstall = String(process.env.XUESHU_LEGACY_INSTALL_ROOT ?? '').trim()
  const configuredData = configuredInstall && path.isAbsolute(configuredInstall)
    ? [path.join(path.resolve(configuredInstall), 'data')]
    : []
  return [
    path.join(install, 'data'),
    path.join(parent, '黑猫-data'),
    ...configuredData,
    path.join(app.getAppPath(), 'data'),
    path.join(app.getPath('userData'), 'data'),
    path.join(app.getPath('appData'), 'xueshu-workbench', 'data'),
    path.join(app.getPath('appData'), '黑猫', 'data')
  ]
}

/** 递归补缺：目标已有文件绝不覆盖，避免新数据被旧备份盖回去 */
async function copyMissingTree(src: string, dst: string): Promise<void> {
  let entries
  try {
    entries = await fs.readdir(src, { withFileTypes: true })
  } catch {
    return
  }
  await fs.mkdir(dst, { recursive: true })
  for (const entry of entries) {
    const from = path.join(src, entry.name)
    const to = path.join(dst, entry.name)
    if (entry.isDirectory()) {
      await copyMissingTree(from, to)
      continue
    }
    try {
      await fs.access(to)
    } catch {
      await fs.copyFile(from, to).catch(() => undefined)
    }
  }
}

/** 合并旧配置里的供应商：只补目标没有的，不动已有 Key 和当前模型 */
async function mergeLegacyConfig(target: string, legacy: string): Promise<void> {
  try {
    const targetRaw = JSON.parse(await fs.readFile(target, 'utf8')) as {
      providers?: { id?: string; name?: string; baseUrl?: string; models?: unknown[] }[]
      activeModel?: unknown
    }
    const legacyRaw = JSON.parse(await fs.readFile(legacy, 'utf8')) as {
      providers?: { id?: string; name?: string; baseUrl?: string; models?: unknown[] }[]
      activeModel?: unknown
    }
    const targetProviders = Array.isArray(targetRaw.providers) ? targetRaw.providers : []
    const legacyProviders = Array.isArray(legacyRaw.providers) ? legacyRaw.providers : []
    const known = new Set(
      targetProviders.map((p) => `${p.id ?? ''}|${p.baseUrl ?? ''}|${p.name ?? ''}`.toLowerCase())
    )
    let changed = false
    for (const p of legacyProviders) {
      const key = `${p.id ?? ''}|${p.baseUrl ?? ''}|${p.name ?? ''}`.toLowerCase()
      if (!p.baseUrl) continue
      const same = targetProviders.find(
        (t) =>
          (p.id && t.id === p.id) ||
          (p.baseUrl && t.baseUrl === p.baseUrl) ||
          (p.name && t.name === p.name)
      )
      if (!same && !known.has(key)) {
        targetProviders.push(p)
        known.add(key)
        changed = true
        continue
      }
      // 同一个供应商补回旧配置里的模型；已有模型不覆盖
      if (same && Array.isArray(p.models)) {
        same.models = Array.isArray(same.models) ? same.models : []
        const have = new Set(same.models.map((m) => String((m as { id?: string })?.id ?? '')))
        for (const model of p.models) {
          const id = String((model as { id?: string })?.id ?? '')
          if (!id || have.has(id)) continue
          same.models.push(model)
          have.add(id)
          changed = true
        }
      }
    }
    if (changed || (!targetRaw.activeModel && legacyRaw.activeModel)) {
      const next = {
        ...targetRaw,
        providers: targetProviders,
        activeModel: targetRaw.activeModel ?? legacyRaw.activeModel
      }
      await fs.writeFile(target, JSON.stringify(next, null, 2), 'utf8')
    }
  } catch {
    /* 旧配置坏了不影响启动 */
  }
}

/** 启动时把旧目录里缺的会话/论文/译文补进来，并把配置里的供应商合并进来 */
async function mergeLegacyData(target: string): Promise<void> {
  const markerDir = path.join(target, '.legacy-merged')
  await fs.mkdir(markerDir, { recursive: true })
  for (const src of legacyDataDirs()) {
    if (!src || path.resolve(src) === path.resolve(target) || !existsSync(src)) continue
    const marker = path.join(markerDir, createHash('sha1').update(src).digest('hex'))
    try {
      await fs.access(marker)
      continue
    } catch {
      /* 这个旧目录还没合并过 */
    }
    for (const sub of ['sessions', 'papers', 'translate', 'templates', 'images', 'trash']) {
      const from = path.join(src, sub)
      if (!existsSync(from)) continue
      await copyMissingTree(from, path.join(target, sub))
    }
    for (const file of ['projects.json', 'glossary.json', 'glossary-libs.json']) {
      const from = path.join(src, file)
      if (!existsSync(from)) continue
      const to = path.join(target, file)
      try {
        await fs.access(to)
      } catch {
        await fs.copyFile(from, to).catch(() => undefined)
      }
    }
    const legacyConfig = path.join(src, 'config.json')
    const targetConfig = path.join(target, 'config.json')
    if (existsSync(legacyConfig)) {
      try {
        await fs.access(targetConfig)
        await mergeLegacyConfig(targetConfig, legacyConfig)
      } catch {
        await fs.copyFile(legacyConfig, targetConfig).catch(() => undefined)
      }
    }
    await fs.writeFile(marker, new Date().toISOString(), 'utf8').catch(() => undefined)
  }
}

/** 每天一份轻量备份：配置 + 会话 + 论文 + 译文，出问题能回到当天早上 */
async function dailyBackup(target: string): Promise<void> {
  const day = new Date().toISOString().slice(0, 10)
  const dir = path.join(target, 'backups', `auto-${day}`)
  try {
    await fs.access(dir)
    return
  } catch {
    /* 今天还没备份 */
  }
  await fs.mkdir(dir, { recursive: true })
  for (const sub of ['sessions', 'papers', 'translate']) {
    await copyMissingTree(path.join(target, sub), path.join(dir, sub))
  }
  for (const file of ['config.json', 'projects.json', 'glossary.json', 'glossary-libs.json']) {
    await fs.copyFile(path.join(target, file), path.join(dir, file)).catch(() => undefined)
  }
}


export function configPath(): string {
  return path.join(dataDir(), 'config.json')
}

// ---------- 密钥：落盘加密，读回解密 ----------

/** 读配置期间发现的问题（解密失败等），启动后写进日志并在界面提示 */
export const keyErrors: string[] = []

let machineSecretCache: string | null = null

/**
 * 本机固定密钥源，和 Chromium 的 userData / Local State 无关。
 * 这样换数据目录、清缓存、重装应用都不会把已保存的 Key 弄丢。
 */
function machineSecret(): string {
  if (machineSecretCache !== null) return machineSecretCache
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
      { encoding: 'utf8', windowsHide: true, timeout: 3000 }
    )
    const m = out.match(/MachineGuid\s+REG_SZ\s+([0-9a-f-]{20,})/i)
    machineSecretCache = m ? m[1].toLowerCase() : ''
  } catch {
    machineSecretCache = ''
  }
  return machineSecretCache
}

function machineKey(): Buffer | null {
  const secret = machineSecret()
  if (!secret) return null
  return scryptSync(secret, 'heimaokeys-v2', 32)
}

function sealWithMachine(plain: string): string | null {
  const key = machineKey()
  if (!key) return null
  try {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return `menc:${Buffer.concat([iv, tag, body]).toString('base64')}`
  } catch {
    return null
  }
}

function openWithMachine(stored: string): string | null {
  const key = machineKey()
  if (!key) return null
  try {
    const raw = Buffer.from(stored.slice(5), 'base64')
    const iv = raw.subarray(0, 12)
    const tag = raw.subarray(12, 28)
    const body = raw.subarray(28)
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}

function sealKey(plain: string): string {
  if (!plain) return ''
  if (plain.startsWith('enc:') || plain.startsWith('menc:')) return plain
  // plain: 是旧版的明文标记，不能把它误当成已经加密。
  if (plain.startsWith('plain:')) plain = plain.slice(6)
  if (!plain) return ''
  const machine = sealWithMachine(plain)
  if (machine) return machine
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return `enc:${safeStorage.encryptString(plain).toString('base64')}`
    }
  } catch {
    /* 不允许退回明文 */
  }
  throw new Error('无法加密 API 密钥：本机加密与系统密钥库均不可用，配置未保存')
}

/** llm 是运行时派生快照；磁盘只保留供应商的密封凭据。旧单端点先迁移再去快照。 */
function sealStoredConfig(raw: Record<string, unknown>): Record<string, unknown> {
  const parsed = raw as Partial<AppConfig>
  const providers = migrateLegacyProviders(parsed) ?? (Array.isArray(parsed.providers) ? parsed.providers : undefined)
  const next = { ...raw }
  if (parsed.llm && typeof parsed.llm === 'object') {
    const { apiKey: _apiKey, ...llm } = parsed.llm
    next.llm = llm
  }
  if (providers) {
    next.providers = providers.map((p) => ({ ...p, apiKey: sealKey(String(p?.apiKey ?? '')) }))
  }
  return next
}

/** 不可解析的旧档也可能含密钥：整份密封保留，不能另写一份明文 broken 备份。 */
function sealConfigArchive(raw: string): { encryptedConfig: string } {
  // 前置固定标记，避免畸形文本碰巧以 enc:/menc: 开头时被当作现成密文。
  return { encryptedConfig: sealKey(`config-archive:${raw}`) }
}

function openConfigArchive(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as { encryptedConfig?: unknown }
    if (typeof parsed?.encryptedConfig === 'string') {
      const plain = openKey(parsed.encryptedConfig)
      if (plain.startsWith('config-archive:')) return plain.slice('config-archive:'.length)
    }
  } catch {
    /* 损坏原文交给原有恢复路径处理 */
  }
  return raw
}

async function scrubConfigFile(file: string): Promise<void> {
  await serialize(file, async () => {
    let raw: string
    try {
      raw = (await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '')
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return
      throw err
    }
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid config')
    } catch {
      await writeJsonAtomic(file, sealConfigArchive(raw), { bak: false })
      return
    }
    if (typeof parsed.encryptedConfig === 'string' && /^(enc|menc):/.test(parsed.encryptedConfig)) return
    const sealed = sealStoredConfig(parsed)
    if (JSON.stringify(sealed) !== JSON.stringify(parsed)) {
      // 覆盖明文时禁止生成 .bak；现有历史备份由同一轮遍历分别密封。
      await writeJsonAtomic(file, sealed, { bak: false })
    }
  })
}

/** 只迁移配置及其历史副本，不改会话、论文、译文或用户文件；不跟随符号链接。 */
async function scrubConfigSecrets(root: string, inBackups = false): Promise<void> {
  const entries = await fs.readdir(root, { withFileTypes: true })
  for (const entry of entries) {
    const file = path.join(root, entry.name)
    // 每日备份含大量正文和媒体：只沿备份目录层级寻找配置，不扫描正文树或缓存。
    if (entry.isDirectory() && (entry.name === 'backups' ||
        (inBackups && !['sessions', 'papers', 'translate', '.cache', 'runtime', 'logs', 'pi', 'jobs', 'media', 'images', 'templates', 'trash'].includes(entry.name)))) {
      await scrubConfigSecrets(file, true)
    } else if (entry.isFile() && /^config\.json(?:$|[.-])/i.test(entry.name)) {
      await scrubConfigFile(file)
    }
  }
}

export function openKey(stored: string): string {
  if (!stored) return ''
  if (stored.startsWith('plain:')) return stored.slice(6)
  if (stored.startsWith('menc:')) {
    const plain = openWithMachine(stored)
    if (plain !== null) return plain
    keyErrors.push('API Key 解密失败：本机标识已变，请在设置里重新填写密钥')
    return ''
  }
  if (!stored.startsWith('enc:')) return stored
  try {
    return safeStorage.decryptString(Buffer.from(stored.slice(4), 'base64'))
  } catch {
    // 旧版 Chromium v10 密文依赖 userData/runtime/Local State 的 DPAPI 主钥；
    // 那份文件被重建（换目录、清缓存、换机器）就解不开了。新填的 Key 走 menc:，不再依赖它。
    keyErrors.push('API Key 解密失败：旧版系统密钥库已变，请在设置里重新填写密钥（新填入的 Key 会改用本机加密保存）')
    return ''
  }
}

function normalizeApiFormat(raw: unknown): ApiFormat {
  return raw === 'anthropic' || raw === 'ollama' ? raw : 'openai'
}

function normalizeModel(raw: Partial<ProviderModel>, now: number): ProviderModel | null {
  const id = String(raw.id ?? '').trim()
  if (!id) return null
  const caps = inferModel(id)
  // 老配置没有 kind：按名字认一次，认不出来当对话模型
  const inferred = classifyModelKind(id)
  const declared: ModelKind =
    raw.kind === 'image' || raw.kind === 'video' || raw.kind === 'chat' ? raw.kind : inferred
  // 历史 bug：video 被统一判成 image。没有手动锁定过就按名字纠正一次
  const kind: ModelKind =
    declared === 'image' && inferred === 'video' && raw.capsSource !== 'manual' ? 'video' : declared
  return {
    id,
    label: String(raw.label ?? '').trim() || id,
    kind,
    contextWindow: Number(raw.contextWindow) > 0 ? Number(raw.contextWindow) : caps.contextWindow,
    maxOutput: Number(raw.maxOutput) > 0 ? Number(raw.maxOutput) : caps.maxOutput,
    vision: raw.vision !== undefined ? Boolean(raw.vision) : caps.vision,
    tools: raw.tools !== undefined ? Boolean(raw.tools) : caps.tools,
    reasoning: raw.reasoning !== undefined ? Boolean(raw.reasoning) : caps.reasoning,
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : true,
    source: raw.source === 'fetched' || raw.source === 'manual' ? raw.source : 'preset',
    capsSource:
      raw.capsSource === 'api' || raw.capsSource === 'manual' || raw.capsSource === 'inferred'
        ? raw.capsSource
        : raw.source === 'manual'
          ? 'manual'
          : 'inferred',
    addedAt: Number(raw.addedAt) || now,
    reasoningDialect:
      raw.reasoningDialect === 'none' || raw.reasoningDialect === 'openai' ? raw.reasoningDialect : undefined,
    pricePerSecond:
      Number.isFinite(Number(raw.pricePerSecond)) && Number(raw.pricePerSecond) > 0
        ? Number(raw.pricePerSecond)
        : undefined,
    priceCurrency: String(raw.priceCurrency ?? '').trim() || undefined
  }
}

function normalizeProvider(raw: Partial<Provider>, index: number, now: number): Provider | null {
  const name = String(raw.name ?? '').trim()
  const baseUrl = String(raw.baseUrl ?? '').trim()
  if (!name && !baseUrl) return null
  const models = (Array.isArray(raw.models) ? raw.models : [])
    .map((m) => normalizeModel(m as Partial<ProviderModel>, now))
    .filter((m): m is ProviderModel => Boolean(m))
  return {
    id: String(raw.id ?? '').trim() || `pv-${now.toString(36)}-${index}`,
    name: name || '未命名供应商',
    baseUrl,
    apiFormat: normalizeApiFormat(raw.apiFormat),
    apiKey: String(raw.apiKey ?? ''),
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : true,
    models,
    lastCheck: raw.lastCheck
  }
}

/** 老配置只有一份 llm + 一个 models[]，迁移成一个「自定义端点」供应商 */
function migrateLegacyProviders(parsed: Partial<AppConfig>): Provider[] | null {
  if (Array.isArray(parsed.providers) && parsed.providers.length > 0) return null
  const llm = parsed.llm
  if (!llm || !String(llm.baseUrl ?? '').trim() || !String(llm.model ?? '').trim()) return null
  const now = Date.now()
  const legacy = Array.isArray((parsed as { models?: unknown }).models)
    ? ((parsed as { models?: { id: string; label?: string; contextWindow?: number }[] }).models ?? [])
    : []
  const ids = new Map<string, string>()
  ids.set(String(llm.model), String(llm.model))
  for (const m of legacy) if (m?.id) ids.set(String(m.id), String(m.label ?? m.id))
  const models: ProviderModel[] = [...ids.entries()].map(([id, label]) => {
    const caps = inferModel(id)
    const known = legacy.find((m) => m?.id === id)
    return {
      id,
      label,
      kind: classifyModelKind(id),
      contextWindow: Number(known?.contextWindow) || caps.contextWindow,
      maxOutput: caps.maxOutput,
      vision: caps.vision,
      tools: caps.tools,
      reasoning: caps.reasoning,
      enabled: true,
      source: 'preset',
      addedAt: now
    }
  })
  return [
    {
      id: 'pv-legacy',
      name: '原端点',
      baseUrl: String(llm.baseUrl),
      apiFormat: 'openai',
      apiKey: String(llm.apiKey ?? ''),
      enabled: true,
      models
    }
  ]
}

function normalizeRef(ref: Partial<ModelRef> | null | undefined, fallback: ModelRef): ModelRef {
  // 只有「这个字段根本没提交」才沿用旧值。
  // 显式提交空串 = 用户选了「自动」，必须原样保留，不能再回落成某个具体模型。
  if (ref === undefined || ref === null) return fallback
  return {
    providerId: String(ref.providerId ?? '').trim(),
    modelId: String(ref.modelId ?? '').trim()
  }
}

export function isThinkingLevel(raw: unknown): raw is ThinkingLevel {
  return raw === 'off' || raw === 'low' || raw === 'medium' || raw === 'high'
}

/** 槽位归一：兼容旧的 {provider, model} 与新的 {providerId, modelId} */
function normalizeSlot(raw: unknown, fallback: ModelSlot): ModelSlot {
  const r = (raw ?? {}) as Partial<ModelSlot> & { provider?: string; model?: string }
  // 只提交 thinking（例如只换思考档）时，模型沿用旧值；
  // 显式写空串才表示「改成自动」。两者必须区分，否则一次改档位会把模型清掉。
  const hasProvider = 'providerId' in r || 'provider' in r
  const hasModel = 'modelId' in r || 'model' in r
  const providerId = hasProvider ? String(r.providerId ?? r.provider ?? '').trim() : fallback.providerId
  const modelId = hasModel ? String(r.modelId ?? r.model ?? '').trim() : fallback.modelId
  if (!providerId || !modelId) {
    // 明确写进来的空槽 = 用户选了「自动」；不能拿旧值把它填回去
    return { providerId: '', modelId: '', thinking: fallback.thinking }
  }
  const thinking = isThinkingLevel(r.thinking) ? r.thinking : fallback.thinking
  const params =
    r.params && typeof r.params === 'object'
      ? {
          size: r.params.size ? String(r.params.size) : undefined,
          aspectRatio: r.params.aspectRatio ? String(r.params.aspectRatio) : undefined,
          seconds: Number(r.params.seconds) > 0 ? Number(r.params.seconds) : undefined,
          mode:
            r.params.mode === 'text' || r.params.mode === 'keyframe' || r.params.mode === 'reference'
              ? r.params.mode
              : undefined,
          n: Number(r.params.n) > 0 ? Number(r.params.n) : undefined
        }
      : fallback.params
  return { providerId, modelId, thinking, params }
}

/** 上一次 merge 是否发生了老端点迁移，loadConfig 据此落盘一次，避免每次启动都重算 */
let lastMergeMigrated = false

function merge(base: AppConfig, patch: Partial<AppConfig>): AppConfig {
  const now = Date.now()
  const migrated = migrateLegacyProviders(patch)
  lastMergeMigrated = Boolean(migrated)
  const rawProviders = migrated ?? (Array.isArray(patch.providers) ? patch.providers : base.providers)
  const providers = rawProviders
    .map((p, i) => normalizeProvider(p as Partial<Provider>, i, now))
    .filter((p): p is Provider => Boolean(p))

  const style = patch.translate?.style
  const exportFormat = patch.translate?.exportFormat
  const paperStyle = patch.paper?.exportStyle
  const width = Number(patch.ui?.sidebarWidth)
  const scale = Number(patch.ui?.fontScale)
  const themeRaw = patch.ui?.theme

  const activeRaw = normalizeRef(patch.activeModel, base.activeModel)
  // 空 = 自动：不再强行回落到「第一个模型」并写死。
  // 自动只在解析时发生（见 resolvedRef），磁盘上始终保持空，换供应商能跟着变。
  // 显式选过但已解析不到（模型被删/供应商改名）→ 同样归为「自动」，不再保留这个死引用。
  const activeDangling = Boolean(
    activeRaw.providerId &&
      activeRaw.modelId &&
      !resolveRef({ providers } as AppConfig, activeRaw)
  )
  const activeModel = activeDangling ? { providerId: '', modelId: '' } : activeRaw
  // 悬空引用：显式选过、但供应商/模型已经不在配置里。改成「自动」，同时留一条只读记录。
  const dropped: LegacyRef[] = []
  // 每个工序的默认模型：显式选了但解析不到 → 归为「自动」，而不是换成别的具体模型
  const pickSlot = (raw: unknown, fallback: ModelSlot, where: string): ModelSlot => {
    const slot = normalizeSlot(raw, fallback)
    if (!slot.providerId || !slot.modelId) return { providerId: '', modelId: '', thinking: slot.thinking }
    if (resolveRef({ providers } as AppConfig, slot)) return slot
    dropped.push({ providerId: slot.providerId, modelId: slot.modelId, where, at: now })
    return { providerId: '', modelId: '', thinking: slot.thinking }
  }
  const defaults = {
    chat: pickSlot(patch.defaults?.chat, base.defaults.chat, 'defaults.chat'),
    translate: pickSlot(patch.defaults?.translate, base.defaults.translate, 'defaults.translate'),
    paper: pickSlot(patch.defaults?.paper, base.defaults.paper, 'defaults.paper'),
    vision: pickSlot(patch.defaults?.vision, base.defaults.vision, 'defaults.vision')
  }
  if (activeDangling) {
    dropped.push({ providerId: activeRaw.providerId, modelId: activeRaw.modelId, where: 'activeModel', at: now })
  }
  // 记录只增不减，但去掉「现在又能解析到」的（用户把模型加回来了，就不该再提示不存在），最多留 20 条
  const legacyRefs = [...(base.legacyRefs ?? []), ...dropped]
    .filter(
      (r) =>
        r &&
        !resolveRef({ providers } as AppConfig, { providerId: r.providerId, modelId: r.modelId })
    )
    .filter(
      (r, i, arr) => arr.findIndex((x) => x.where === r.where && x.providerId === r.providerId && x.modelId === r.modelId) === i
    )
    .slice(-20)

  // llm 快照跟随 activeModel，保证老代码路径（会话、翻译、论文）拿到的都是同一套端点。
  // activeModel 为空时按「自动」解析：配置顺序里第一个启用的供应商 + 第一个启用的对话模型。
  const hit =
    resolveRef({ providers } as AppConfig, activeModel) ??
    resolveRef({ providers } as AppConfig, firstModelRef({ providers } as AppConfig))
  const globalThinking = isThinkingLevel(patch.runtime?.thinkingLevel)
    ? patch.runtime!.thinkingLevel
    : base.runtime.thinkingLevel
  const llm: LlmConfig = {
    // 一个可用模型都解析不到时，快照必须是空的：否则删掉供应商后
    // 还会拿着旧 baseUrl/key 去请求，等于「删了又回来」换了个地方发生
    baseUrl: hit?.provider.baseUrl ?? '',
    apiKey: hit?.provider.apiKey ?? '',
    apiFormat: hit?.provider.apiFormat ?? normalizeApiFormat(patch.llm?.apiFormat),
    model: hit?.model.id ?? '',
    temperature: Number.isFinite(Number(patch.llm?.temperature)) ? Number(patch.llm?.temperature) : base.llm.temperature,
    maxTokens: Number(patch.llm?.maxTokens) > 0 ? Number(patch.llm?.maxTokens) : base.llm.maxTokens,
    contextWindow: Number(patch.llm?.contextWindow) > 0 ? Number(patch.llm?.contextWindow) : base.llm.contextWindow,
    pricing: { ...base.pricing, ...(patch.pricing ?? {}) },
    reasoning: hit?.model.reasoning ?? false,
    reasoningDialect: hit?.model.reasoningDialect,
    thinking: globalThinking,
    vision: hit?.model.vision,
    providerId: hit?.provider.id
  }

  const workspace = (() => {
    const incoming = String(patch.workspace?.defaultRoot ?? '').trim()
    const legacy = Array.isArray(patch.workspace?.roots)
      ? patch.workspace!.roots.map((x) => String(x ?? '').trim()).filter(Boolean)
      : []
    const resetToDefault = patch.workspace?.defaultRoot === '' && legacy.length === 0
    const defaultRoot = resetToDefault
      ? defaultWorkspaceRoot()
      : incoming || legacy[0] || base.workspace.defaultRoot || defaultWorkspaceRoot()
    return { defaultRoot, roots: [defaultRoot] }
  })()
  return {
    version: 3,
    providers,
    activeModel,
    defaults,
    legacyRefs,
    llm,
    permission: (patch.permission as PermissionMode) ?? base.permission,
    pricing: { ...base.pricing, ...(patch.pricing ?? {}) },
    workspace,
    project:
      typeof patch.project === 'string' && patch.project
        ? patch.project
        : base.project && base.project !== base.workspace.defaultRoot
          ? base.project
          : workspace.defaultRoot,
    workspaceMigrated: patch.workspaceMigrated ?? base.workspaceMigrated,
    translateConcurrency:
      typeof patch.translateConcurrency === 'number' ? patch.translateConcurrency : base.translateConcurrency,
    translate: {
      target: String(patch.translate?.target ?? '').trim() || base.translate.target,
      style: style === 'literal' || style === 'plain' || style === 'academic' ? style : base.translate.style,
      exportFormat:
        exportFormat === 'mono' || exportFormat === 'txt' || exportFormat === 'dual'
          ? exportFormat
          : base.translate.exportFormat
    },
    paper: {
      words: Number.isFinite(Number(patch.paper?.words)) && Number(patch.paper?.words) > 0 ? Number(patch.paper!.words) : base.paper.words,
      exportStyle:
        paperStyle === 'apa' || paperStyle === 'mla' || paperStyle === 'chicago' || paperStyle === 'ieee' || paperStyle === 'latex' || paperStyle === 'bib' || paperStyle === 'gbt'
          ? paperStyle
          : base.paper.exportStyle
    },
    ui: {
      sidebarWidth: Number.isFinite(width) && width >= 200 && width <= 460 ? Math.round(width) : base.ui.sidebarWidth,
      fontScale: scale >= 0.9 && scale <= 1.4 ? Math.round(scale * 100) / 100 : base.ui.fontScale,
      theme: themeRaw === 'light' || themeRaw === 'system' || themeRaw === 'dark' ? themeRaw : base.ui.theme
    },
    runtime: {
      thinkingLevel:
        patch.runtime?.thinkingLevel === 'off' ||
        patch.runtime?.thinkingLevel === 'low' ||
        patch.runtime?.thinkingLevel === 'medium' ||
        patch.runtime?.thinkingLevel === 'high'
          ? patch.runtime.thinkingLevel
          : base.runtime.thinkingLevel,
      cacheRetention:
        patch.runtime?.cacheRetention === 'none' ||
        patch.runtime?.cacheRetention === 'short' ||
        patch.runtime?.cacheRetention === 'long'
          ? patch.runtime.cacheRetention
          : base.runtime.cacheRetention,
      transport:
        patch.runtime?.transport === 'sse' ||
        patch.runtime?.transport === 'websocket' ||
        patch.runtime?.transport === 'websocket-cached' ||
        patch.runtime?.transport === 'auto'
          ? patch.runtime.transport
          : base.runtime.transport,
      sampling: typeof patch.runtime?.sampling === 'string' ? patch.runtime.sampling : base.runtime.sampling,
      samplingByThinking:
        typeof patch.runtime?.samplingByThinking === 'string'
          ? patch.runtime.samplingByThinking
          : base.runtime.samplingByThinking,
      maxTurns: Number(patch.runtime?.maxTurns) > 0 ? Math.round(Number(patch.runtime!.maxTurns)) : base.runtime.maxTurns,
      tokenBudget:
        Number(patch.runtime?.tokenBudget) > 0 ? Math.round(Number(patch.runtime!.tokenBudget)) : base.runtime.tokenBudget,
      steeringMode:
        patch.runtime?.steeringMode === 'all' || patch.runtime?.steeringMode === 'one-at-a-time'
          ? patch.runtime.steeringMode
          : base.runtime.steeringMode,
      followUpMode:
        patch.runtime?.followUpMode === 'all' || patch.runtime?.followUpMode === 'one-at-a-time'
          ? patch.runtime.followUpMode
          : base.runtime.followUpMode,
      telemetry: typeof patch.runtime?.telemetry === 'boolean' ? patch.runtime.telemetry : base.runtime.telemetry,
      cacheWarming:
        typeof patch.runtime?.cacheWarming === 'boolean' ? patch.runtime.cacheWarming : base.runtime.cacheWarming,
      headers: typeof patch.runtime?.headers === 'string' ? patch.runtime.headers : base.runtime.headers,
      remoteMode:
        typeof patch.runtime?.remoteMode === 'boolean' ? patch.runtime.remoteMode : base.runtime.remoteMode,
      remoteUrl: typeof patch.runtime?.remoteUrl === 'string' ? patch.runtime.remoteUrl.trim() : base.runtime.remoteUrl,
      remoteToken: typeof patch.runtime?.remoteToken === 'string' ? patch.runtime.remoteToken : base.runtime.remoteToken
    },
    media: {
      imageModel:
        patch.media && 'imageModel' in patch.media
          ? normalizeSlot(patch.media.imageModel, { providerId: '', modelId: '' })
          : base.media.imageModel,
      classifierModel:
        patch.media && 'classifierModel' in patch.media
          ? normalizeSlot(patch.media.classifierModel, { providerId: '', modelId: '' })
          : base.media.classifierModel,
      videoModel:
        patch.media && 'videoModel' in patch.media
          ? normalizeSlot(patch.media.videoModel, { providerId: '', modelId: '' })
          : (base.media.videoModel ?? { providerId: '', modelId: '' })
    },
    video: {
      mode:
        patch.video?.mode === 'keyframe' || patch.video?.mode === 'reference' || patch.video?.mode === 'text'
          ? patch.video.mode
          : base.video.mode,
      seconds:
        Number(patch.video?.seconds) > 0 ? Math.round(Number(patch.video!.seconds)) : base.video.seconds,
      size: String(patch.video?.size ?? '').trim() || base.video.size,
      aspectRatio: String(patch.video?.aspectRatio ?? '').trim() || base.video.aspectRatio
    },
    mcpServers:
      patch.mcpServers && typeof patch.mcpServers === 'object' && !Array.isArray(patch.mcpServers)
        ? patch.mcpServers
        : (base.mcpServers ?? {}),
    network: {
      proxyUrl: String(patch.network?.proxyUrl ?? base.network?.proxyUrl ?? '').trim()
    }
  }
}

/** 找某个 ref 对应的供应商与模型 */
export function resolveRef(
  cfg: Pick<AppConfig, 'providers'>,
  ref: ModelRef | null | undefined
): { provider: Provider; model: ProviderModel } | null {
  if (!ref?.providerId || !ref?.modelId) return null
  const provider = cfg.providers.find((p) => p.id === ref.providerId)
  if (!provider) return null
  const model = provider.models.find((m) => m.id === ref.modelId)
  if (!model) return null
  return { provider, model }
}

/** 按工序取一份可用的 LlmConfig：翻译、论文、视觉各用各的默认模型与思考档 */
export function llmFor(cfg: AppConfig, ref?: ModelRef | ModelSlot | null, temperature?: number): LlmConfig {
  // 空 ref = 自动：按配置顺序取第一个启用的对话模型，保证「没选」也能干活，且结果可预测
  const hit =
    resolveRef(cfg, ref ?? cfg.activeModel) ?? resolveRef(cfg, firstModelRef(cfg))
  if (!hit) return cfg.llm
  const slot = ref as ModelSlot | null | undefined
  return {
    baseUrl: hit.provider.baseUrl,
    apiKey: hit.provider.apiKey,
    apiFormat: hit.provider.apiFormat,
    model: hit.model.id,
    temperature: temperature ?? cfg.llm.temperature,
    maxTokens: hit.model.maxOutput || cfg.llm.maxTokens,
    contextWindow: hit.model.contextWindow,
    pricing: cfg.pricing,
    reasoning: hit.model.reasoning,
    reasoningDialect: hit.model.reasoningDialect,
    thinking: isThinkingLevel(slot?.thinking) ? slot!.thinking : cfg.runtime.thinkingLevel,
    vision: hit.model.vision,
    providerId: hit.provider.id
  }
}

export function firstModelRef(cfg: AppConfig): ModelRef {
  for (const p of cfg.providers) {
    if (!p.enabled) continue
    // 生图/视频模型不能拿来对话，挑默认时跳过
    const m = p.models.find((x) => x.enabled && (x.kind ?? 'chat') === 'chat')
    if (m) return { providerId: p.id, modelId: m.id }
  }
  return { ...EMPTY_REF }
}

/** 把任意 ref 收敛成一个能对话的模型：指到生图/视频模型时退回默认对话模型 */
export function chatRef(cfg: AppConfig, ref?: ModelRef | null): ModelSlot {
  const slotThinking = (ref as ModelSlot | null | undefined)?.thinking ?? cfg.defaults.chat.thinking
  const hit = resolveRef(cfg, ref ?? cfg.activeModel)
  if (hit && (hit.model.kind ?? 'chat') === 'chat') {
    return { providerId: hit.provider.id, modelId: hit.model.id, thinking: slotThinking }
  }
  const fallback = resolveRef(cfg, cfg.defaults.chat)
  if (fallback && (fallback.model.kind ?? 'chat') === 'chat') {
    return {
      providerId: fallback.provider.id,
      modelId: fallback.model.id,
      thinking: cfg.defaults.chat.thinking ?? slotThinking
    }
  }
  return { ...firstModelRef(cfg), thinking: cfg.defaults.chat.thinking ?? slotThinking }
}

export async function ensureDataDir(): Promise<void> {
  const target = dataDir()
  assertManagedWritable(path.join(target, 'config.json'))
  if (app.isPackaged && !isDataRootOverridden()) {
    // 固定正式数据指针；临时数据根既不读取也不改写全局指针
    try {
      const saved = readFileSync(dataPointerPath(), 'utf8').trim()
      if (!saved || !path.isAbsolute(saved) || saved !== target) writeDataPointer(target)
    } catch {
      writeDataPointer(target)
    }
  }
  await fs.mkdir(target, { recursive: true })
  await mergeLegacyData(target)
  // 必须先清理旧主文件和所有历史备份，再创建今天的备份，防止复制明文。
  await scrubConfigSecrets(target)
  await dailyBackup(target)
  await fs.mkdir(path.join(dataDir(), 'runtime'), { recursive: true })
  await fs.mkdir(path.join(dataDir(), 'logs'), { recursive: true })
  await fs.mkdir(path.join(dataDir(), 'sessions'), { recursive: true })
  await fs.mkdir(path.join(dataDir(), 'pi'), { recursive: true })
  await fs.mkdir(path.join(dataDir(), 'pi', 'models'), { recursive: true })
  await fs.mkdir(path.join(dataDir(), 'pi', 'traces'), { recursive: true })
  await fs.mkdir(path.join(dataDir(), 'pi', 'jobs'), { recursive: true })
  await fs.mkdir(path.join(dataDir(), 'jobs', 'media'), { recursive: true })
  await fs.mkdir(path.join(dataDir(), 'media', 'image'), { recursive: true })
  await fs.mkdir(path.join(dataDir(), 'media', 'video'), { recursive: true })
  await fs.mkdir(path.join(dataDir(), 'media', 'thumbs'), { recursive: true })
}

export async function loadConfig(): Promise<AppConfig> {
  const file = configPath()
  let raw = ''
  try {
    // Windows 上有些编辑器会写 UTF-8 BOM，JSON.parse 直接报错；
    // 之前这条路径一失败就写默认配置，等于把模型配置整份清空。
    raw = openConfigArchive((await fs.readFile(file, 'utf-8')).replace(/^\uFEFF/, '').trim())
    const parsed = JSON.parse(raw) as Partial<AppConfig>
    // loadConfig 也可能绕过 ensureDataDir 直接调用；同样迁移已有明文与备份。
    await scrubConfigSecrets(dataDir())
    if (parsed.llm?.apiKey) parsed.llm = { ...parsed.llm, apiKey: openKey(String(parsed.llm.apiKey)) }
    const hadLegacySeal =
      Array.isArray(parsed.providers) &&
      parsed.providers.some((p) => /^(enc|plain):/.test(String(p?.apiKey ?? '')))
    if (Array.isArray(parsed.providers)) {
      parsed.providers = parsed.providers.map((p) => ({ ...p, apiKey: openKey(String(p?.apiKey ?? '')) }))
    }
    const merged = merge(DEFAULT_CONFIG, parsed)
    // 只在调用者显式提供旧工作区并且与配置路径完全匹配时迁移。
    let dirMigrated = false
    if (parsed.workspaceMigrated !== true) {
      const priorRoot =
        String((parsed.workspace as { defaultRoot?: string } | undefined)?.defaultRoot ?? '') ||
        String((parsed.workspace as { roots?: string[] } | undefined)?.roots?.[0] ?? '')
      const legacyRoot = String(process.env.XUESHU_LEGACY_WORKSPACE_ROOT ?? '').trim()
      const normalizeRoot = (value: string) => path.resolve(value).replace(/[\\/]+$/, '').toLowerCase()
      const matchesConfiguredLegacyRoot =
        Boolean(priorRoot && legacyRoot) &&
        path.isAbsolute(priorRoot) &&
        path.isAbsolute(legacyRoot) &&
        normalizeRoot(priorRoot) === normalizeRoot(legacyRoot)
      const alreadyAtDefaultRoot =
        Boolean(priorRoot) &&
        path.isAbsolute(priorRoot) &&
        normalizeRoot(priorRoot) === normalizeRoot(defaultWorkspaceRoot())
      if (matchesConfiguredLegacyRoot) {
        const nextRoot = defaultWorkspaceRoot()
        const projectRoot = String(merged.project ?? '').trim()
        merged.workspace = { defaultRoot: nextRoot, roots: [nextRoot] }
        if (
          !projectRoot ||
          (path.isAbsolute(projectRoot) && normalizeRoot(projectRoot) === normalizeRoot(legacyRoot))
        ) {
          merged.project = nextRoot
        }
        merged.workspaceMigrated = true
        dirMigrated = true
      } else if (!priorRoot || alreadyAtDefaultRoot) {
        merged.workspaceMigrated = true
        dirMigrated = true
      }
    }
    if (dirMigrated) {
      try {
        await saveConfig(merged, DEFAULT_CONFIG)
      } catch {
        // 写不进去就下次再迁
      }
    }
    // 旧版的 enc: 依赖 Chromium 主钥，换目录就解不开；只要这次全解开了，立刻迁到本机加密 menc:。
    if (hadLegacySeal && machineSecret() && keyErrors.length === 0) {
      try {
        await saveConfig(merged, DEFAULT_CONFIG)
      } catch {
        // 写不进去就下次再迁 //
      }
    }
    if (lastMergeMigrated) {
      // 老配置只有一个端点：转成供应商后立刻落盘，密钥同时加密
      try {
        await saveConfig(merged, DEFAULT_CONFIG)
      } catch {
        // 写不进去就先用内存里的 //
      }
    }
    return merged
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException)?.code === 'ENOENT'
    if (!missing && raw) {
      // 文件在但读不懂：先原样留档，再依次试 .bak / 上一次备份，最后才退回默认值
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const broken = path.join(dataDir(), `config.json.broken-${stamp}`)
      try {
        await writeJsonAtomic(broken, sealConfigArchive(raw), { bak: false })
        await scrubConfigSecrets(dataDir())
      } catch {
        // 留档失败不影响恢复 //
      }
      keyErrors.push(`配置文件解析失败，原文件已留档为 ${path.basename(broken)}`)
      for (const cand of [`${file}.bak`, path.join(dataDir(), 'config.json.bak-before-model-restore')]) {
        try {
          const alt = JSON.parse(openConfigArchive((await fs.readFile(cand, 'utf-8')).replace(/^\uFEFF/, '')))
          if (alt.llm?.apiKey) alt.llm = { ...alt.llm, apiKey: openKey(String(alt.llm.apiKey)) }
          if (Array.isArray(alt.providers)) {
            alt.providers = alt.providers.map((p: { apiKey?: string }) => ({ ...p, apiKey: openKey(String(p?.apiKey ?? '')) }))
          }
          const restored = merge(DEFAULT_CONFIG, alt)
          // 已持有可恢复配置，不能反向 loadConfig 再次读取损坏主文件而递归。
          await saveConfig(restored, DEFAULT_CONFIG, { bak: false })
          keyErrors.push(`已从 ${path.basename(cand)} 恢复配置`)
          return restored
        } catch {
          // 这个候选也不行，继续下一个 //
        }
      }
    }
    if (missing) {
      // 真的第一次启动：把默认配置落盘，用户随时能在 data\config.json 里看和改
      const fresh = merge(DEFAULT_CONFIG, {})
      try {
        await saveConfig(fresh, DEFAULT_CONFIG)
      } catch {
        // 目录不可写时退回内存默认值 //
      }
      return fresh
    }
    // 读不懂又没备份：绝不能覆盖原文件，先在内存里用默认值，让用户能进设置修
    return merge(DEFAULT_CONFIG, {})
  }
}

/** 读盘上已有的密封 Key；写配置前用它兜底，避免界面里空的输入把旧 Key 覆盖掉 */
async function sealedKeysOnDisk(): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  try {
    const raw = (await fs.readFile(configPath(), 'utf-8')).replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw) as { providers?: { id?: string; apiKey?: string }[] }
    for (const p of parsed.providers ?? []) {
      const id = String(p?.id ?? '')
      const key = String(p?.apiKey ?? '')
      if (id && key) out.set(id, key)
    }
  } catch {
    /* 没有旧配置就算了 */
  }
  return out
}

export async function saveConfig(
  patch: Partial<AppConfig>,
  /** 迁移等内部调用传入已知基线，避免反向读取时递归 */
  baseIn?: AppConfig,
  /** 损坏配置恢复不能用坏主文件覆盖已有的好备份。 */
  writeOptions?: { bak?: boolean }
): Promise<AppConfig> {
  await ensureDataDir()
  return serialize(configPath(), async () => {
    // 以磁盘当前配置为基线；迁移调用传已知基线，避免递归读取。
    const base = baseIn ?? (await loadConfig())
    const merged = merge(base, patch)
    const previous = await sealedKeysOnDisk()
    const onDisk = sealStoredConfig({
      ...merged,
      providers: merged.providers.map((p) => {
        // 空 Key 表示未修改，保留盘上的密封值。
        const incoming = String(p.apiKey ?? '')
        return { ...p, apiKey: incoming || previous.get(p.id) || '' }
      })
    })
    // ensureDataDir 已将旧文件与 .bak 密封；现在才能安全建立新的回滚点。
    await writeJsonAtomic(configPath(), onDisk, writeOptions)
    return merged
  })
}



