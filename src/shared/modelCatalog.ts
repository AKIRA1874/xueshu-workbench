/** 模型能力推断：拉取 /models 只给 id，上下文和视觉能力只能靠名称推 + 手动改 */

export interface ModelCaps {
  contextWindow: number
  maxOutput: number
  vision: boolean
  tools: boolean
  reasoning: boolean
  /** 能力值从哪来：接口字段 / 名称推断 / 手动改过 */
  capsSource?: 'api' | 'inferred' | 'manual'
}

interface KnownRule {
  re: RegExp
  contextWindow: number
  vision?: boolean
  reasoning?: boolean
  tools?: boolean
}

/** 常见家族的标称值，命中就用在前面；没命中再用 id 里的 128k / 1m 兜底 */
const KNOWN: KnownRule[] = [
  { re: /gpt-4\.1/i, contextWindow: 1048576, vision: true },
  { re: /gpt-4\.5/i, contextWindow: 128000, vision: true },
  { re: /gpt-4o/i, contextWindow: 128000, vision: true },
  { re: /(^|[-_/])o[134](-mini|-pro)?($|[-_/])/i, contextWindow: 200000, reasoning: true, vision: true },
  { re: /gpt-3\.5|gpt-4($|[-_/])/i, contextWindow: 8192 },
  { re: /claude/i, contextWindow: 200000, vision: true },
  { re: /gemini/i, contextWindow: 1048576, vision: true },
  { re: /deepseek[-_ ]?r1|deepseek[-_ ]?reasoner/i, contextWindow: 128000, reasoning: true },
  { re: /deepseek/i, contextWindow: 128000 },
  { re: /qwq|qvq/i, contextWindow: 128000, reasoning: true },
  { re: /qwen3?[-_ ]?(max|plus|turbo)|qwen3|qwen2\.5/i, contextWindow: 131072 },
  { re: /glm[-_ ]?[45]|chatglm/i, contextWindow: 131072 },
  { re: /kimi|moonshot/i, contextWindow: 262144 },
  { re: /mimo/i, contextWindow: 1048576 },
  { re: /llama[-_ ]?[34]/i, contextWindow: 131072 },
  { re: /mixtral|mistral/i, contextWindow: 131072 },
  { re: /doubao|seed[-_ ]?(oss|1\.6|1\.8)/i, contextWindow: 262144 }
]

const VISION_RE = /vision|multimodal|omni|llava|pixtral|internvl|qwen[-_ ]?vl|[^-]vl[-_]|qvq|gpt-4o|gemini|claude|mimo[-_ ]?v/i
const NON_CHAT_RE = /embed|rerank|whisper|tts|asr|speech|ocr|moderation|dall-e|stable-diffusion|flux|seedream|seedance|video|image[-_ ]?(gen|edit)/i
const REASONING_RE = /reason|thinking|-r1|r1[-_]|qwq|o[13][-_]|deepseek[-_ ]?r/i

/** 模型用途：对话 / 生图 / 视频。名称能认出来的先认，认出来的用户在设置里也能改 */
export type ModelKind = 'chat' | 'image' | 'video'

const IMAGE_MODEL_RE =
  /gpt-image|dall-e|stable-diffusion|sdxl|flux|seedream|kolors|wanx|imagen|image[-_ ]?(gen|edit|preview)|text2image|t2i|u1\.5-lite|u1\.6-lite|u1-pro|hunyuan[-_ ]?image|qwen[-_ ]?image/i
const VIDEO_MODEL_RE =
  /seedance|kling|sora|veo[-_ ]?\d|wan2\.\d|i2v|t2v|text2video|video[-_ ]?(gen|edit|\d)|(^|[-_/])video([-_/]|$)|agnes[-_ ]?video|hunyuan[-_ ]?video/i

export function classifyModelKind(id: string): ModelKind {
  const name = String(id ?? '')
  // 视频必须排在生图/非对话前面：NON_CHAT_RE 里也有 video，排后面会被误判成 image
  if (VIDEO_MODEL_RE.test(name)) return 'video'
  if (IMAGE_MODEL_RE.test(name)) return 'image'
  if (NON_CHAT_RE.test(name)) return /video/i.test(name) ? 'video' : 'image'
  return 'chat'
}

function parseContext(id: string): number {
  const m = id.match(/(\d+(?:\.\d+)?)\s*([km])/i)
  if (!m) return 0
  const n = Number(m[1])
  if (!Number.isFinite(n)) return 0
  return Math.round(n * (m[2].toLowerCase() === 'm' ? 1_000_000 : 1000))
}

export function inferModel(id: string): ModelCaps {
  const hit = KNOWN.find((r) => r.re.test(id))
  const parsed = parseContext(id)
  const contextWindow = hit?.contextWindow ?? (parsed || 32768)
  const tools = hit?.tools ?? !NON_CHAT_RE.test(id)
  return {
    contextWindow,
    maxOutput: Math.min(contextWindow, 8192),
    vision: hit?.vision ?? VISION_RE.test(id),
    tools,
    reasoning: hit?.reasoning ?? REASONING_RE.test(id)
  }
}

/** 添加供应商时的一键预设：只填地址和格式，Key 仍然要自己贴 */
export interface ProviderPreset {
  key: string
  name: string
  baseUrl: string
  apiFormat: 'openai' | 'anthropic' | 'ollama'
  hint: string
}

export const PRESETS: ProviderPreset[] = [
  { key: 'custom', name: '自定义（OpenAI 兼容）', baseUrl: '', apiFormat: 'openai', hint: '填到域名即可，自动补 /v1' },
  { key: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', apiFormat: 'openai', hint: '官方直连，需要网络可达' },
  { key: 'anthropic', name: 'Anthropic', baseUrl: 'https://api.anthropic.com/v1', apiFormat: 'anthropic', hint: '官方 Messages 协议' },
  { key: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', apiFormat: 'openai', hint: 'OpenAI 兼容' },
  { key: 'zhipu', name: '智谱 BigModel', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiFormat: 'openai', hint: 'OpenAI 兼容' },
  { key: 'moonshot', name: 'Kimi / Moonshot', baseUrl: 'https://api.moonshot.cn/v1', apiFormat: 'openai', hint: 'OpenAI 兼容' },
  { key: 'qwen', name: '通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', apiFormat: 'openai', hint: '兼容模式' },
  { key: 'siliconflow', name: 'SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1', apiFormat: 'openai', hint: '聚合多家开源模型' },
  { key: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', apiFormat: 'openai', hint: '一个 Key 走多家' },
  { key: 'ollama', name: 'Ollama（本机）', baseUrl: 'http://127.0.0.1:11434', apiFormat: 'ollama', hint: '本机模型，无需 Key' },
  { key: 'lmstudio', name: 'LM Studio（本机）', baseUrl: 'http://127.0.0.1:1234/v1', apiFormat: 'openai', hint: '本机 OpenAI 兼容服务' }
]

/** 上下文窗口的可读写法：131072 → 128K，1048576 → 1M */
export function fmtContext(n: number): string {
  if (!n) return '未知'
  if (n >= 1_000_000) return `${Math.round(n / 100_000) / 10}M`
  return `${Math.round(n / 1000)}K`
}
