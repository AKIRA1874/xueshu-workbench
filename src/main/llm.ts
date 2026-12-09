import { LlmConfig } from './config'

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface Usage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
}

export interface ChatResult {
  ok: boolean
  text: string
  usage?: Usage
  error?: string
  latencyMs?: number
}

function endpoint(baseUrl: string, suffix: string): string {
  // 兼容旧配置误带的 /openai 后缀，避免拼出 /v1/openai/v1/chat/completions
  const base = baseUrl.trim().replace(/\/+$/, '').replace(/\/openai$/i, '')
  // 允许用户只填到域名，也允许自带 /v1
  const withV1 = /\/v\d+$/i.test(base) ? base : `${base}/v1`
  return `${withV1}/${suffix}`
}

async function readError(res: Response): Promise<string> {
  let body = ''
  try {
    body = await res.text()
  } catch {
    /* ignore */
  }
  const brief = body.replace(/\s+/g, ' ').slice(0, 300)
  return `HTTP ${res.status}${brief ? ' · ' + brief : ''}`
}

/** 简单连通性测试：非流式发一句极短的话 */
export async function testConnection(cfg: LlmConfig): Promise<ChatResult> {
  const started = Date.now()
  try {
    const res = await fetch(endpoint(cfg.baseUrl, 'chat/completions'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`
      },
      body: JSON.stringify({
        model: cfg.model,
        messages: [{ role: 'user', content: '连通性测试，只回复两个字：接通' }],
        max_tokens: 32,
        stream: false
      }),
      signal: AbortSignal.timeout(45000)
    })
    if (!res.ok) {
      return { ok: false, text: '', error: await readError(res), latencyMs: Date.now() - started }
    }
    const data = (await res.json()) as any
    const text = data?.choices?.[0]?.message?.content ?? ''
    return {
      ok: true,
      text: String(text).trim(),
      usage: data?.usage,
      latencyMs: Date.now() - started
    }
  } catch (err: any) {
    return {
      ok: false,
      text: '',
      error: err?.name === 'TimeoutError' ? '请求超时（45 秒）' : String(err?.message ?? err),
      latencyMs: Date.now() - started
    }
  }
}

/** 流式对话：逐段回调，返回最终全文与用量 */
export async function streamChat(
  cfg: LlmConfig,
  messages: ChatMessage[],
  onDelta: (delta: string) => void,
  signal: AbortSignal
): Promise<ChatResult> {
  const started = Date.now()
  try {
    const res = await fetch(endpoint(cfg.baseUrl, 'chat/completions'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`
      },
      body: JSON.stringify({
        model: cfg.model,
        messages,
        temperature: cfg.temperature,
        max_tokens: cfg.maxTokens,
        stream: true,
        stream_options: { include_usage: true }
      }),
      signal
    })
    if (!res.ok || !res.body) {
      return { ok: false, text: '', error: await readError(res), latencyMs: Date.now() - started }
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buffer = ''
    let full = ''
    let usage: Usage | undefined

    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let idx: number
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const rawLine = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!rawLine.startsWith('data:')) continue
        const payload = rawLine.slice(5).trim()
        if (!payload || payload === '[DONE]') continue
        try {
          const json = JSON.parse(payload)
          const delta: string = json?.choices?.[0]?.delta?.content ?? ''
          if (delta) {
            full += delta
            onDelta(delta)
          }
          if (json?.usage) usage = json.usage
        } catch {
          /* 忽略不完整片段 */
        }
      }
    }

    return {
      ok: true,
      text: full,
      usage,
      latencyMs: Date.now() - started
    }
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      return { ok: false, text: '', error: '已取消', latencyMs: Date.now() - started }
    }
    return {
      ok: false,
      text: '',
      error: String(err?.message ?? err),
      latencyMs: Date.now() - started
    }
  }
}
