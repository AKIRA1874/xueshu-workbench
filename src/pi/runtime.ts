import { createHash } from 'crypto'
import { createModels, createProvider } from '@earendil-works/pi-ai'
import { builtinModels } from '@earendil-works/pi-ai/providers/all'
import type { Api, CredentialStore, Model, ProviderStreams } from '@earendil-works/pi-ai'
import * as openaiApi from '@earendil-works/pi-ai/api/openai-completions'
import * as anthropicApi from '@earendil-works/pi-ai/api/anthropic-messages'
import type { AppConfig, LlmConfig, ModelRef, Provider as AppProvider, ProviderModel as AppModel } from '../main/config'
import { resolveRef } from '../main/config'
import { apiBase } from '../main/providers'
import { FileCredentialStore, FileModelsStore } from './credentials'
import { configurePricing } from './ledger'

type Runtime = ReturnType<typeof createModels>

const credentials = new FileCredentialStore()
const modelsStore = new FileModelsStore()
/** 内置 provider 的凭据仓库，模型中心写入后所有链路共用 */
export const piCredentials = credentials

// Custom/adhoc accounts belong exclusively to host configuration. A stale SDK
// credential (including OAuth) must neither replace that account nor revive a removed key.
const hostManaged = (id: string) => id.startsWith('app:') || id.startsWith('adhoc:')
const runtimeCredentials: CredentialStore = {
  read: async (id) => {
    if (hostManaged(id)) return undefined
    const stored = await credentials.read(id)
    // SDK envApiKeyAuth treats an empty stored key as absent and then consults env.
    // Fail at the store boundary so an unusable selected account cannot change identity.
    if (stored?.type === 'api_key' && (typeof stored.key !== 'string' || !stored.key.trim())) {
      throw new Error(`已保存的供应商凭据不可用：${id}，未切换到其他账户`)
    }
    return stored
  },
  list: async () => (await credentials.list()).filter((entry) => !hostManaged(entry.providerId)),
  modify: (id, fn) => {
    if (hostManaged(id)) throw new Error('自定义供应商凭据由宿主配置管理')
    return credentials.modify(id, fn)
  },
  delete: (id) => {
    if (hostManaged(id)) throw new Error('自定义供应商凭据由宿主配置管理')
    return credentials.delete(id)
  }
}

const IDENTITY = {
  userAgent: 'detailed' as const,
  version: '0.9.7',
  attribution: null
}

/** pi 里的 provider id 加前缀，避免和内置 provider 撞名；builtin: 直接把后半段交给 pi */
export function piProviderId(appProviderId: string): string {
  if (appProviderId.startsWith('builtin:')) return appProviderId.slice('builtin:'.length)
  return `app:${appProviderId}`
}

function toPiModel(p: AppProvider, m: AppModel): Model<Api> {
  const api = p.apiFormat === 'anthropic' ? 'anthropic-messages' : 'openai-completions'
  // 思考档能不能发，取决于模型是否声明了 reasoning，以及用哪种方言
  const dialect = m.reasoningDialect ?? (m.reasoning ? 'openai' : 'none')
  const supportsEffort = api === 'openai-completions' && Boolean(m.reasoning) && dialect !== 'none'
  return {
    id: m.id,
    name: m.label || m.id,
    api,
    provider: piProviderId(p.id),
    baseUrl: apiBase(p.apiFormat, p.baseUrl),
    reasoning: Boolean(m.reasoning) && dialect !== 'none',
    input: m.vision ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: m.contextWindow,
    maxTokens: m.maxOutput,
    ...(api === 'anthropic-messages' ? { promptCache: { short: 5 * 60_000, long: 60 * 60_000 } } : {}),
    ...(supportsEffort ? { thinkingLevelMap: { off: 'none' } } : {}),
    compat:
      api === 'openai-completions'
        ? {
            // 自定义端点按最保守的 OpenAI 兼容处理；只有模型明确声明推理能力时才发 reasoning_effort
            supportsDeveloperRole: false,
            supportsStore: false,
            supportsReasoningEffort: supportsEffort,
            supportsUsageInStreaming: true
          }
        : undefined
  } as unknown as Model<Api>
}

