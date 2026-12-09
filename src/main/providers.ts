import type { ApiFormat, Provider, ProviderModel } from './config'
import { classifyModelKind, inferModel, type ModelCaps, type ModelKind } from './modelCatalog'

type Draft = Pick<Provider, 'baseUrl' | 'apiFormat' | 'apiKey'>

export interface FetchedModel {
  id: string
  label: string
  contextWindow: number
  maxOutput: number
  vision: boolean
  tools: boolean
  reasoning: boolean
  kind: ModelKind
  capsSource?: 'api' | 'inferred'
}

export interface FetchResult {
  ok: boolean
  models: FetchedModel[]
  error?: string
  hint?: string
  ms: number
}

function trimBase(raw: string): string {
  // 旧版「原端点」预设把 /openai 也存进了 Base URL，真正接口在 /v1 下，这里兜底剥掉
  return String(raw ?? '').trim().replace(/\/+$/, '').replace(/\/openai$/i, '')
}

/** 按协议拼出真正要打的基础地址 */
export function apiBase(format: ApiFormat, raw: string): string {
  const base = trimBase(raw)
  if (!base) return ''
  if (format === 'ollama') return base.replace(/\/v1$/i, '')
  return /\/v\d+$/i.test(base) ? base : `${base}/v1`
}

function headersFor(draft: Draft): Record<string, string> {
  const key = String(draft.apiKey ?? '').trim()
  if (draft.apiFormat === 'anthropic') {
    return {
      'content-type': 'application/json',
      'x-api-key': key,
      'anthropic-version': '2023-06-01'
    }
  }
  return {
    'content-type': 'application/json',
    ...(key ? { authorization: `Bearer ${key}` } : {})
  }
}

function describe(err: unknown, status?: number, body?: string): { error: string; hint: string } {
  const brief = String(body ?? '')
    .replace(/\s+/g, ' ')
    .slice(0, 220)
  if (status === 401 || status === 403) {
    return { error: `Key 无效或没有权限（HTTP ${status}）`, hint: '检查 API Key 是否含多余空格，是否有该模型的权限' }
  }
  if (status === 404) {
    return {
      error: '路径不存在（HTTP 404）',
      hint: '多数端点的地址要带 /v1；Anthropic 用 https://api.anthropic.com/v1，Ollama 不带 /v1'
    }
  }
  if (status === 429) return { error: '被限流（HTTP 429）', hint: '稍后再拉取，或换一个 Key' }
  if (status && status >= 500) return { error: `端点内部错误（HTTP ${status}）`, hint: '稍后重试；持续报错说明服务侧不可用' }
  const msg = err instanceof Error ? err.message : String(err ?? '')
  if (/ENOTFOUND|EAI_AGAIN/i.test(msg)) return { error: '域名解析失败', hint: '检查地址拼写，或确认这台机器能访问该域名' }
  if (/ECONNREFUSED/i.test(msg)) return { error: '端口拒绝连接', hint: '本地服务（Ollama / LM Studio）是否已启动？端口是否正确？' }
  if (/abort|timeout|TimeoutError/i.test(msg)) return { error: '请求超时', hint: '网络慢或需要代理；也可能是端点地址不可达' }
  if (/certificate|SSL|TLS/i.test(msg)) return { error: '证书校验失败', hint: '内网自签证书需要在系统里信任，或换 https 正式地址' }
  if (/fetch failed/i.test(msg)) return { error: '网络请求失败', hint: '确认地址可访问；Electron 主进程不会走浏览器的跨域限制' }
  return { error: brief || msg || '未知错误', hint: '确认 Base URL、协议与 Key 三者匹配' }
}

async function readBody(res: Response): Promise<string> {
  try {
    return await res.text()
  } catch {
    return ''
  }
}

/** 拉模型列表：openai / anthropic 走 /models，ollama 走 /api/tags */
/** 从 /models 的原始条目里读能力字段：各家字段名不统一，能认的都认 */
function capsFromApi(api: Record<string, unknown> | undefined, base: ModelCaps): ModelCaps & { capsSource: 'api' | 'inferred' } {
  if (!api) return { ...base, capsSource: 'inferred' }
  const num = (...keys: string[]): number => {
    for (const k of keys) {
      const v = api[k]
      const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN
      if (Number.isFinite(n) && n > 0) return Math.round(n)
    }
    const provider = api.top_provider as Record<string, unknown> | undefined
    if (provider) {
      for (const k of keys) {
        const v = provider[k]
        const n = typeof v === 'number' ? v : NaN
        if (Number.isFinite(n) && n > 0) return Math.round(n)
      }
    }
    return 0
  }

  const context = num('context_length', 'context_window', 'max_context_length', 'max_model_len', 'context_size')
  const maxOut = num('max_output_tokens', 'max_completion_tokens', 'max_tokens')

  // OpenRouter 风格：architecture.input_modalities / modality
  const arch = (api.architecture ?? {}) as Record<string, unknown>
  const modalities = String(arch.input_modalities ?? arch.modality ?? '')
  const hasModalities = Boolean(modalities)
  const archVision = /image|vision|multimodal/i.test(modalities)
  const visionField = typeof api.vision === 'boolean' ? (api.vision as boolean) : undefined

  const params = Array.isArray(api.supported_parameters) ? (api.supported_parameters as unknown[]).map(String) : []
  const toolsField =
    typeof api.tools === 'boolean'
      ? (api.tools as boolean)
      : params.length
        ? params.some((p) => p === 'tools' || p === 'tool_choice' || p === 'function_calling')
        : undefined
  const reasoningField =
    typeof api.reasoning === 'boolean'
      ? (api.reasoning as boolean)
      : params.length
        ? params.some((p) => p.includes('reasoning') || p === 'include_reasoning')
        : undefined

  const touched = Boolean(context || maxOut || hasModalities || visionField !== undefined || toolsField !== undefined || reasoningField !== undefined)
  return {
    contextWindow: context || base.contextWindow,
    maxOutput: maxOut || base.maxOutput,
    vision: visionField ?? (hasModalities ? archVision : base.vision),
    tools: toolsField ?? base.tools,
    reasoning: reasoningField ?? base.reasoning,
    capsSource: touched ? 'api' : 'inferred'
  }
}

