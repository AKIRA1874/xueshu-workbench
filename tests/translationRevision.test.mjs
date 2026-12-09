import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installFakeModel, until } from './helpers/fakeModel.mjs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-translation-revision-'))
process.env.XUESHU_DATA_ROOT = path.join(tmp, 'data')
process.env.XUESHU_DATA_DIR = path.join(tmp, 'data')
const fake = await installFakeModel()
const { DEFAULT_CONFIG } = await import('../src/main/config.ts')
const { translateSegments, translateOne, suggestGlossary } = await import('../src/engine/translate.ts')
const originalFetch = globalThis.fetch
globalThis.fetch = () => { throw new Error('Translation revision tests forbid network access') }
const cfg = { ...DEFAULT_CONFIG.llm, apiKey: 'test-revision-key', model: 'revision-model-a', baseUrl: 'http://127.0.0.1:9/v1' }
let serial = 0
fake.responder = () => ({ text: `这是保持段落对应关系的规范中文译文，第${++serial}版。` })
const run = (extra = {}, model = cfg) => translateSegments(model, {
  segments: ['This paragraph describes a reproducible experiment with aligned translation.'],
  target: '中文', style: 'academic', glossary: [], ...extra
}, new AbortController().signal, {}, 1)

after(async () => { globalThis.fetch = originalFetch; await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })

test('C-01 显式重译真实调用模型，刷新缓存；普通重复翻译仍命中缓存', async () => {
  const first = await run()
  const made = fake.requests.length
  assert.deepEqual(await run(), first)
  assert.equal(fake.requests.length, made)
  const second = await run({ bypassCache: true })
  assert.equal(fake.requests.length, made + 1, '重译必须产生一次新的模型请求')
  assert.notDeepEqual(second, first)
  assert.deepEqual(await run(), second, '普通翻译复用的是重译后的新版')
  assert.equal(fake.requests.length, made + 1)
  const disk = JSON.parse(await fs.readFile(path.join(process.env.XUESHU_DATA_DIR, 'translate-cache.json'), 'utf8'))
  assert.ok(Object.values(disk).includes(second[0]))
  assert.ok(!JSON.stringify(disk).includes(cfg.apiKey || 'NEVER_INCLUDE_AN_EMPTY_KEY'))
})

test('C-01 模型、供应商端点、参考译文变化均使缓存失效，参考实际进入提示词', async () => {
  const before = fake.requests.length
  await run({}, { ...cfg, model: 'revision-model-b' })
  await run({}, { ...cfg, baseUrl: 'http://127.0.0.1:8/v1' })
  const result = await run({ refs: ['已定稿的术语参考甲'] })
  await run({ refs: ['已定稿的术语参考乙'] })
  assert.equal(fake.requests.length, before + 4)
  assert.ok(fake.requests.at(-1).prompt.includes('已定稿的术语参考乙'))
  const afterCalls = fake.requests.length
  assert.deepEqual(await run({ refs: ['已定稿的术语参考甲'] }), result)
  assert.equal(fake.requests.length, afterCalls)
})

test('C-01 结构化术语缓存键不会因等号、逗号分隔符碰撞而误命中', async () => {
  const before = fake.requests.length
  await run({ glossary: [{ src: 'a', dst: 'b,c=d' }] })
  await run({ glossary: [{ src: 'a', dst: 'b' }, { src: 'c', dst: 'd' }] })
  assert.equal(fake.requests.length, before + 2)
})

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

test('F-03 translation cancellation rejects partial output even when the provider reports done after abort', async (t) => {
  const original = fake.stream
  const controller = new AbortController()
  t.after(() => { fake.stream = original })
  fake.stream = () => (async function* () {
    yield { type: 'text_delta', delta: '尚未完成的译文' }
    yield { type: 'done', reason: 'stop', message: { usage: { input: 10, output: 5 } } }
  })()
  const segments = []
  await assert.rejects(translateSegments(cfg, {
    segments: ['A cancellable source paragraph.'], target: '中文', style: 'academic', glossary: [], bypassCache: true
  }, controller.signal, {
    onDelta: () => controller.abort('user'),
    onSegment: (_index, text) => segments.push(text)
  }, 1), /取消|abort/i)
  assert.deepEqual(segments, [], 'aborted text must not become a finalized segment or cache entry')
})

test('F-03 a translation stream ending without done cannot return a partial success', async (t) => {
  const original = fake.stream
  t.after(() => { fake.stream = original })
  fake.stream = () => (async function* () { yield { type: 'text_delta', delta: '断流残稿' } })()
  await assert.rejects(translateOne(cfg, 'Incomplete source.', '中文', new AbortController().signal), /意外结束|终止/)
})

test('F-04 failed glossary chunks cancel and drain only their siblings before returning, preserving independent work', { timeout: 10000 }, async (t) => {
  const original = fake.stream, responder = fake.responder
  const start = deferred(), fail = deferred(), stopped = deferred(), draining = deferred(), drain = deferred()
  const signals = []
  let settled = false, pending
  fake.responder = null
  fake.queue = [{ error: 'fixture glossary failed' }, { text: '[]' }, { text: '独立翻译正常完成。' }]
  fake.stream = (model, context, options) => {
    const index = signals.length
    const source = original(model, context, options)
    signals.push(options.signal)
    if (index === 1) options.signal.addEventListener('abort', stopped.resolve, { once: true })
    return (async function* () {
      if (index === 0) await fail.promise
      if (index === 1) { start.resolve(); await stopped.promise }
      try { yield* source } finally { if (index === 1) { draining.resolve(); await drain.promise } }
    })()
  }
  t.after(async () => {
    fail.resolve(); stopped.resolve(); drain.resolve()
    await pending
    fake.stream = original; fake.responder = responder
  })
  pending = suggestGlossary(cfg, 'retrieval augmentation evidence. '.repeat(500), '中文', [], new AbortController().signal)
    .then((value) => ({ value }), (error) => ({ error })).finally(() => { settled = true })
  await start.promise
  fail.resolve()
  await until(() => signals[1].aborted || settled, { label: 'glossary sibling cancellation' })
  assert.equal(signals[1].aborted, true)
  await draining.promise
  assert.equal(settled, false, 'the caller must not return while an iterator cleanup is pending')
  assert.equal(await translateOne(cfg, 'Independent source.', '中文', new AbortController().signal), '独立翻译正常完成。')
  assert.equal(signals[2].aborted, false)
  drain.resolve()
  assert.match((await pending).error.message, /fixture glossary failed/)
  assert.equal(signals.length, 3, 'no queued third glossary chunk is dispatched after the failure')
})
