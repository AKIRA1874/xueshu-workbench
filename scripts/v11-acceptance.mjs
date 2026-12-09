import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promises as fs } from 'node:fs'

const tempRoot = path.resolve(os.tmpdir())
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MANIFEST = '.v11-acceptance-isolation.json'
const SENTINEL = '{"v11-acceptance":"isolated-safe-storage-sentinel"}\n'
const REQUIRED_MODEL_ENV = [
  'E2E_LONG_MODEL_PROVIDER_ID',
  'E2E_LONG_MODEL_ID',
  'E2E_LONG_MODEL_BASE_URL',
  'E2E_LONG_MODEL_API_FORMAT',
  'E2E_LONG_MODEL_API_KEY',
  'E2E_LONG_MODEL_REASONING'
]

const inside = (child, parent) => {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}
const normalized = (p) => path.resolve(String(p ?? '')).toLowerCase()
const markerName = (source) => createHash('sha1').update(source).digest('hex')

function assertTempPath(label, raw, prefix) {
  if (!raw || !path.isAbsolute(raw)) throw new Error(`${label} 必须是显式的绝对临时路径`)
  const absolute = path.resolve(raw)
  if (!inside(absolute, tempRoot) || normalized(absolute) === normalized(tempRoot)) throw new Error(`${label} 必须位于系统临时目录内`)
  if (!path.basename(absolute).toLowerCase().startsWith(prefix)) throw new Error(`${label} 名称必须以 ${prefix} 开头，以确保是本轮隔离目录`)
  return absolute
}

function legacySources(installRoot, appDataRoot, dataRoot) {
  const install = installRoot
  const parent = path.dirname(install)
  const userData = path.join(dataRoot, '.cache', 'runtime')
  const legacyInstall = path.join(dataRoot, 'legacy-install')
  return [...new Set([
    path.join(install, 'data'),
    path.join(parent, '黑猫-data'),
    path.join(legacyInstall, 'data'),
    path.join(install, 'data'), // app.getAppPath()/data in this development checkout
    path.join(userData, 'data'),
    path.join(appDataRoot, 'xueshu-workbench', 'data'),
    path.join(appDataRoot, '黑猫', 'data')
  ])]
}

async function directoryIsEmpty(dir) {
  try {
    return (await fs.readdir(dir)).length === 0
  } catch (error) {
    if (error?.code === 'ENOENT') return true
    throw error
  }
}

/** Run before Electron starts. Pre-seeded migration markers prevent legacy copies; the Local State sentinel prevents key-file adoption. */
export async function prepareV11Launch() {
  const dataRoot = process.env.E2E_DATA_DIR
    ? assertTempPath('E2E_DATA_DIR', process.env.E2E_DATA_DIR, 'heimao-v11-data-')
    : await fs.mkdtemp(path.join(tempRoot, 'heimao-v11-data-'))
  const appDataRoot = process.env.E2E_APPDATA_DIR
    ? assertTempPath('E2E_APPDATA_DIR', process.env.E2E_APPDATA_DIR, 'heimao-v11-appdata-')
    : await fs.mkdtemp(path.join(tempRoot, 'heimao-v11-appdata-'))
  const workspaces = {}
  for (const [envName, name] of [['E2E_E01_WORKSPACE_DIR', 'e01'], ['E2E_B04_WORKSPACE_DIR', 'b04']]) {
    workspaces[name] = process.env[envName]
      ? assertTempPath(envName, process.env[envName], `heimao-v11-${name}-workspace-`)
      : await fs.mkdtemp(path.join(tempRoot, `heimao-v11-${name}-workspace-`))
  }
  const paths = [dataRoot, appDataRoot, ...Object.values(workspaces)]
  for (let i = 0; i < paths.length; i += 1) {
    for (let j = i + 1; j < paths.length; j += 1) {
      if (inside(paths[i], paths[j]) || inside(paths[j], paths[i])) throw new Error('数据、应用配置与工作目录必须是互不包含的独立临时目录')
    }
  }
  for (const dir of paths) {
    if (!(await directoryIsEmpty(dir))) throw new Error('准备目录必须为空；拒绝覆盖或复用任何现有数据')
    await fs.mkdir(dir, { recursive: true })
  }

  const installRoot = ROOT
  const userDataRoot = path.join(dataRoot, '.cache', 'runtime')
  const localState = path.join(userDataRoot, 'Local State')
  await fs.mkdir(path.dirname(localState), { recursive: true })
  await fs.writeFile(localState, SENTINEL, { encoding: 'utf8', flag: 'wx' })

  const markerDir = path.join(dataRoot, '.legacy-merged')
  await fs.mkdir(markerDir, { recursive: true })
  const sourceMarkers = legacySources(installRoot, appDataRoot, dataRoot).map(markerName).sort()
  for (const marker of sourceMarkers) await fs.writeFile(path.join(markerDir, marker), 'v11 isolated run: legacy import disabled\n', { encoding: 'utf8', flag: 'wx' })
  const manifest = {
    version: 1,
    installRoot,
    dataRoot,
    appDataRoot,
    userDataRoot,
    sourceMarkers,
    localStateSentinel: SENTINEL,
    workspaceRoots: workspaces
  }
  await fs.writeFile(path.join(dataRoot, MANIFEST), JSON.stringify(manifest, null, 2), { encoding: 'utf8', flag: 'wx' })
  return {
    ...manifest,
    launchEnv: {
      APPDATA: appDataRoot,
      XUESHU_DATA_ROOT: dataRoot,
      XUESHU_LEGACY_INSTALL_ROOT: path.join(dataRoot, 'legacy-install'),
      E2E_DATA_DIR: dataRoot,
      E2E_E01_WORKSPACE_DIR: workspaces.e01,
      E2E_B04_WORKSPACE_DIR: workspaces.b04
    }
  }
}

