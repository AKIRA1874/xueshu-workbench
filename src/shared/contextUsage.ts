/**
 * ContextLedger 的纯计算层。
 *
 * 口径只有一个：
 *   promptTokens = input + cacheRead + cacheWrite
 * 输入是「最后一次模型请求」的用量（usage.lastRequest），没有就退回整份 usage；
 *   percent      = promptTokens / window
 *   turnTokens   = promptTokens + output
 *
 * output 是这一轮生成出来的 token，下一轮才会作为 assistant message 进入
 * prompt；所以它不参与“当前上下文占用”。UI 里“本轮 in / out”和“上下文占用”
 * 必须分开显示，不能再用 input + output 冒充上下文。
 */
export interface TokenUsageLike {
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
  /**
   * 一轮里最后一次模型请求的用量。带工具调用的那一轮会对模型发好几次请求，
   * 这里的 input/output 是几次的累加（计费口径）；算「占了多少上下文」只能看最后一次。
   */
  lastRequest?: TokenUsageLike
}

export interface ContextUsage {
  /** 本轮真正进入 prompt 的 token：未缓存输入 + 缓存读 + 缓存写 */
  promptTokens: number
  /** 本轮生成的 token，不属于当前上下文占用 */
  outputTokens: number
  /** 本轮计费口径：prompt + output */
  turnTokens: number
  /** 模型窗口；非法值回退 128000 */
  window: number
  /** 0–100，保留一位小数；不是四舍五入到整数 */
  percent: number
  /** 剩余可用 token，最低 0 */
  remaining: number
  /** 未缓存输入，单独留出用于“为什么是这个数”的拆解 */
  input: number
  cacheRead: number
  cacheWrite: number
}

const DEFAULT_WINDOW = 128_000

function nonNegative(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

export function contextUsage(usage: TokenUsageLike | null | undefined, window: number): ContextUsage {
  // 有多次请求时取最后一次的规模：累加值会把 5k 的上下文显示成 100%（v11 D-01）
  const u = usage?.lastRequest ?? usage
  const input = nonNegative(u?.input)
  const cacheRead = nonNegative(u?.cacheRead)
  const cacheWrite = nonNegative(u?.cacheWrite)
  const output = nonNegative(u?.output)
  const promptTokens = input + cacheRead + cacheWrite
  const safeWindow = Number.isFinite(window) && window > 0 ? Math.round(window) : DEFAULT_WINDOW
  const rawPercent = safeWindow > 0 ? (promptTokens / safeWindow) * 100 : 0
  const percent = Math.min(100, Math.round(rawPercent * 10) / 10)
  return {
    promptTokens,
    outputTokens: output,
    turnTokens: promptTokens + output,
    window: safeWindow,
    percent,
    remaining: Math.max(0, safeWindow - promptTokens),
    input,
    cacheRead,
    cacheWrite
  }
}

/** 统一 token 数字格式：小于 1000 原样，大于等于 1000 用 k，保留一位。 */
export function formatTokenCount(value: number): string {
  const n = Math.max(0, Math.round(Number(value) || 0))
  if (n >= 1_000_000) return `${trimZero(n / 1_000_000)}M`
  if (n >= 1_000) return `${trimZero(n / 1_000)}k`
  return String(n)
}

/** 百分比：0% / <1% / 4.8% / 12.3%，不再把 4.8 显示成 4。 */
export function formatPercent(value: number): string {
  const n = Math.max(0, Math.min(100, Number(value) || 0))
  if (n <= 0) return '0%'
  if (n < 1) return '<1%'
  return `${trimZero(n)}%`
}

/**
 * 上下文明细。给检查器/悬浮提示用，避免每个组件自己拼字符串。
 * 只列非零项；cacheRead/cacheWrite 为 0 时不出现。
 */
export function contextBreakdown(usage: ContextUsage): string {
  const parts = [`输入 ${usage.input.toLocaleString()}`]
  if (usage.cacheRead > 0) parts.push(`缓存读 ${usage.cacheRead.toLocaleString()}`)
  if (usage.cacheWrite > 0) parts.push(`缓存写 ${usage.cacheWrite.toLocaleString()}`)
  return parts.join(' · ')
}

function trimZero(value: number): string {
  return value.toFixed(1).replace(/\.0$/, '')
}
