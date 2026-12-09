import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { installFakeModel } from './helpers/fakeModel.mjs'

const tmp = path.join(os.tmpdir(), `heimao-session-sampling-${process.pid}`)
process.env.XUESHU_DATA_ROOT = path.join(tmp, 'data')
process.env.XUESHU_DATA_DIR = path.join(tmp, 'data')

const fake = await installFakeModel()
fake.model.reasoning = true
const { resolveSamplingParams } = await import('@earendil-works/pi-ai/api/simple-options')
const { DEFAULT_CONFIG } = await import('../src/main/config.ts')
const { ChatSession } = await import('../src/engine/session.ts')

function config(samplingByThinking) {
  return {
    ...DEFAULT_CONFIG,
    permission: 'full',
    workspace: { defaultRoot: tmp, roots: [tmp] },
    runtime: {
      ...DEFAULT_CONFIG.runtime,
      telemetry: false,
      samplingByThinking
    }
  }
}

function openSession(cfg) {
  return new ChatSession(
    cfg,
    {
      onDelta: () => undefined,
      onToolStart: () => undefined,
      onToolEnd: () => undefined,
      onDone: () => undefined,
      onConfirm: async () => true
    },
    () => undefined
  )
}

test('rebuilding after clearing sampling-by-thinking drops the previous override', () => {
  const configured = openSession(config('{"high":{"top_p":0.2}}'))
  assert.equal(configured.model.samplingParamsByThinkingLevel.high.top_p, 0.2)
  assert.equal('samplingParamsByThinkingLevel' in fake.model, false, 'the shared runtime model stays untouched')

  for (const clearedCfg of [config('{}'), config(undefined)]) {
    const cleared = openSession(clearedCfg)
    assert.equal('samplingParamsByThinkingLevel' in cleared.model, false)
    assert.equal('samplingParamsByThinkingLevel' in fake.model, false)
  }
})

test('session overrides remain isolated and survive thinking/model changes', async () => {
  const first = openSession(config('{"low":{"top_p":0.55},"high":{"top_p":0.8}}'))
  const second = openSession(config('{"low":{"top_p":0.3},"high":{"top_p":0.7}}'))

  assert.notEqual(first.model, second.model)
  assert.deepEqual(first.model.samplingParamsByThinkingLevel, {
    low: { top_p: 0.55 },
    high: { top_p: 0.8 }
  })
  assert.deepEqual(second.model.samplingParamsByThinkingLevel, {
    low: { top_p: 0.3 },
    high: { top_p: 0.7 }
  })
  assert.equal('samplingParamsByThinkingLevel' in fake.model, false)

  await first.setThinking('high')
  await second.setThinking('low')
  assert.equal(first.agent.state.thinkingLevel, 'high')
  assert.equal(second.agent.state.thinkingLevel, 'low')
  assert.deepEqual(resolveSamplingParams(first.model, first.agent.state.thinkingLevel), { top_p: 0.8 })
  assert.deepEqual(resolveSamplingParams(second.model, second.agent.state.thinkingLevel), { top_p: 0.3 })

  await first.setModel(fake.model)
  assert.notEqual(first.model, fake.model, 'hot switching also uses a session-local model copy')
  assert.equal(first.agent.state.thinkingLevel, 'high', 'switching models preserves the selected thinking level')
  assert.deepEqual(resolveSamplingParams(first.model, first.agent.state.thinkingLevel), { top_p: 0.8 })
  assert.deepEqual(resolveSamplingParams(second.model, second.agent.state.thinkingLevel), { top_p: 0.3 })
  assert.equal('samplingParamsByThinkingLevel' in fake.model, false)
})