export async function prepareV11Isolation(appInfo, allowedWorkspaceFiles = [], workspaceEnv = 'E2E_WORKSPACE_DIR') {
  const dataRoot = assertTempPath('E2E_DATA_DIR', process.env.E2E_DATA_DIR, 'heimao-v11-data-')
  if (!appInfo?.dataDir || normalized(appInfo.dataDir) !== normalized(dataRoot)) {
    throw new Error('当前应用数据根与 E2E_DATA_DIR 不一致；拒绝连接非隔离数据')
  }
  const actualDataRoot = await fs.realpath(dataRoot)
  if (!inside(actualDataRoot, tempRoot) || normalized(actualDataRoot) === normalized(tempRoot)) throw new Error('应用数据根解析后不在系统临时目录内')
  const configPath = path.resolve(String(appInfo.configPath ?? ''))
  if (!inside(configPath, actualDataRoot)) throw new Error('应用配置路径不在隔离数据根内')

  let manifest
  try {
    manifest = JSON.parse(await fs.readFile(path.join(actualDataRoot, MANIFEST), 'utf8'))
  } catch {
    throw new Error('缺少预启动隔离清单；请先运行 node scripts/v11-acceptance.mjs --prepare')
  }
  if (normalized(appInfo.installRoot) !== normalized(manifest.installRoot) || normalized(manifest.installRoot) !== normalized(ROOT)) {
    throw new Error('应用安装根与预启动清单不一致；不能证明旧数据来源已被屏蔽')
  }
  if (normalized(manifest.dataRoot) !== normalized(actualDataRoot)) throw new Error('预启动清单中的数据根不一致')
  const expectedMarkers = legacySources(manifest.installRoot, manifest.appDataRoot, actualDataRoot).map(markerName).sort()
  if (JSON.stringify(expectedMarkers) !== JSON.stringify(manifest.sourceMarkers)) throw new Error('旧数据来源清单不匹配')
  const markerDir = path.join(actualDataRoot, '.legacy-merged')
  const actualMarkers = (await fs.readdir(markerDir)).sort()
  if (JSON.stringify(actualMarkers) !== JSON.stringify(expectedMarkers)) {
    throw new Error('旧数据迁移标记与预置清单不一致；拒绝使用可能导入了旧数据的应用实例')
  }
  const expectedUserDataRoot = path.join(actualDataRoot, '.cache', 'runtime')
  if (normalized(manifest.userDataRoot) !== normalized(expectedUserDataRoot)) throw new Error('预启动清单中的 userData 路径不一致')
  const sentinelPath = path.join(expectedUserDataRoot, 'Local State')
  let sentinel
  try {
    sentinel = JSON.parse(await fs.readFile(sentinelPath, 'utf8'))
  } catch {
    throw new Error('隔离 Chromium Local State 哨兵缺失或损坏；无法证明未读取旧密钥状态')
  }
  if (sentinel?.['v11-acceptance'] !== JSON.parse(SENTINEL)['v11-acceptance'] || manifest.localStateSentinel !== SENTINEL) {
    throw new Error('隔离 Chromium Local State 哨兵不匹配；无法证明未读取旧密钥状态')
  }
  const actualAppDataRoot = await fs.realpath(manifest.appDataRoot)
  if (!inside(actualAppDataRoot, tempRoot) || normalized(actualAppDataRoot) === normalized(tempRoot)) throw new Error('APPDATA 必须指向独立临时目录')

  let workspaceRoot
  const requestedWorkspace = process.env[workspaceEnv] ?? (workspaceEnv === 'E2E_WORKSPACE_DIR' ? '' : process.env.E2E_WORKSPACE_DIR)
  if (requestedWorkspace) {
    workspaceRoot = assertTempPath(workspaceEnv, requestedWorkspace, 'heimao-v11-')
    await fs.mkdir(workspaceRoot, { recursive: true })
  } else {
    workspaceRoot = manifest.workspaceRoots?.[workspaceEnv === 'E2E_E01_WORKSPACE_DIR' ? 'e01' : 'b04']
    if (!workspaceRoot) throw new Error('隔离清单中没有本验收项的工作目录')
  }
  const actualWorkspaceRoot = await fs.realpath(workspaceRoot)
  if (!inside(actualWorkspaceRoot, tempRoot) || normalized(actualWorkspaceRoot) === normalized(tempRoot)) throw new Error('工作目录解析后不在系统临时目录内')
  if (inside(actualWorkspaceRoot, actualDataRoot) || inside(actualDataRoot, actualWorkspaceRoot)) {
    throw new Error('工作目录与数据目录必须是互不包含的两个独立临时目录')
  }
  const expectedWorkspace = manifest.workspaceRoots?.[workspaceEnv === 'E2E_E01_WORKSPACE_DIR' ? 'e01' : 'b04']
  if (normalized(actualWorkspaceRoot) !== normalized(expectedWorkspace)) throw new Error('工作目录与预启动隔离清单不一致')

  const existing = await fs.readdir(actualWorkspaceRoot)
  const unexpected = existing.filter((name) => !allowedWorkspaceFiles.includes(name))
  if (unexpected.length) throw new Error('工作目录不是空目录或只含本验收产物；拒绝读取目录中的其他数据')
  return { dataRoot: actualDataRoot, workspaceRoot: actualWorkspaceRoot }
}

