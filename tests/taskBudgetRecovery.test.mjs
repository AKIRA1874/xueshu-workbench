import test from 'node:test'
import assert from 'node:assert/strict'
import { register, srcUrl } from './helpers/ts-loader.mjs'
register()
const { restoreBudget, emptyTaskBudget, budgetTokens } = await import(srcUrl('pi', 'taskBudget.ts'))

const run = { id: 'recovery-budget', prompt: '继续核验', createdAt: 1000 }
const user = { role: 'user', content: run.prompt, timestamp: 1000, taskRunId: run.id }
const assistant = (extra = {}) => ({ role: 'assistant', content: [{ type: 'text', text: '请求未发送' }], stopReason: 'error', timestamp: 1001, ...extra })
const blocked = assistant({ localRequestBlocked: true })

test('A-01 恢复时本地拦截不增加请求数或估算预算', () => {
  const restored = restoreBudget({ ...run, budget: emptyTaskBudget(run.id) }, [user, blocked])
  assert.deepEqual(restored, emptyTaskBudget(run.id))
})

test('A-01 真实请求与本地拦截混合历史恢复只结算已发送请求', () => {
  const sent = assistant({ content: [{ type: 'text', text: '真实结果' }], usage: { input: 20, output: 5, cacheRead: 3, cacheWrite: 2 } })
  const restored = restoreBudget(run, [user, sent, blocked])
  assert.equal(restored.requests, 1)
  assert.equal(budgetTokens(restored), 30)
  assert.equal(restored.estimatedTokens, 0)
})

test('A-01 没有本地拦截标记的provider失败仍保守结算一次请求', () => {
  const restored = restoreBudget(run, [user, assistant()])
  assert.equal(restored.requests, 1)
  assert.ok(restored.estimatedTokens > 0)
})

test('A-01 恢复过滤本地拦截不会降低已保存的消耗高水位', () => {
  const saved = { ...emptyTaskBudget(run.id), requests: 2, input: 42, estimatedTokens: 9 }
  const restored = restoreBudget({ ...run, budget: saved }, [user, blocked])
  assert.deepEqual(restored, saved)
})
