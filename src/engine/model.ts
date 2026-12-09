import type { Model } from '@earendil-works/pi-ai'
import { LlmConfig } from '../main/config'

/** 按协议补全基础地址：openai / ollama 走 /v1，anthropic 也走 /v1 */
export function apiRoot(cfg: Pick<LlmConfig, 'baseUrl' | 'apiFormat'>): string {
  const base = String(cfg.baseUrl ?? '').trim().replace(/\/+$/, '')
  if (!base) return ''
  return /\/v\d+$/i.test(base) ? base : `${base}/v1`
}

/**
 * 把配置转成 pi-ai 的自定义模型描述。
 * openai 兼容走 chat/completions；anthropic 走 messages。
 *
 * disableThinking：部分端点默认先写一大段思考，翻译这类机械任务里纯属浪费，
 * 需要让 pi 认为模型可推理并给出 off 映射，才会发 reasoning_effort: none。
 */
export function buildModel(cfg: LlmConfig, opts: { disableThinking?: boolean } = {}): Model<never> {
  const baseUrl = apiRoot(cfg)
  const noThink = opts.disableThinking === true
  const api = cfg.apiFormat === 'anthropic' ? 'anthropic-messages' : 'openai-completions'
  const canReason = noThink || Boolean(cfg.reasoning)
  return {
    id: cfg.model,
    name: cfg.model,
    api,
    provider: 'custom',
    baseUrl,
    reasoning: canReason,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: cfg.contextWindow ?? 128000,
    maxTokens: cfg.maxTokens ?? 4096,
    thinkingLevelMap: canReason ? ({ off: 'none' } as never) : undefined,
    compat: {
      supportsDeveloperRole: false,
      supportsReasoningEffort: api === 'openai-completions' && canReason,
      supportsStore: false,
      supportsUsageInStreaming: true
    }
  } as unknown as Model<never>
}