export function readLongModelEnv() {
  const missing = REQUIRED_MODEL_ENV.filter((name) => !String(process.env[name] ?? '').trim())
  if (missing.length) return { skip: `缺少显式模型环境变量：${missing.join(', ')}` }
  if (String(process.env.E2E_LONG_MODEL_REASONING).trim().toLowerCase() !== 'true') {
    return { skip: 'E2E_LONG_MODEL_REASONING 必须显式设为 true' }
  }
  const apiFormat = String(process.env.E2E_LONG_MODEL_API_FORMAT).trim().toLowerCase()
  if (!['openai', 'anthropic'].includes(apiFormat)) throw new Error('E2E_LONG_MODEL_API_FORMAT 仅接受 openai 或 anthropic')
  const reasoningDialect = String(process.env.E2E_LONG_MODEL_REASONING_DIALECT ?? 'openai').trim().toLowerCase()
  if (reasoningDialect !== 'openai') throw new Error('长输出推理验收要求 E2E_LONG_MODEL_REASONING_DIALECT=openai')
  const maxOutput = Number(process.env.E2E_LONG_MODEL_MAX_OUTPUT ?? 16384)
  if (!Number.isInteger(maxOutput) || maxOutput < 8192) throw new Error('E2E_LONG_MODEL_MAX_OUTPUT 必须是至少 8192 的整数')
  const contextWindow = Number(process.env.E2E_LONG_MODEL_CONTEXT_WINDOW ?? 32768)
  if (!Number.isInteger(contextWindow) || contextWindow < maxOutput) throw new Error('E2E_LONG_MODEL_CONTEXT_WINDOW 必须是不小于最大输出的整数')
  return {
    model: {
      providerId: String(process.env.E2E_LONG_MODEL_PROVIDER_ID).trim(),
      modelId: String(process.env.E2E_LONG_MODEL_ID).trim(),
      baseUrl: String(process.env.E2E_LONG_MODEL_BASE_URL).trim(),
      apiFormat,
      apiKey: String(process.env.E2E_LONG_MODEL_API_KEY),
      reasoningDialect,
      maxOutput,
      contextWindow
    }
  }
}

export function isolatedModelConfigPatch(model, workspaceRoot) {
  const provider = {
    id: model.providerId,
    name: model.providerId,
    baseUrl: model.baseUrl,
    apiFormat: model.apiFormat,
    apiKey: model.apiKey,
    enabled: true,
    models: [{
      id: model.modelId,
      label: model.modelId,
      kind: 'chat',
      contextWindow: model.contextWindow,
      maxOutput: model.maxOutput,
      vision: false,
      tools: true,
      reasoning: true,
      capsSource: 'manual',
      enabled: true,
      source: 'manual',
      addedAt: Date.now(),
      reasoningDialect: model.reasoningDialect
    }]
  }
  const ref = { providerId: model.providerId, modelId: model.modelId }
  return {
    providers: [provider],
    activeModel: ref,
    defaults: {
      chat: { ...ref, thinking: 'high' },
      paper: { ...ref, thinking: 'high' }
    },
    runtime: { thinkingLevel: 'high' },
    workspace: { defaultRoot: workspaceRoot, roots: [workspaceRoot] },
    project: workspaceRoot
  }
}

export function expectedModelIdentity(model) {
  return { providerId: model.providerId, modelId: model.modelId }
}

export function redactSecret(text, model) {
  let safe = String(text ?? '')
  if (model?.apiKey) safe = safe.split(model.apiKey).join('[REDACTED]')
  return safe
}

export function isInsidePath(child, parent) {
  return inside(path.resolve(child), path.resolve(parent))
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url) && process.argv[2] === '--prepare') {
  try {
    const prepared = await prepareV11Launch()
    console.log(JSON.stringify(prepared, null, 2))
    console.log('Before launching Electron, set APPDATA and XUESHU_DATA_ROOT to the printed values; start this checkout, then run the e2e scripts with E2E_DATA_DIR and the matching workspace variable.')
  } catch (error) {
    console.error(`FAIL preparing isolated v11 directories: ${error?.message ?? error}`)
    process.exitCode = 1
  }
}
