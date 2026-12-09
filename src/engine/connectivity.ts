import { llmFor, type AppConfig, type LlmConfig, type Provider, type RuntimePrefs } from '../main/config'
import { collectStream } from '../pi/stream'

export interface TestResult {
  ok: boolean
  text: string
  error?: string
  latencyMs?: number
}

/** 用实际的流式入口验证模型能返回文本，不把 HTTP 成功当成对话可用。 */
export async function testConnection(cfg: LlmConfig, runtime?: RuntimePrefs, appConfig?: AppConfig): Promise<TestResult> {
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 45000)

  try {
    const res = await collectStream(
      {
        cfg,
        appConfig,
        task: 'connectivity',
        systemPrompt: '你是连通性测试对象，只回复用户要求的两个字。',
        messages: [{ role: 'user', content: '连通性测试，只回复两个字：接通' }],
        maxTokens: Math.min(cfg.maxTokens || 512, cfg.reasoning ? 2048 : 128),
        temperature: cfg.temperature,
        signal: controller.signal,
        reasoning: cfg.reasoning && cfg.thinking !== 'off' ? cfg.thinking : undefined,
        transport: runtime?.transport,
        sampling: runtime?.sampling,
        cacheRetention: runtime?.cacheRetention ?? 'none',
      },
      undefined
    )

    clearTimeout(timer)
    if (res.error) {
      return {
        ok: false,
        text: '',
        error: controller.signal.aborted ? '请求超时（45 秒）' : res.error,
        latencyMs: Date.now() - started
      }
    }
    const text = String(res.text ?? '').trim()
    if (controller.signal.aborted) {
      return { ok: false, text: '', error: '请求超时（45 秒）', latencyMs: Date.now() - started }
    }
    if (!text) {
      return {
        ok: false,
        text: '',
        error: '端点已响应，但没有返回文本，无法确认模型可用于对话',
        latencyMs: Date.now() - started
      }
    }
    return { ok: true, text, latencyMs: Date.now() - started }
  } catch (err: any) {
    clearTimeout(timer)
    return {
      ok: false,
      text: '',
      error: controller.signal.aborted ? '请求超时（45 秒）' : String(err?.message ?? err),
      latencyMs: Date.now() - started
    }
  }
}

/** 测试设置中的供应商草稿，不回退到已保存的默认模型。 */
export async function testProviderConnection(
  cfg: AppConfig,
  provider: Provider,
  modelId: string
): Promise<{ ok: boolean; ms: number; message: string }> {
  if (!String(provider?.baseUrl ?? '').trim()) return { ok: false, ms: 0, message: '还没填 Base URL' }
  if (!modelId) return { ok: false, ms: 0, message: '没有指定模型' }
  if (!provider.id || !provider.models?.some((model) => model.id === modelId)) {
    return { ok: false, ms: 0, message: '指定模型不在当前供应商中，请先添加模型' }
  }
  const draft = { ...cfg, providers: [provider] }
  const result = await testConnection(llmFor(draft, { providerId: provider.id, modelId }), cfg.runtime, draft)
  return {
    ok: result.ok,
    ms: result.latencyMs ?? 0,
    message: result.ok ? `流式文本通过：${result.text.slice(0, 24)}` : result.error ?? '模型没有返回文本'
  }
}
