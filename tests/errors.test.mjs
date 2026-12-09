import test from 'node:test'
import assert from 'node:assert/strict'

const { classifyError } = await import('../src/shared/errors.ts')

test('错误分类：余额不足不给重试，给换模型', () => {
  const a = classifyError('402 Payment Required: insufficient quota')
  assert.equal(a.kind, 'balance')
  assert.equal(a.canRetry, false)
  assert.equal(a.suggestModel, true)
})

test('错误分类：429 限流可重试', () => {
  const a = classifyError('429 Too Many Requests: rate limit exceeded')
  assert.equal(a.kind, 'rate')
  assert.equal(a.canRetry, true)
})

test('错误分类：超时可重试也可换模型', () => {
  const a = classifyError('request timeout after 240s')
  assert.equal(a.kind, 'timeout')
  assert.equal(a.canRetry, true)
  assert.equal(a.suggestModel, true)
})

test('错误分类：Key 无效归到鉴权', () => {
  const a = classifyError('401 Unauthorized: invalid api key')
  assert.equal(a.kind, 'auth')
  assert.equal(a.canRetry, false)
})

test('错误分类：上下文过长建议压缩', () => {
  const a = classifyError('context length exceeded: max_tokens too long')
  assert.equal(a.kind, 'context')
  assert.equal(a.suggestCompact, true)
})

test('错误分类：未知错误至少给重试与设置入口', () => {
  const a = classifyError('something odd happened')
  assert.equal(a.kind, 'unknown')
  assert.equal(a.canRetry, true)
  assert.equal(a.suggestModel, true)
})
