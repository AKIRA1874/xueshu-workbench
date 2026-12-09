/**
 * AI 自检：对当前工序的默认模型跑四项，四张牌都过了再允许「生成大纲/写作」。
 * 只验证能力，不消耗业务上下文。
 */
import { openStream } from '../pi/stream'
import type { LlmConfig } from './config'

export interface SelfTestItem {
  key: 'conn' | 'json' | 'long' | 'stream'
  label: string
  ok: boolean
  ms: number
  detail: string
}

interface RunResult {
  text: string
  deltas: number
  error?: string
}

async function runOnce(
  cfg: LlmConfig,
  prompt: string,
  opts: { maxTokens: number; temperature: number; timeoutMs: number }
): Promise<RunResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs)
  let text = ''
  let deltas = 0
  let error: string | undefined
  try {
    const stream = openStream({
      cfg,
      task: 'selftest',
      messages: [{ role: 'user', content: prompt }],
      maxTokens: opts.maxTokens,
      temperature: opts.temperature,
      signal: controller.signal,
      disableThinking: true,
      cacheRetention: 'none'
    })
    for await (const event of stream as never as AsyncIterable<any>) {
      if (event.type === 'text_delta') {
        text += event.delta
        deltas++
      }
      if (event.type === 'error') error = event.error?.errorMessage ?? '请求失败'
      if (event.type === 'done') break
    }
  } catch (err) {
    error = controller.signal.aborted ? `超时（${Math.round(opts.timeoutMs / 1000)} 秒）` : String((err as Error)?.message ?? err)
  } finally {
    clearTimeout(timer)
  }
  return { text: text.trim(), deltas, error }
}

/** 造一段约 8k 字的长文，专门测长上下文与摘要能力 */
function longContextSample(): string {
  const pieces = [
    '城市轨道交通的客流预测需要同时考虑工作日通勤、周末休闲与节假日出行三种模式。',
    '已有研究多用 ARIMA 与梯度提升树，但跨站点的空间相关性往往被忽略。',
    '本文以某市 2019 至 2024 年的刷卡数据为基础，构建了站点—时段双层图结构。',
    '实验表明，引入图卷积后高峰时段的平均绝对误差下降了约百分之十二。',
    '局限在于节假日样本偏少，模型对突发事件的响应仍然依赖人工干预。'
  ]
  let out = ''
  let i = 0
  while (out.length < 8000) {
    out += `${i + 1}. ${pieces[i % pieces.length]}\n`
    i++
  }
  return out
}

export async function runSelfTest(cfg: LlmConfig): Promise<SelfTestItem[]> {
  const items: SelfTestItem[] = []

  const t0 = Date.now()
  const conn = await runOnce(cfg, '连通性测试，只回复两个字：接通', { maxTokens: 24, temperature: 0, timeoutMs: 30000 })
  items.push({
    key: 'conn',
    label: '连通性',
    ok: Boolean(conn.text) && !conn.error,
    ms: Date.now() - t0,
    detail: conn.error ?? (conn.text ? `收到「${conn.text.slice(0, 20)}」` : '没有返回内容')
  })

  const t1 = Date.now()
  const json = await runOnce(cfg, '只输出一个 JSON 对象，不要任何解释：{"ok":true,"n":7}', {
    maxTokens: 120,
    temperature: 0,
    timeoutMs: 40000
  })
  let jsonOk = false
  let jsonDetail = json.error ?? '没有返回内容'
  if (!json.error) {
    const start = json.text.indexOf('{')
    const end = json.text.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(json.text.slice(start, end + 1)) as { ok?: boolean; n?: number }
        jsonOk = parsed.ok === true && Number(parsed.n) === 7
        jsonDetail = jsonOk ? '结构正确' : `结构不符：${json.text.slice(0, 60)}`
      } catch {
        jsonDetail = `不是合法 JSON：${json.text.slice(0, 60)}`
      }
    } else {
      jsonDetail = `没有 JSON 结构：${json.text.slice(0, 60)}`
    }
  }
  items.push({ key: 'json', label: 'JSON 遵循', ok: jsonOk, ms: Date.now() - t1, detail: jsonDetail })

  const t2 = Date.now()
  const long = await runOnce(
    cfg,
    `下面是一份研究笔记，读完后用一句话（不超过 40 字）概括主题，不要复述原文。\n\n${longContextSample()}`,
    { maxTokens: 200, temperature: 0.2, timeoutMs: 90000 }
  )
  items.push({
    key: 'long',
    label: '长上下文（约 8k 字）',
    ok: Boolean(long.text) && !long.error,
    ms: Date.now() - t2,
    detail: long.error ?? (long.text ? long.text.slice(0, 40) : '没有返回内容')
  })

  const t3 = Date.now()
  const stream = await runOnce(cfg, '从 1 数到 20，用逗号分隔，只输出数字', {
    maxTokens: 160,
    temperature: 0,
    timeoutMs: 40000
  })
  items.push({
    key: 'stream',
    label: '流式输出',
    ok: Boolean(stream.text) && stream.deltas >= 2 && !stream.error,
    ms: Date.now() - t3,
    detail: stream.error ?? `收到 ${stream.deltas} 个增量片段`
  })

  return items
}
