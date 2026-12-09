import test from 'node:test'
import assert from 'node:assert/strict'

const { contextUsage, formatTokenCount, formatPercent, contextBreakdown } = await import(
  '../src/shared/contextUsage.ts'
)

test('上下文口径：input + cacheRead + cacheWrite，不把 output 算进去', () => {
  const usage = contextUsage({ input: 22_016, cacheRead: 2_448, cacheWrite: 0, output: 4_000 }, 512_000)
  assert.equal(usage.promptTokens, 24_464)
  assert.equal(usage.outputTokens, 4_000)
  assert.equal(usage.turnTokens, 28_464)
  assert.equal(usage.percent, 4.8)
  assert.equal(formatPercent(usage.percent), '4.8%')
  assert.equal(usage.remaining, 487_536)
})

test('cacheWrite 也属于 prompt；嵌套为零值时安全', () => {
  const usage = contextUsage({ input: 10, cacheRead: 20, cacheWrite: 30, output: 40 }, 1_000)
  assert.equal(usage.promptTokens, 60)
  assert.equal(usage.turnTokens, 100)
  assert.equal(usage.percent, 6)
  assert.equal(contextBreakdown(usage), '输入 10 · 缓存读 20 · 缓存写 30')
})

test('非法窗口回退 128000，负数/NaN 不污染账本', () => {
  const usage = contextUsage({ input: -5, cacheRead: NaN, cacheWrite: undefined, output: 3 }, 0)
  assert.equal(usage.input, 0)
  assert.equal(usage.cacheRead, 0)
  assert.equal(usage.cacheWrite, 0)
  assert.equal(usage.promptTokens, 0)
  assert.equal(usage.window, 128_000)
  assert.equal(usage.percent, 0)
})

test('百分比封顶 100，但 remaining 不为负', () => {
  const usage = contextUsage({ input: 200_000, output: 1 }, 100_000)
  assert.equal(usage.percent, 100)
  assert.equal(usage.remaining, 0)
})

test('百分比格式：0 / <1 / 一位小数，不把 4.8 吃掉成 4', () => {
  assert.equal(formatPercent(0), '0%')
  assert.equal(formatPercent(0.4), '<1%')
  assert.equal(formatPercent(4), '4%')
  assert.equal(formatPercent(4.8), '4.8%')
  assert.equal(formatPercent(12.34), '12.3%')
  assert.equal(formatPercent(100), '100%')
})

test('token 数字格式：千位 k、百万 M、去尾零', () => {
  assert.equal(formatTokenCount(998), '998')
  assert.equal(formatTokenCount(1_000), '1k')
  assert.equal(formatTokenCount(24_464), '24.5k')
  assert.equal(formatTokenCount(1_000_000), '1M')
})
