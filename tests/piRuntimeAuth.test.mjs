import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { register } from './helpers/ts-loader.mjs'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'

// Real host ModelRuntime and encrypted credential store; only provider transport is replaced.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-runtime-auth-'))
process.env.XUESHU_DATA_ROOT = path.join(root, 'data')
process.env.XUESHU_DATA_DIR = process.env.XUESHU_DATA_ROOT
register()
const { DEFAULT_CONFIG, dataDir } = await import('../src/main/config.ts')
const { runtimeFor, runtimeForLlm, modelForLlm, piCredentials, invalidateRuntime } = await import('../src/pi/runtime.ts')
assert.equal(path.resolve(dataDir()), path.join(root, 'data'))
after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
const modelId = 'isolated-auth-model'
const key = (name) => `test-only-${name}-never-log`
function provider(id, apiKey = '', apiFormat = 'openai') {
  return { id, name: id, enabled: true, apiKey, apiFormat, baseUrl: 'http://127.0.0.1:9/v1',
    models: [{ id: modelId, enabled: true, kind: 'chat', contextWindow: 32768, maxOutput: 4096 }] }
}
function config(providers) { return { ...structuredClone(DEFAULT_CONFIG), providers } }
function captureTransport(models, model) {
  const requests = []
  const transport = (sentModel, _context, options) => {
    requests.push({ model: sentModel, options })
    const out = createAssistantMessageEventStream()
    const message = { role: 'assistant', api: sentModel.api, provider: sentModel.provider, model: sentModel.id,
      timestamp: Date.now(), content: [{ type: 'text', text: 'isolated transport' }], stopReason: 'stop',
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }
    out.push({ type: 'done', reason: 'stop', message }); out.end(message)
    return out
  }
  models.setProvider({ ...models.getProvider(model.provider), streamSimple: transport, stream: transport })
  return requests
}
const context = { messages: [{ role: 'user', content: 'isolated auth probe', timestamp: 1 }] }

for (const stored of [false, true]) test(`A05 real ModelRuntime missing host key never dispatches another account (stored credential=${stored})`, async () => {
  invalidateRuntime()
  const id = `missing-${stored}`
  if (stored) await piCredentials.modify(`app:${id}`, async () => ({ type: 'api_key', key: key('stale-sdk-account') }))
  const cfg = config([provider(id), provider('other-account', key('other-account'))])
  const models = runtimeFor(cfg), model = models.getModel(`app:${id}`, modelId)
  const requests = captureTransport(models, model)
  assert.equal(await models.getAuth(model), undefined, 'missing host key cannot inherit a stored SDK account')
  const result = await models.completeSimple(model, context)
  assert.equal(result.stopReason, 'error')
  assert.match(result.errorMessage, /not configured/)
  assert.equal(requests.length, 0, 'auth fails before the provider transport')
  assert.ok(!JSON.stringify(result).includes(key('stale-sdk-account')))
})

test('A05 real ModelRuntime keeps the host key authoritative over stale SDK credentials and refreshes after removal', async () => {
  const id = 'host-authority', selectedKey = key('selected-host')
  await piCredentials.modify(`app:${id}`, async () => ({ type: 'api_key', key: key('stale-sdk') }))
  const cfg = config([provider(id, selectedKey)]), models = runtimeFor(cfg)
  const model = modelForLlm(models, cfg, { providerId: id, model: modelId, baseUrl: cfg.providers[0].baseUrl, apiFormat: 'openai', apiKey: selectedKey })
  assert.ok(model)
  const requests = captureTransport(models, model)
  assert.equal((await models.completeSimple(model, context)).stopReason, 'stop')
  assert.equal(requests.length, 1)
  assert.ok(requests[0].options.apiKey === selectedKey, 'transport must use the selected host credential')
  const removed = config([provider(id)]), refreshed = runtimeFor(removed)
  assert.notEqual(refreshed, models)
  assert.equal(await refreshed.getAuth(refreshed.getModel(`app:${id}`, modelId)), undefined)
})

test('A05 host custom accounts ignore stale SDK OAuth records without attempting a refresh', async () => {
  const id = 'host-versus-oauth', selectedKey = key('host-over-oauth')
  await piCredentials.modify(`app:${id}`, async () => ({ type: 'oauth', access: key('oauth-access'), refresh: key('oauth-refresh'), expires: 0 }))
  const models = runtimeFor(config([provider(id, selectedKey)])), model = models.getModel(`app:${id}`, modelId)
  const requests = captureTransport(models, model)
  assert.equal((await models.completeSimple(model, context)).stopReason, 'stop')
  assert.ok(requests[0].options.apiKey === selectedKey)
  const missing = runtimeFor(config([provider(id)])), absentModel = missing.getModel(`app:${id}`, modelId)
  assert.equal(await missing.getAuth(absentModel), undefined)
})

test('A05 builtin credential identity survives ambient competition and unusable stored keys never use ambient auth', async () => {
  const previous = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = key('ambient-other-account')
  try {
    await piCredentials.modify('openai', async () => ({ type: 'api_key', key: key('builtin-selected') }))
    const models = runtimeFor(config([])), model = models.getProvider('openai').getModels()[0]
    const requests = captureTransport(models, model)
    assert.equal((await models.completeSimple(model, context)).stopReason, 'stop')
    assert.ok(requests[0].options.apiKey === key('builtin-selected'))
    await piCredentials.modify('openai', async () => ({ type: 'api_key', key: '' }))
    await assert.rejects(models.getAuth(model), /Credential store read failed/, 'unusable stored key owns the account; ambient key cannot replace it')
    assert.equal((await models.completeSimple(model, context)).stopReason, 'error')
    assert.equal(requests.length, 1)
  } finally {
    await piCredentials.delete('openai')
    if (previous === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = previous
  }
})

test('A05 explicit provider identity never resolves a neighboring account on the same endpoint', () => {
  const cfg = config([provider('left', key('left')), provider('right', key('right'))])
  const models = runtimeFor(cfg)
  const llm = { providerId: 'right', model: modelId, baseUrl: cfg.providers[1].baseUrl, apiFormat: 'openai', apiKey: key('right') }
  assert.equal(modelForLlm(models, cfg, llm).provider, 'app:right')
  assert.equal(modelForLlm(models, cfg, { ...llm, apiKey: key('left') }), null)
  assert.equal(modelForLlm(models, cfg, { ...llm, providerId: 'deleted-account' }), null)
})

test('A05 unavailable builtin selection cannot become an adhoc account', () => {
  assert.throws(() => runtimeForLlm({ providerId: 'builtin:openai', model: 'absent-isolated-model',
    baseUrl: 'http://127.0.0.1:9/v1', apiFormat: 'openai', apiKey: key('unrelated-adhoc') }), /未切换到其他账户/)
})

test('A05 adhoc missing credentials fail before dispatch while explicit keyless Ollama remains supported', async () => {
  for (const apiFormat of ['openai', 'ollama']) {
    const { models, model } = runtimeForLlm({ baseUrl: 'http://127.0.0.1:9/v1', model: modelId, apiFormat, apiKey: '' })
    const requests = captureTransport(models, model)
    const result = await models.completeSimple(model, context)
    assert.equal(result.stopReason, apiFormat === 'ollama' ? 'stop' : 'error')
    assert.equal(requests.length, apiFormat === 'ollama' ? 1 : 0)
  }
})