export async function fetchModels(draft: Draft): Promise<FetchResult> {
  const started = Date.now()
  const base = apiBase(draft.apiFormat, draft.baseUrl)
  if (!base) return { ok: false, models: [], error: '还没填 Base URL', hint: '例如 https://api.deepseek.com/v1', ms: 0 }
  const url =
    draft.apiFormat === 'ollama'
      ? `${base}/api/tags`
      : draft.apiFormat === 'anthropic'
        ? `${base}/models?limit=1000`
        : `${base}/models`

  try {
    const res = await fetch(url, { headers: headersFor(draft), signal: AbortSignal.timeout(20000) })
    if (!res.ok) {
      const { error, hint } = describe(null, res.status, await readBody(res))
      return { ok: false, models: [], error, hint, ms: Date.now() - started }
    }
    const data = (await res.json()) as Record<string, unknown>
    const raw: { id: string; label: string; api?: Record<string, unknown> }[] = []

    if (draft.apiFormat === 'ollama') {
      for (const m of (data.models ?? []) as { name?: string; model?: string }[]) {
        const id = String(m.name ?? m.model ?? '')
        if (id) raw.push({ id, label: id, api: m as Record<string, unknown> })
      }
    } else {
      for (const m of (data.data ?? data.models ?? []) as Record<string, unknown>[]) {
        const id = String(m.id ?? m.name ?? '')
        if (id) raw.push({ id, label: String(m.display_name ?? id), api: m })
      }
    }

    const seen = new Set<string>()
    const models: FetchedModel[] = []
    for (const item of raw) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      const caps = inferModel(item.id)
      models.push({ id: item.id, label: item.label, ...capsFromApi(item.api, caps), kind: classifyModelKind(item.id) })
    }
    if (models.length === 0) {
      return { ok: false, models: [], error: '接口通了，但没有返回任何模型', hint: '可能是这个 Key 没有模型权限，或端点需要先开通模型', ms: Date.now() - started }
    }
    return { ok: true, models, ms: Date.now() - started }
  } catch (err) {
    const { error, hint } = describe(err)
    return { ok: false, models: [], error, hint, ms: Date.now() - started }
  }
}

/** 把拉取结果并进已有模型列表：已有的保留用户设置，只新增缺的。
 *  refreshCaps=true 时（"重新识别"按钮），连已有模型的能力也按接口结果刷新——
 *  但手动改过（capsSource==='manual'）的不动，用户的手动值优先。 */
export function mergeFetched(
  existing: ProviderModel[],
  fetched: FetchedModel[],
  now = Date.now(),
  opts: { refreshCaps?: boolean } = {}
): ProviderModel[] {
  const byId = new Map(existing.map((m) => [m.id, m]))
  const out = existing.map((m) => ({ ...m }))
  const index = new Map(out.map((m, i) => [m.id, i]))
  for (const f of fetched) {
    if (byId.has(f.id)) {
      if (!opts.refreshCaps) continue
      const i = index.get(f.id)
      if (i === undefined) continue
      const cur = out[i]
      if (cur.capsSource === 'manual') continue
      out[i] = {
        ...cur,
        contextWindow: f.contextWindow || cur.contextWindow,
        maxOutput: f.maxOutput || cur.maxOutput,
        vision: f.vision,
        tools: f.tools,
        reasoning: f.reasoning,
        capsSource: f.capsSource ?? 'inferred'
      }
      continue
    }
    out.push({
      id: f.id,
      label: f.label || f.id,
      contextWindow: f.contextWindow,
      maxOutput: f.maxOutput,
      vision: f.vision,
      tools: f.tools,
      reasoning: f.reasoning,
      kind: f.kind,
      enabled: true,
      source: 'fetched',
      capsSource: f.capsSource ?? 'inferred',
      addedAt: now
    })
  }
  return out
}