function authFor(p: AppProvider) {
  return {
    apiKey: {
      name: `${p.name} API key`,
      resolve: async () => {
        const key = p.apiKey
        if (!key && p.apiFormat !== 'ollama') return undefined
        return { auth: key ? { apiKey: key } : {}, source: key ? 'config' : 'keyless' }
      },
      check: async () => {
        const configured = Boolean(p.apiKey) || p.apiFormat === 'ollama'
        return configured ? { type: 'api_key' as const, source: p.apiKey ? 'config' : 'keyless' } : undefined
      }
    }
  }
}

function providerDef(p: AppProvider) {
  const api: ProviderStreams =
    p.apiFormat === 'anthropic'
      ? (anthropicApi as unknown as ProviderStreams)
      : (openaiApi as unknown as ProviderStreams)
  return createProvider({
    id: piProviderId(p.id),
    name: p.name,
    baseUrl: apiBase(p.apiFormat, p.baseUrl),
    auth: authFor(p),
    models: p.models.filter((m) => m.enabled).map((m) => toPiModel(p, m)),
    api
  })
}

function fingerprint(cfg: AppConfig): string {
  const shape = cfg.providers.map((p) => ({
    id: p.id,
    baseUrl: p.baseUrl,
    apiFormat: p.apiFormat,
    key: p.apiKey,
    enabled: p.enabled,
    models: p.models.map((m) => [m.id, m.enabled, m.contextWindow, m.maxOutput, m.vision, m.reasoning, m.reasoningDialect])
  }))
  return createHash('sha1').update(JSON.stringify(shape)).digest('hex')
}

let cached: { key: string; models: Runtime } | null = null

/** 按配置构建（或复用）Models 集合；配置一变自动重建 */
export function runtimeFor(cfg: AppConfig): Runtime {
  configurePricing(cfg.pricing)
  const key = fingerprint(cfg)
  if (cached?.key === key) return cached.models
  const models = builtinModels({ credentials: runtimeCredentials, modelsStore, identity: IDENTITY })
  for (const p of cfg.providers) {
    if (!p.enabled || p.models.length === 0 || p.id.startsWith('builtin:')) continue
    try {
      models.setProvider(providerDef(p))
    } catch {
      /* 单个供应商坏了不影响其他供应商 */
    }
  }
  cached = { key, models }
  return models
}

/** 取某个工序的 pi 模型；找不到返回 null */
export function modelFor(runtime: Runtime, cfg: AppConfig, ref?: ModelRef | null): Model<Api> | null {
  const hit = resolveRef(cfg, ref ?? cfg.activeModel)
  if (!hit) return null
  if (hit.provider.id.startsWith('builtin:')) {
    return runtime.getModel(hit.provider.id.slice('builtin:'.length), hit.model.id) ?? null
  }
  return runtime.getModel(piProviderId(hit.provider.id), hit.model.id) ?? null
}

/** 按 llm 快照取模型：会话里 activeModelRef 可能覆盖全局默认，必须认 llm 里的端点与模型 */
export function modelForLlm(runtime: Runtime, cfg: AppConfig, llm: LlmConfig): Model<Api> | null {
  if (llm.providerId?.startsWith('builtin:')) {
    return runtime.getModel(llm.providerId.slice('builtin:'.length), llm.model) ?? null
  }
  const base = apiBase(llm.apiFormat ?? 'openai', llm.baseUrl)
  const provider = llm.providerId
    ? cfg.providers.find(
        (p) => p.id === llm.providerId && p.enabled && apiBase(p.apiFormat, p.baseUrl) === base && p.apiKey === llm.apiKey
      )
    : cfg.providers.find(
        (p) => p.enabled && apiBase(p.apiFormat, p.baseUrl) === base && p.apiKey === llm.apiKey
      )
  if (!provider) return null
  return runtime.getModel(piProviderId(provider.id), llm.model) ?? null
}

/** 翻译的“关思考”补丁：让 pi 给支持推理的端点发 reasoning_effort: none */
export function tuneModel(base: Model<Api>, opts: { disableThinking?: boolean } = {}): Model<Api> {
  if (!opts.disableThinking) return base
  return {
    ...base,
    reasoning: true,
    thinkingLevelMap: { off: 'none' },
    compat: { ...(base.compat as Record<string, unknown>), supportsReasoningEffort: true }
  } as unknown as Model<Api>
}

