import { builtinModels } from '@earendil-works/pi-ai/providers/all'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import { piCredentials } from './runtime'

export interface BuiltinModelInfo {
  id: string
  name: string
  contextWindow: number
  maxTokens: number
  reasoning: boolean
  vision: boolean
  api: string
  input: string[]
  cost?: { input: number; output: number; cacheRead?: number; cacheWrite?: number }
  promptCache?: boolean
}

export interface BuiltinProviderInfo {
  id: string
  name: string
  /** 支持直接存 API Key */
  apiKey: boolean
  /** 支持 OAuth 登录 */
  oauth: boolean
  configured: boolean
  models: BuiltinModelInfo[]
}

let catalog: ReturnType<typeof builtinModels> | null = null

function catalogModels(): ReturnType<typeof builtinModels> {
  if (!catalog) catalog = builtinModels({ credentials: piCredentials })
  return catalog
}

/** pi 内置 provider 目录；只读，不触发网络 */
export async function listBuiltinProviders(): Promise<BuiltinProviderInfo[]> {
  const creds = await piCredentials.list()
  const configured = new Set(creds.map((c) => c.providerId))
  return catalogModels()
    .getProviders()
    .filter((p) => !p.id.startsWith('app:'))
    .map((p) => ({
      id: p.id,
      name: p.name,
      apiKey: Boolean(p.auth.apiKey),
      oauth: Boolean(p.auth.oauth),
      configured: configured.has(p.id),
      models: p.getModels().map((m) => ({
        id: m.id,
        name: m.name || m.id,
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens,
        reasoning: Boolean(m.reasoning),
        vision: Array.isArray(m.input) && m.input.includes('image'),
        api: m.api,
        input: Array.isArray(m.input) ? m.input.map(String) : [],
        cost: m.cost,
        promptCache: Boolean((m as { promptCache?: boolean }).promptCache)
      }))
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** 刷新动态 provider 的模型目录（OpenRouter、Copilot 等） */
export async function refreshBuiltinProviders(): Promise<{ ok: boolean; providers: number; models: number; error?: string }> {
  try {
    await catalogModels().refresh({})
    const list = await listBuiltinProviders()
    return {
      ok: true,
      providers: list.length,
      models: list.reduce((n, p) => n + p.models.length, 0)
    }
  } catch (err: any) {
    return { ok: false, providers: 0, models: 0, error: String(err?.message ?? err) }
  }
}

/** 常见 provider 的环境变量名；没有列到的仍可在模型中心手动存 Key */
const ENV_KEYS: Record<string, string[]> = {
  anthropic: ['ANTHROPIC_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  google: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
  'google-vertex': ['GOOGLE_CLOUD_PROJECT', 'GOOGLE_APPLICATION_CREDENTIALS'],
  deepseek: ['DEEPSEEK_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  xai: ['XAI_API_KEY'],
  groq: ['GROQ_API_KEY'],
  cerebras: ['CEREBRAS_API_KEY'],
  mistral: ['MISTRAL_API_KEY'],
  moonshotai: ['MOONSHOT_API_KEY'],
  'moonshotai-cn': ['MOONSHOT_API_KEY'],
  zai: ['ZAI_API_KEY', 'ZHIPU_API_KEY'],
  'zai-coding-cn': ['ZAI_API_KEY', 'ZHIPU_API_KEY'],
  minimax: ['MINIMAX_API_KEY'],
  'minimax-cn': ['MINIMAX_API_KEY'],
  fireworks: ['FIREWORKS_API_KEY'],
  together: ['TOGETHER_API_KEY'],
  baseten: ['BASETEN_API_KEY'],
  nvidia: ['NVIDIA_API_KEY'],
  huggingface: ['HF_TOKEN', 'HUGGINGFACE_API_KEY'],
  'github-copilot': ['GITHUB_TOKEN', 'GH_TOKEN'],
  cloudflare: ['CLOUDFLARE_API_TOKEN'],
  'cloudflare-workers-ai': ['CLOUDFLARE_API_TOKEN'],
  'cloudflare-ai-gateway': ['CLOUDFLARE_API_TOKEN']
}

/** 从当前进程环境变量导入常见 provider Key；已存在的凭据不覆盖 */
export async function importBuiltinEnvKeys(): Promise<{ imported: number; providers: string[] }> {
  const imported: string[] = []
  for (const p of catalogModels().getProviders()) {
    if (p.id.startsWith('app:')) continue
    const names = ENV_KEYS[p.id]
    if (!names) continue
    const exists = await piCredentials.read(p.id)
    if (exists) continue
    const key = names.map((n) => process.env[n]).find((v) => Boolean(v && v.trim()))
    if (!key) continue
    await piCredentials.modify(p.id, async () => ({ type: 'api_key', key: key.trim() }))
    imported.push(p.id)
  }
  return { imported: imported.length, providers: imported }
}

/** 查询某个 provider 的实际鉴权来源，给模型卡片做状态徽章 */
export async function checkBuiltinAuth(providerId: string): Promise<{ ok: boolean; source?: string; type?: string; error?: string }> {
  try {
    const auth = await catalogModels().checkAuth(providerId)
    if (!auth) return { ok: false, error: '未配置鉴权' }
    return { ok: true, source: auth.source, type: auth.type }
  } catch (err: any) {
    return { ok: false, error: String(err?.message ?? err) }
  }
}

/** 存内置 provider 的 API Key；空字符串等于删除 */
export async function saveBuiltinKey(providerId: string, key: string): Promise<void> {
  const clean = key.trim()
  await piCredentials.modify(providerId, async () => (clean ? { type: 'api_key', key: clean } : undefined))
}

/** CLI `pi-ai login` / 旧版 pi 的 auth.json 可能出现的目录 */
function cliAuthFiles(): string[] {
  const home = os.homedir()
  const appData = process.env.APPDATA
  return [
    path.join(home, '.pi', 'agent', 'auth.json'),
    path.join(home, '.pi', 'auth.json'),
    path.join(home, '.config', 'pi', 'auth.json'),
    ...(appData ? [path.join(appData, 'pi', 'auth.json'), path.join(appData, 'pi-ai', 'auth.json')] : [])
  ]
}

/**
 * 导入 CLI 生成的 auth.json。
 * 兼容三种形状：
 * - { "anthropic": "sk-..." }
 * - { "anthropic": { "type": "api_key", "key": "sk-..." } }
 * - { "providers": { "anthropic": ... } }
 * 已存在的凭据不覆盖。
 */
export async function importCliAuth(): Promise<{ imported: number; providers: string[]; files: string[]; error?: string }> {
  const imported: string[] = []
  const files: string[] = []
  for (const file of cliAuthFiles()) {
    let raw: string
    try {
      raw = await fs.readFile(file, 'utf-8')
    } catch {
      continue
    }
    files.push(file)
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      continue
    }
    const root =
      parsed && typeof parsed === 'object' && 'providers' in (parsed as Record<string, unknown>)
        ? ((parsed as Record<string, unknown>).providers as unknown)
        : parsed
    if (!root || typeof root !== 'object' || Array.isArray(root)) continue
    for (const [providerId, value] of Object.entries(root as Record<string, unknown>)) {
      if (!providerId || providerId.startsWith('app:')) continue
      const exists = await piCredentials.read(providerId)
      if (exists) continue
      let key = ''
      if (typeof value === 'string') key = value
      else if (value && typeof value === 'object') {
        const obj = value as Record<string, unknown>
        if (typeof obj.key === 'string') key = obj.key
        else if (typeof obj.apiKey === 'string') key = obj.apiKey
        else if (obj.type === 'api_key' && typeof obj.key === 'string') key = obj.key
      }
      if (!key.trim()) continue
      await piCredentials.modify(providerId, async () => ({ type: 'api_key', key: key.trim() }))
      imported.push(providerId)
    }
  }
  return {
    imported: imported.length,
    providers: imported,
    files,
    ...(files.length === 0 ? { error: '没有找到 CLI 的 auth.json' } : {})
  }
}
