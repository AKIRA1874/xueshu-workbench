import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import test from 'node:test'
import ts from 'typescript'
import { register, mock } from './helpers/ts-loader.mjs'
import { installFakeModel, until } from './helpers/fakeModel.mjs'

// Only configuration/model are substituted. Stream boundary, shared budgets,
// atomic snapshots and usage ledger execute against isolated temporary storage.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'batch-regression-'))
const data = path.join(root, 'data')
const oldEnv = Object.fromEntries(['APPDATA', 'LOCALAPPDATA', 'XUESHU_DATA_ROOT', 'XUESHU_DATA_DIR'].map((key) => [key, process.env[key]]))
Object.assign(process.env, { APPDATA: path.join(root, 'appdata'), LOCALAPPDATA: path.join(root, 'localappdata'), XUESHU_DATA_ROOT: data, XUESHU_DATA_DIR: data })
let networkRequests = 0
const originalFetch = globalThis.fetch
const denyNetwork = () => { networkRequests++; throw new Error('Batch tests forbid real network requests') }
globalThis.fetch = denyNetwork
register()
mock(`${path.sep}main${path.sep}config.ts`, `import { promises as fs } from 'node:fs'; export const dataDir = () => ${JSON.stringify(data)}; export const ensureDataDir = () => fs.mkdir(dataDir(), { recursive: true });`)
const fake = await installFakeModel()
const { DocumentJobs } = await import('../src/main/documentJobs.ts')
const { runBatch, BATCH_LIMITS } = await import('../src/pi/batch.ts')
const { openStream } = await import('../src/pi/stream.ts')
const originalStream = fake.stream
const ledgerPath = path.join(data, 'pi', 'costs.jsonl')
let counter = 0
const config = (patch = {}) => ({
  llm: { providerId: 'fixture-provider', model: 'fixture-model', baseUrl: 'http://127.0.0.1:9', apiKey: 'fake-secret', maxTokens: 20, temperature: 0, pricing: { currency: 'CNY', inputPerMillion: 1000, outputPerMillion: 1000 } },
  runtime: { maxTurns: 32, tokenBudget: 10000 }, ...patch
})
function fixture(policy, Jobs = DocumentJobs) {
  const batchId = `batch-${++counter}`, dir = path.join(root, batchId)
  const jobs = new Jobs(dir, undefined, policy)
  return { batchId, dir, jobs, options: { batchId, documentJobs: jobs } }
}
function reset(steps) { fake.requests.length = 0; fake.responder = null; fake.queue = steps; fake.stream = originalStream }
async function ledger() {
  try { return (await fs.readFile(ledgerPath, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse) }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
}
async function evidence(h) {
  return (await h.jobs.list({ type: 'doc', id: `batch:${h.batchId}` }))[0]
}
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done }); return { promise, resolve } }
async function documentRequest(cfg, signal) {
  for await (const event of openStream({ cfg: cfg.llm, task: 'batch-shared-document-control', messages: [{ role: 'user', content: 'x' }], maxTokens: 20, signal })) {
    if (event.type === 'error') throw new Error(event.error.errorMessage)
    if (event.type === 'done') break
  }
}