// ---------- 单端点（论文 / 翻译 / 自检）的临时 runtime ----------

let adhoc: { key: string; models: Runtime; model: Model<Api> } | null = null
let builtinOnly: Runtime | null = null

/** 只含 pi 内置 provider 的 Models，给论文/翻译这类只有 LlmConfig 的链路解析内置模型 */
function builtinRuntimeOnly(): Runtime {
  if (!builtinOnly) builtinOnly = builtinModels({ credentials: runtimeCredentials, modelsStore, identity: IDENTITY })
  return builtinOnly
}

function adhocProviderId(cfg: LlmConfig): string {
  const hash = createHash('sha1')
    .update(`${cfg.baseUrl}|${cfg.apiFormat ?? 'openai'}|${cfg.apiKey}`)
    .digest('hex')
    .slice(0, 10)
  return `adhoc:${hash}`
}

function adhocModel(cfg: LlmConfig, provider: string): Model<Api> {
  const api = cfg.apiFormat === 'anthropic' ? 'anthropic-messages' : 'openai-completions'
  return {
    id: cfg.model,
    name: cfg.model,
    api,
    provider,
    baseUrl: apiBase(cfg.apiFormat ?? 'openai', cfg.baseUrl),
    reasoning: Boolean(cfg.reasoning),
    input: cfg.vision ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: cfg.contextWindow || 128000,
    maxTokens: cfg.maxTokens || 4096,
    ...(api === 'anthropic-messages' ? { promptCache: { short: 5 * 60_000, long: 60 * 60_000 } } : {}),
    compat:
      api === 'openai-completions'
        ? {
            supportsDeveloperRole: false,
            supportsStore: false,
            supportsReasoningEffort: false,
            supportsUsageInStreaming: true
          }
        : undefined
  } as unknown as Model<Api>
}

/** 只有一份 LlmConfig 的老链路：现场注册一个端点，仍然走 Models */
export function runtimeForLlm(cfg: LlmConfig): { models: Runtime; model: Model<Api> } {
  if (cfg.pricing) configurePricing(cfg.pricing)
  if (cfg.providerId?.startsWith('builtin:')) {
    const models = builtinRuntimeOnly()
    const model = models.getModel(cfg.providerId.slice('builtin:'.length), cfg.model)
    if (!model) throw new Error(`指定的内置模型不可用：${cfg.providerId}/${cfg.model}，未切换到其他账户`)
    return { models, model }
  }
  const key = `${cfg.baseUrl}|${cfg.apiFormat ?? 'openai'}|${cfg.model}|${cfg.apiKey}|${cfg.contextWindow}|${cfg.maxTokens}|${cfg.reasoning ? 1 : 0}|${cfg.vision ? 1 : 0}`
  if (adhoc?.key === key) return { models: adhoc.models, model: adhoc.model }

  const providerId = adhocProviderId(cfg)
  const model = adhocModel(cfg, providerId)
  const api: ProviderStreams =
    cfg.apiFormat === 'anthropic'
      ? (anthropicApi as unknown as ProviderStreams)
      : (openaiApi as unknown as ProviderStreams)
  const provider = createProvider({
    id: providerId,
    name: '自定义端点',
    baseUrl: apiBase(cfg.apiFormat ?? 'openai', cfg.baseUrl),
    auth: {
      apiKey: {
        name: 'API key',
        resolve: async () => {
          if (!cfg.apiKey && cfg.apiFormat !== 'ollama') return undefined
          return { auth: cfg.apiKey ? { apiKey: cfg.apiKey } : {}, source: 'config' }
        }
      }
    },
    models: [model],
    api
  })
  const models = createModels({ credentials: runtimeCredentials, modelsStore, identity: IDENTITY })
  models.setProvider(provider)
  adhoc = { key, models, model }
  return { models, model }
}

/** 配置保存后主动失效缓存（目前 fingerprint 会兜底，保留给后续增量刷新） */
export function invalidateRuntime(): void {
  cached = null
  adhoc = null
}
