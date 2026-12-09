/**
 * 假模型：让真实的 ChatSession / openStream 在测试里跑起来，不碰网络。
 *
 * 做法是把 src/pi/runtime.ts 换成一个桩（必须在第一次 import 会话或流模块之前调用 installFakeRuntime）：
 * 桩里的 models.streamSimple 按剧本逐次给出回答，并把每次请求收到的上下文原样记下来，
 * 测试据此断言「模型到底看到了什么」「一共被调用了几次」。
 */
import { register, mock, srcPath } from './ts-loader.mjs'

const STATE = '__heimaoFakeModel'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 模型这次看到的用户消息（最后一条 user 的文字），应答函数据此决定怎么回 */
function lastUserText(context) {
  const messages = context?.messages ?? []
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (m?.role !== 'user') continue
    if (typeof m.content === 'string') return m.content
    if (Array.isArray(m.content)) return m.content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
  }
  return ''
}

function state() {
  if (!globalThis[STATE]) {
    globalThis[STATE] = {
      /** 还没演到的回答，按顺序消费 */
      queue: [],
      /** 每次请求收到的上下文 */
      requests: [],
      stream: null
    }
  }
  return globalThis[STATE]
}

export const FAKE_MODEL = Object.freeze({
  provider: 'app:fake',
  id: 'fake-chat',
  api: 'openai-completions',
  name: 'Fake Chat',
  baseUrl: 'http://127.0.0.1:9/v1',
  reasoning: false,
  contextWindow: 32768,
  maxTokens: 4096,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
})

const RUNTIME_STUB = `
const g = globalThis.${STATE}
export const piCredentials = {}
export function piProviderId(id) {
  return 'app:' + id
}
// 会话层把 runtimeFor(cfg) 的返回值直接当 models 用（agentStream(runtime, ...)）
export function runtimeFor() {
  return {
    getModel: (provider, id) => [g.model, ...(g.models ?? [])].find((model) => model.provider === provider && model.id === id),
    getModels: () => [g.model, ...(g.models ?? [])],
    streamSimple: (model, context, options) => g.stream(model, context, options),
    streamDeferred: () => {
      throw new Error('单元测试里不处理延迟任务')
    },
    cancelDeferred: async () => undefined
  }
}
export function modelFor() {
  return null
}
export function modelForLlm() {
  return g.model
}
export function tuneModel(m) {
  return m
}
export function runtimeForLlm() {
  return { models: runtimeFor(), model: g.model }
}
export function invalidateRuntime() {}
`

/**
 * 装上假模型。剧本是一串回答：{ text } 直接回一段话；{ chunks: [...], delayMs } 分片慢速输出；
 * { toolCalls: [{ name, args }] } 发起工具调用；{ hang: true } 永远不回（模拟请求挂起时进程被强杀）；{ error } 回一个错误。
 * 需要按提示词决定怎么回时，改设 fake.responder = (prompt) => step。
 */
export async function installFakeModel(steps = []) {
  register()
  const g = state()
  g.queue = steps
  g.requests = []
  g.responder = null
  g.model = { ...FAKE_MODEL }
  g.models = []
  const { createAssistantMessageEventStream } = await import('@earendil-works/pi-ai/utils/event-stream')
  g.stream = (model, context, options = {}) => {
    const prompt = lastUserText(context)
    /** 有应答函数就由它按「模型看到了什么」来回答（论文写作这类按提示词决定写多长的场景）；否则按剧本走 */
    const step = g.responder ? g.responder(prompt, context) : g.queue.shift()
    g.requests.push({
      model: { provider: model.provider, id: model.id },
      systemPrompt: context?.systemPrompt,
      prompt,
      messages: JSON.parse(JSON.stringify(context?.messages ?? []))
    })
    const out = createAssistantMessageEventStream()
    if (!step || step.hang) return out
    const usage = (over = {}) => ({
      input: 120,
      output: 40,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 160,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      ...over
    })
    const head = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now() }
    /** 真实的端点收到中止信号就断流。这里照做，否则「到上限就停」在测试里停不下来 */
    let aborted = false
    const onAbort = () => {
      aborted = true
      out.push({ type: 'error', reason: 'aborted', error: { ...head, content: [], usage: usage(), stopReason: 'aborted', errorMessage: '请求已中止' } })
      out.end()
    }
    if (options?.signal?.aborted) onAbort()
    else options?.signal?.addEventListener?.('abort', onAbort, { once: true })
    if (aborted) return out
    if (step.error) {
      const message = { ...head, content: [], usage: usage(), stopReason: 'error', errorMessage: step.error }
      out.push({ type: 'error', reason: 'error', error: message })
      out.end(message)
      return out
    }
    const content = [
      ...(step.text ? [{ type: 'text', text: step.text }] : []),
      ...(step.toolCalls ?? []).map((c, i) => ({ type: 'toolCall', id: c.id ?? `call_${g.requests.length}_${i}`, name: c.name, arguments: c.args }))
    ]
    const final = { ...head, content, usage: usage(step.usage), stopReason: step.stopReason ?? 'stop' }
    out.push({ type: 'start', partial: { ...final, content: [], stopReason: 'stop' } })
    if (step.chunks) {
      // 分片慢速输出：模拟真实的流式节奏，每片之间隔 delayMs 毫秒
      const finalText = { ...head, content: [{ type: 'text', text: step.chunks.join('') }], usage: usage(step.usage), stopReason: step.stopReason ?? 'stop' }
      let text = ''
      void (async () => {
        for (const piece of step.chunks) {
          if (step.delayMs) await sleep(step.delayMs)
          if (aborted) return
          text += piece
          out.push({ type: 'text_delta', delta: piece, partial: { ...finalText, content: [{ type: 'text', text }] } })
        }
        out.push({ type: 'done', reason: 'stop', message: finalText })
        out.end(finalText)
      })()
      return out
    }
    for (const block of content) {
      if (block.type === 'text') out.push({ type: 'text_delta', delta: block.text, partial: { ...final, content: [block] } })
      else out.push({ type: 'toolcall_end', toolCallId: block.id, name: block.name, partial: { ...final, content: [block] } })
    }
    out.push({ type: 'done', reason: 'stop', message: final })
    out.end(final)
    return out
  }
  mock(srcPath('pi', 'runtime.ts'), RUNTIME_STUB)
  return g
}

/** 等某个条件成立；超时抛错并把已发生的事情带在错误信息里 */
export async function until(check, { timeout = 8000, every = 15, label = '条件' } = {}) {
  const started = Date.now()
  for (;;) {
    if (await check()) return
    if (Date.now() - started > timeout) throw new Error(`等待「${label}」超时（${timeout}ms）`)
    await new Promise((r) => setTimeout(r, every))
  }
}

/** 把模型看到的上下文拼成一段文字，断言用 */
export function seenText(request) {
  const parts = []
  if (request.systemPrompt) parts.push(request.systemPrompt)
  for (const m of request.messages) {
    if (typeof m.content === 'string') parts.push(`${m.role}: ${m.content}`)
    else if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b?.type === 'text') parts.push(`${m.role}: ${b.text}`)
        else if (b?.type === 'toolCall') parts.push(`${m.role}: [调用 ${b.name} ${JSON.stringify(b.arguments)}]`)
      }
    }
  }
  return parts.join('\n')
}