const runtimeSource = await fs.readFile(new URL('../src/main/runtimeIpc.ts', import.meta.url), 'utf8')
const runtimeAst = ts.createSourceFile('runtimeIpc.ts', runtimeSource, ts.ScriptTarget.Latest, true)
const runtimeCode = ts.transpileModule(runtimeAst.statements.filter((node) => !ts.isImportDeclaration(node)).map((node) => node.getText(runtimeAst)).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText
function ipcFixture(h, override = {}) {
  const handlers = new Map()
  const state = { exports: {}, AbortController, Promise, Map, randomUUID: () => `ipc-${++counter}`, runBatch, loadConfig: async () => config(), ...override }
  vm.createContext(state)
  vm.runInContext(runtimeCode, state)
  const lifecycle = state.exports.registerRuntimeIpc({ ipc: { handle: (channel, handler) => handlers.set(channel, handler) }, log() {}, documentJobs: h?.jobs })
  return { lifecycle, state, call: (channel, payload, owner = 1) => handlers.get(channel)({ sender: { id: owner } }, payload) }
}

test.after(async () => {
  assert.equal(networkRequests, 0, 'all tests must make zero real model/network requests')
  globalThis.fetch = originalFetch
  for (const [key, value] of Object.entries(oldEnv)) if (value === undefined) delete process.env[key]; else process.env[key] = value
  await fs.rm(root, { recursive: true, force: true })
})

test('F03/H04 batch uses only fixed openStream calls; unused continuation/Agent loop is removed', async () => {
  const source = await fs.readFile(new URL('../src/pi/batch.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /runAgentLoop|runAgentLoopContinue|pi-agent-core|streamSimple|runBatchContinue/)
  assert.match(source, /openStream\(/)
  assert.match(source, /jobs\.begin\(/)
  assert.match(source, /jobs\.run\(/)
})

test('legacy three-argument batch keeps trimmed prompts, blank skipping and array result shape', async () => {
  reset([{ text: ' first ' }, { text: 'second' }])
  const results = await runBatch(config(), [' one ', ' ', 'two'], 'legacy system')
  assert.deepEqual(results, [{ prompt: 'one', text: 'first' }, { prompt: 'two', text: 'second' }])
  assert.equal(fake.requests.length, 2)
  assert.ok(fake.requests.every((row) => row.messages[0]?.role === 'system' && row.messages[0].content === 'legacy system'))
  assert.ok(fake.requests.every((row) => row.messages.filter((message) => message.role === 'user').length === 1))
  assert.deepEqual(fake.requests.map((row) => row.prompt), ['one', 'two'])
  const rows = (await ledger()).filter((row) => row.task === 'batch')
  assert.equal(rows.length, 2)
  assert.equal(new Set(rows.map((row) => row.requestId)).size, 2)
  assert.ok(rows.every((row) => row.taskRunId.startsWith('batch:') && row.documentJobId === row.taskRunId && row.input === 120 && row.output === 40))
  assert.ok(rows.every((row) => !('apiKey' in row) && !('prompt' in row)))
})

test('batch persists actual/cache usage exactly once and completes the owned job', async () => {
  reset([{ text: 'answer', usage: { input: 30, output: 20, cacheRead: 40, cacheWrite: 10 } }])
  const h = fixture()
  assert.deepEqual(await runBatch(config(), ['question'], undefined, h.options), [{ prompt: 'question', text: 'answer' }])
  const job = await evidence(h)
  assert.equal(job.status, 'done')
  assert.equal(job.taskRunId, `batch:${h.batchId}`)
  assert.deepEqual(job.budget.usage, { requests: 1, input: 30, output: 20, cacheRead: 40, cacheWrite: 10, estimatedTokens: 0, cost: 0.1, estimatedCost: 0 })
  const rows = (await ledger()).filter((row) => row.documentJobId === job.jobId)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].cost, 0.1)
  assert.equal(rows[0].estimated, false)
  assert.equal(rows[0].incomplete, undefined)
  const disk = JSON.parse(await fs.readFile(path.join(h.dir, 'snapshots.json'), 'utf8'))[0]
  assert.deepEqual(disk, job)
})

test('batch clamps output tokens, disables warming and applies bounded request count before send', async () => {
  reset([{ text: 'one' }, { text: 'two' }, { text: 'must not send' }])
  const h = fixture(), seen = []
  fake.stream = (model, context, options) => { seen.push(options); return originalStream(model, context, options) }
  const cfg = config(); cfg.llm.maxTokens = 1e9; cfg.runtime.maxTurns = 2; cfg.runtime.tokenBudget = 1e7
  const results = await runBatch(cfg, ['a', 'b', 'c', 'd'], undefined, h.options)
  assert.equal(fake.requests.length, 2)
  assert.equal(results.length, 4)
  assert.equal(results.filter((row) => row.error).length, 2)
  assert.match(results[2].error, /次数预算/)
  assert.ok(seen.every((options) => options.maxTokens === BATCH_LIMITS.outputTokens))
  assert.equal((await evidence(h)).budget.usage.requests, 2)
})

test('batch validates size, strings, identity and explicit missing shared authority with zero dispatch', async () => {
  reset([])
  const h = fixture()
  for (const [prompts, system, options] of [
    [Array(33).fill('x'), undefined, h.options], [[7], undefined, h.options], [['x'.repeat(100001)], undefined, h.options],
    [['x'], 's'.repeat(100001), h.options], [['x'], undefined, { ...h.options, batchId: '../bad' }],
    [['x'], undefined, { ...h.options, batchId: 7 }], [['x'], undefined, {}]
  ]) await assert.rejects(runBatch(config(), prompts, system, options), /最多|无效|超过|归属/)
  assert.deepEqual(await runBatch(config(), [' ', '\n'], undefined, h.options), [])
  assert.equal(fake.requests.length, 0)
})

test('fixed batch rejects tool requests without invoking tools or a follow-up loop', async () => {
  reset([{ toolCalls: [{ name: 'shell', args: { command: 'forbidden' } }], stopReason: 'toolUse' }])
  const h = fixture(), result = await runBatch(config(), ['use tools'], undefined, h.options)
  assert.match(result[0].error, /不支持工具/)
  assert.equal(fake.requests.length, 1)
  assert.equal((await evidence(h)).status, 'failed')
  assert.equal((await ledger()).filter((row) => row.documentJobId === `batch:${h.batchId}`).length, 1)
})

test('provider failure is not success or fabricated free usage and prevents subsequent dispatch', async () => {
  reset([{ error: 'upstream unavailable' }, { text: 'must not send' }])
  const h = fixture(), result = await runBatch(config(), ['a', 'b'], undefined, h.options)
  assert.match(result[0].error, /upstream unavailable/)
  assert.ok(result.every((row) => row.error && !('usage' in row)))
  assert.equal(fake.requests.length, 1)
  const [row] = (await ledger()).filter((entry) => entry.documentJobId === `batch:${h.batchId}`)
  assert.equal(row.incomplete, true)
  assert.equal(row.input, 120)
  assert.equal(row.cost, 0.16)
  assert.equal((await evidence(h)).status, 'failed')
})

test('zero usage remains an explicit unknown with conservative token/cost reservation', async () => {
  reset([{ text: 'unverified', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }, { text: 'must not send' }])
  const h = fixture(), result = await runBatch(config(), ['a', 'b'], undefined, h.options)
  assert.match(result[0].error, /费用未知/)
  assert.equal(fake.requests.length, 1)
  const job = await evidence(h)
  assert.equal(job.status, 'failed')
  assert.ok(job.budget.usage.estimatedTokens > 0)
  assert.ok(job.budget.usage.estimatedCost > 0)
  assert.equal(job.budget.usage.requests, 1)
  const [row] = (await ledger()).filter((entry) => entry.documentJobId === job.jobId)
  assert.equal(row.estimated, true)
  assert.ok(result.every((item) => item.error))
})

test('missing usage and unexpectedly closed streams retain incomplete evidence and stop', async () => {
  for (const mode of ['missing', 'closed']) {
    reset([{ text: 'partial' }, { text: 'must not send' }])
    fake.stream = (model, context, options) => {
      const source = originalStream(model, context, options)
      return (async function* () {
        for await (const event of source) {
          if (event.type === 'done') {
            if (mode === 'closed') return
            yield { ...event, message: { ...event.message, usage: undefined } }
          } else yield event
        }
      })()
    }
    const h = fixture(), result = await runBatch(config(), ['a', 'b'], undefined, h.options)
    assert.ok(result.every((item) => item.error))
    assert.equal(fake.requests.length, 1)
    const [row] = (await ledger()).filter((entry) => entry.documentJobId === `batch:${h.batchId}`)
    assert.equal(row.estimated, true)
    // Existing openStream marks terminal missing usage as estimated; premature closure
    // additionally sets incomplete. Neither is provider-reported free usage.
    assert.equal(row.incomplete, mode === 'closed' ? true : undefined)
    assert.ok((await evidence(h)).budget.usage.estimatedTokens > 0)
  }
})

test('cancel active batch aborts the provider, marks unsent items and drains durable finalization', async () => {
  reset([{ chunks: ['late answer'], delayMs: 60 }, { text: 'must not send' }])
  const h = fixture(), controller = new AbortController()
  const pending = runBatch(config(), ['a', 'b'], undefined, { ...h.options, signal: controller.signal })
  await until(() => fake.requests.length === 1)
  controller.abort('user')
  const result = await pending
  assert.ok(result.every((item) => /取消/.test(item.error)))
  assert.equal(fake.requests.length, 1)
  assert.equal((await evidence(h)).status, 'cancelled')
  const [row] = (await ledger()).filter((entry) => entry.documentJobId === `batch:${h.batchId}`)
  assert.equal(row.incomplete, true)
  assert.equal(row.input, 120)
})

test('pre-cancelled batch has no job, reservation, ledger entry or provider call', async () => {
  reset([])
  const h = fixture(), controller = new AbortController()
  controller.abort('user')
  await assert.rejects(runBatch(config(), ['a'], undefined, { ...h.options, signal: controller.signal }))
  assert.equal(await evidence(h), undefined)
  assert.equal(fake.requests.length, 0)
  assert.equal((await ledger()).filter((entry) => entry.documentJobId === `batch:${h.batchId}`).length, 0)
})

test('batch admission is bounded globally and duplicate running/durable IDs cannot replay', async () => {
  reset([{ chunks: ['a'], delayMs: 80 }, { chunks: ['b'], delayMs: 80 }])
  const a = fixture(), b = fixture(), c = fixture()
  const first = runBatch(config(), ['a'], undefined, a.options)
  const second = runBatch(config(), ['b'], undefined, b.options)
  try {
    await assert.rejects(runBatch(config(), ['duplicate'], undefined, a.options), /已在运行/)
    await assert.rejects(runBatch(config(), ['c'], undefined, c.options), /并发上限/)
  } finally { await Promise.all([first, second]) }
  await assert.rejects(runBatch(config(), ['replay'], undefined, a.options), /ID 已使用/)
  const reopened = new DocumentJobs(a.dir)
  await assert.rejects(runBatch(config(), ['restart replay'], undefined, { ...a.options, documentJobs: reopened }), /ID 已使用/)
  assert.equal(fake.requests.length, 2)
})

test('batch shares in-flight token reservations with an overlapping real document job', async () => {
  reset([{ text: 'document' }, { text: 'must not send' }])
  const h = fixture({ tokenBudget: 70 }), controller = new AbortController(), gate = deferred()
  fake.stream = (model, context, options) => { const source = originalStream(model, context, options); return (async function* () { await gate.promise; yield* source })() }
  await h.jobs.begin({ jobId: 'document', type: 'paper', id: 'paper' }, controller)
  const doc = h.jobs.run('document', 'document-task', config().llm, { tokenBudget: 70, maxRequests: 2 }, () => documentRequest(config(), controller.signal))
  try {
    await until(() => fake.requests.length === 1)
    const result = await runBatch(config(), ['b'], undefined, h.options)
    assert.match(result[0].error, /共享 token 预算/)
    assert.equal(fake.requests.length, 1)
    const batch = await evidence(h), [document] = await h.jobs.list({ type: 'paper', id: 'paper' })
    assert.equal(batch.budget.groupId, document.budget.groupId)
    assert.equal(batch.budget.usage.requests, 0)
  } finally { gate.resolve(); await doc; await h.jobs.finish('document', 'done') }
})

test('batch shares monetary cap and refuses cap without same-currency pricing', async () => {
  for (const missingPricing of [false, true]) {
    reset([{ text: 'document', usage: { input: 60, output: 40 } }, { text: 'must not send' }])
    const h = fixture({ costBudget: 0.1, currency: 'CNY' }), controller = new AbortController()
    await h.jobs.begin({ jobId: 'document', type: 'paper', id: 'paper' }, controller)
    try {
      await h.jobs.run('document', 'document-task', config().llm, { maxRequests: 1 }, () => documentRequest(config(), controller.signal))
      const cfg = config(); if (missingPricing) cfg.llm.pricing = undefined
      const result = await runBatch(cfg, ['b'], undefined, h.options)
      assert.match(result[0].error, missingPricing ? /同币种有效价格/ : /共享费用预算/)
      assert.equal(fake.requests.length, 1)
      assert.equal((await evidence(h)).budget.usage.requests, 0)
    } finally { await h.jobs.finish('document', 'done') }
  }
})

test('batch cannot exceed the document authority concurrency with other document jobs', async () => {
  reset([])
  const h = fixture()
  await h.jobs.begin({ jobId: 'doc-a', type: 'doc', id: 'a' }, new AbortController())
  await h.jobs.begin({ jobId: 'doc-b', type: 'paper', id: 'b' }, new AbortController())
  try { await assert.rejects(runBatch(config(), ['x'], undefined, h.options), /并发上限/); assert.equal(fake.requests.length, 0) }
  finally { await h.jobs.finish('doc-a', 'done'); await h.jobs.finish('doc-b', 'done') }
})

test('durable reservation failure blocks dispatch and settlement failure stops later items', async () => {
  for (const failAt of [1, 2, 3, 4]) {
    reset([{ text: 'first' }, { text: 'must not send' }])
    class FaultJobs extends DocumentJobs {
      flushes = 0
      async flush() { if (++this.flushes === failAt) throw new Error('injected snapshot failure'); return super.flush() }
    }
    const h = fixture(undefined, FaultJobs)
    if (failAt <= 2) await assert.rejects(runBatch(config(), ['a', 'b'], undefined, h.options), /injected snapshot/)
    else {
      const result = await runBatch(config(), ['a', 'b'], undefined, h.options)
      assert.ok(result.every((item) => item.error))
      assert.match(result[0].error, /预算|持久化/)
    }
    assert.equal(fake.requests.length, failAt === 4 ? 1 : 0)
    if (failAt !== 1) assert.equal((await evidence(h)).status, 'failed')
  }
})

test('strict ledger failure stops the batch after one real stream and never fabricates settlement success', async () => {
  reset([{ text: 'first' }, { text: 'must not send' }])
  const backup = await fs.readFile(ledgerPath, 'utf8'), h = fixture()
  await fs.writeFile(ledgerPath, '{corrupted-ledger}\n')
  try {
    const result = await runBatch(config(), ['a', 'b'], undefined, h.options)
    assert.ok(result.every((item) => item.error))
    assert.match(result[0].error, /持久化失败/)
    assert.equal(fake.requests.length, 1)
    assert.equal((await evidence(h)).status, 'failed')
    assert.equal(await fs.readFile(ledgerPath, 'utf8'), '{corrupted-ledger}\n')
  } finally { await fs.writeFile(ledgerPath, backup) }
})

test('public batch IPC preserves old coercion/array return and injects shared budget identity', async () => {
  reset([{ text: 'number' }, { text: 'null' }])
  const h = fixture(), ipc = ipcFixture(h)
  const result = await ipc.call('batch:run', { prompts: [7, null], systemPrompt: 'system', batchId: h.batchId })
  assert.deepEqual(result, [{ prompt: '7', text: 'number' }, { prompt: 'null', text: 'null' }])
  assert.ok(fake.requests.every((request) => request.messages[0]?.role === 'system' && request.messages[0].content === 'system'))
  assert.equal((await evidence(h)).status, 'done')
  assert.equal(ipc.call('batch:cancel', { batchId: h.batchId }), false)
  await ipc.lifecycle.shutdown()
})

test('public batch IPC rejects invalid/oversized input before configuration or model access', async () => {
  reset([])
  let configReads = 0
  const ipc = ipcFixture(fixture(), { loadConfig: async () => { configReads++; return config() } })
  for (const payload of [undefined, {}, { prompts: Array(33).fill('x') }, { prompts: ['x'.repeat(100001)] }, { prompts: ['x'], systemPrompt: 9 }, { prompts: ['x'], batchId: '../bad' }]) {
    assert.throws(() => ipc.call('batch:run', payload), /最多|无效|超过/)
  }
  assert.equal(configReads, 0)
  assert.equal(fake.requests.length, 0)
  assert.equal(ipc.call('batch:cancel', undefined), false)
  await ipc.lifecycle.shutdown()
})

test('public batch IPC without the shared authority fails closed', async () => {
  reset([])
  const ipc = ipcFixture()
  await assert.rejects(ipc.call('batch:run', { prompts: ['x'] }), /共享预算归属缺失/)
  assert.equal(fake.requests.length, 0)
  await ipc.lifecycle.shutdown()
})

test('IPC reserves ID before config I/O; owner cancellation and duplicate/concurrency admission are enforced', async () => {
  reset([])
  const gate = deferred(), ipc = ipcFixture(fixture(), { loadConfig: async () => { await gate.promise; return config() } })
  const first = ipc.call('batch:run', { prompts: ['x'], batchId: 'first' })
  const second = ipc.call('batch:run', { prompts: ['x'], batchId: 'second' })
  const settled = Promise.allSettled([first, second])
  assert.throws(() => ipc.call('batch:run', { prompts: ['x'], batchId: 'first' }), /已在运行/)
  assert.throws(() => ipc.call('batch:run', { prompts: ['x'], batchId: 'third' }), /并发上限/)
  assert.equal(ipc.call('batch:cancel', { batchId: 'first' }, 2), false)
  assert.equal(ipc.call('batch:cancel', { batchId: 'first' }), true)
  assert.equal(ipc.call('batch:cancel', { batchId: 'second' }), true)
  gate.resolve()
  assert.ok((await settled).every((entry) => entry.status === 'rejected'))
  assert.equal(fake.requests.length, 0)
  await ipc.lifecycle.shutdown()
})

test('IPC owner cancellation aborts only its identified batch while another batch succeeds', async () => {
  reset([{ chunks: ['one'], delayMs: 80 }, { chunks: ['two'], delayMs: 80 }])
  const h = fixture(), ipc = ipcFixture(h)
  const first = ipc.call('batch:run', { prompts: ['a', 'unsent'], batchId: h.batchId }, 1)
  const otherId = 'other-owner'
  const second = ipc.call('batch:run', { prompts: ['b'], batchId: otherId }, 2)
  await until(() => fake.requests.length === 2)
  assert.equal(ipc.call('batch:cancel', { batchId: h.batchId }, 2), false)
  assert.equal(ipc.call('batch:cancel', { batchId: h.batchId }, 1), true)
  const [a, b] = await Promise.all([first, second])
  assert.ok(a.every((item) => /取消/.test(item.error)))
  assert.equal(b[0].error, undefined)
  assert.equal(fake.requests.length, 2)
  assert.equal((await evidence(h)).status, 'cancelled')
  assert.equal((await h.jobs.list({ type: 'doc', id: `batch:${otherId}` }))[0].status, 'done')
  await ipc.lifecycle.shutdown()
})

test('runtime shutdown rejects new batches, cancels active streams and awaits durable accounting', async () => {
  reset([{ chunks: ['late'], delayMs: 80 }, { text: 'must not send' }])
  const h = fixture(), ipc = ipcFixture(h)
  const pending = ipc.call('batch:run', { prompts: ['a', 'b'], batchId: h.batchId })
  await until(() => fake.requests.length === 1)
  await ipc.lifecycle.shutdown()
  assert.ok((await pending).every((item) => /取消/.test(item.error)))
  assert.throws(() => ipc.call('batch:run', { prompts: ['new'] }), /正在关闭/)
  const rows = JSON.parse(await fs.readFile(path.join(h.dir, 'snapshots.json'), 'utf8'))
  assert.equal(rows[0].status, 'cancelled')
  assert.equal(rows[0].budget.usage.requests, 1)
  assert.equal((await ledger()).filter((row) => row.documentJobId === `batch:${h.batchId}`).length, 1)
  assert.equal(fake.requests.length, 1)
  await ipc.lifecycle.shutdown()
})

test('runtime shutdown owns config-preflight work and does not return before it drains', async () => {
  reset([])
  const gate = deferred(), entered = deferred(), h = fixture()
  const ipc = ipcFixture(h, { loadConfig: async () => { entered.resolve(); await gate.promise; return config() } })
  const pending = ipc.call('batch:run', { prompts: ['a'], batchId: h.batchId })
  const result = Promise.allSettled([pending])
  await entered.promise
  let drained = false
  const shutdown = ipc.lifecycle.shutdown().then(() => { drained = true })
  await Promise.resolve()
  assert.equal(drained, false)
  assert.throws(() => ipc.call('batch:run', { prompts: ['new'] }), /正在关闭/)
  gate.resolve()
  await shutdown
  assert.equal((await result)[0].status, 'rejected')
  assert.equal(await evidence(h), undefined)
  assert.equal(fake.requests.length, 0)
})

test('the actual batch deadline aborts its stream, persists failed status and prevents subsequent dispatch', async (t) => {
  reset([{ chunks: ['late'], delayMs: 800000 }, { text: 'must not send' }])
  const h = fixture(), entered = deferred()
  fake.stream = (model, context, options) => { const source = originalStream(model, context, options); entered.resolve(); return source }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = runBatch(config(), ['a', 'b'], undefined, h.options)
  try {
    await entered.promise
    t.mock.timers.tick(BATCH_LIMITS.timeoutMs)
    const result = await pending
    assert.ok(result.every((item) => /超时/.test(item.error)))
    assert.equal((await evidence(h)).status, 'failed')
    assert.equal(fake.requests.length, 1)
    assert.equal((await ledger()).filter((row) => row.documentJobId === `batch:${h.batchId}`).length, 1)
  } finally { t.mock.timers.reset() }
})

test('a provider late completion after cancellation cannot publish batch success or launch the next item', async () => {
  reset([{ text: 'late completion' }, { text: 'must not send' }])
  const h = fixture(), entered = deferred(), gate = deferred(), controller = new AbortController()
  fake.stream = (model, context, options) => {
    const source = originalStream(model, context, options)
    entered.resolve()
    return (async function* () { await gate.promise; yield* source })()
  }
  const pending = runBatch(config(), ['a', 'b'], undefined, { ...h.options, signal: controller.signal })
  await entered.promise
  controller.abort('user')
  gate.resolve()
  const result = await pending
  assert.ok(result.every((item) => /取消/.test(item.error)))
  assert.equal((await evidence(h)).status, 'cancelled')
  assert.equal(fake.requests.length, 1)
})

test('system instructions are included in the durable token reservation before provider dispatch', async () => {
  reset([])
  const h = fixture({ tokenBudget: 100 })
  const result = await runBatch(config(), ['x'], 's'.repeat(300), h.options)
  assert.match(result[0].error, /共享 token 预算/)
  assert.equal(fake.requests.length, 0)
  assert.equal((await evidence(h)).budget.usage.requests, 0)
})

test('restart recovers an interrupted batch reservation without replaying its identity', async () => {
  reset([])
  const h = fixture()
  await h.jobs.begin({ jobId: `batch:${h.batchId}`, type: 'doc', id: `batch:${h.batchId}` }, new AbortController())
  await h.jobs.run(`batch:${h.batchId}`, `batch:${h.batchId}`, config().llm, { maxRequests: 1, tokenBudget: 1000 }, async () => {
    // Simulate a crash after durable acquire, before provider settlement.
    await h.jobs.acquire(`batch:${h.batchId}`, { cfg: config().llm, messages: [{ role: 'user', content: 'x' }], maxTokens: 20 })
  })
  const reopened = new DocumentJobs(h.dir)
  await assert.rejects(runBatch(config(), ['must not replay'], undefined, { ...h.options, documentJobs: reopened }), /ID 已使用/)
  const [job] = await reopened.list({ type: 'doc', id: `batch:${h.batchId}` })
  assert.equal(job.status, 'interrupted')
  assert.equal(job.budget.usage.requests, 1)
  assert.ok(job.budget.usage.estimatedTokens > 0)
  assert.equal(fake.requests.length, 0)
})

test('malformed numeric configuration remains bounded instead of disabling request limits', async () => {
  reset([{ text: 'first' }, { text: 'must not send' }])
  const h = fixture(), cfg = config(), seen = []
  cfg.llm.maxTokens = 0.5; cfg.runtime.maxTurns = 0.5
  fake.stream = (model, context, options) => { seen.push(options); return originalStream(model, context, options) }
  const result = await runBatch(cfg, ['a', 'b'], undefined, h.options)
  assert.equal(fake.requests.length, 1)
  assert.equal(seen[0].maxTokens, 1)
  assert.match(result[1].error, /次数预算/)
})

test('document composition returns the same injected authority for runtime sharing', async () => {
  const source = await fs.readFile(new URL('../src/main/documentIpc.ts', import.meta.url), 'utf8')
  const ast = ts.createSourceFile('documentIpc.ts', source, ts.ScriptTarget.Latest, true)
  const compiled = ts.transpileModule(ast.statements.filter((node) => !ts.isImportDeclaration(node)).map((node) => node.getText(ast)).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const h = fixture(), seen = [], context = { exports: {}, registerPaperIpc: (deps) => seen.push(deps.documentJobs), registerTranslationIpc: (deps) => seen.push(deps.documentJobs) }
  vm.createContext(context); vm.runInContext(compiled, context)
  const returned = context.exports.registerDocumentIpc({ documentJobs: h.jobs, ipc: { handle() {} } })
  assert.equal(returned, h.jobs)
  assert.deepEqual(seen, [h.jobs, h.jobs])
})
