import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import test from 'node:test'
import ts from 'typescript'
import { register, mock } from './helpers/ts-loader.mjs'
import { installFakeModel, until } from './helpers/fakeModel.mjs'

// Only the model and host configuration are replaced. Jobs, task executions,
// atomic snapshots and translation revision checks run their real implementations.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'document-jobs-regression-'))
const oldEnv = Object.fromEntries(['APPDATA', 'LOCALAPPDATA', 'XUESHU_DATA_ROOT', 'XUESHU_DATA_DIR'].map((key) => [key, process.env[key]]))
Object.assign(process.env, { APPDATA: path.join(root, 'appdata'), LOCALAPPDATA: path.join(root, 'localappdata'), XUESHU_DATA_ROOT: path.join(root, 'data'), XUESHU_DATA_DIR: path.join(root, 'data') })
const originalFetch = globalThis.fetch
globalThis.fetch = () => { throw new Error('DocumentJobs tests forbid network requests') }
test.after(async () => {
  globalThis.fetch = originalFetch
  for (const [key, value] of Object.entries(oldEnv)) if (value === undefined) delete process.env[key]; else process.env[key] = value
  await fs.rm(root, { recursive: true, force: true })
})
register()
mock(`${path.sep}main${path.sep}config.ts`, `import { promises as fs } from 'node:fs'; export const dataDir = () => ${JSON.stringify(path.join(root, 'data'))}; export const ensureDataDir = () => fs.mkdir(dataDir(), {recursive:true});`)
mock(`${path.sep}main${path.sep}trash.ts`, `export const moveToTrash = () => { throw new Error('Unexpected trash access') }`)
const { DocumentJobs } = await import('../src/main/documentJobs.ts')
const fake = await installFakeModel()
const { openStream } = await import('../src/pi/stream.ts')
const { TaskRunStore } = await import('../src/main/taskStore.ts')
const documentTasks = await import('../src/main/documentTasks.ts')
const docs = await import('../src/main/translateDocs.ts')
const { splitSegments } = await import('../src/shared/segments.ts')
let counter = 0
const folder = () => path.join(root, `case-${++counter}`)
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done }); return { promise, resolve } }
const codes = Object.fromEntries(await Promise.all(['paperGeneration', 'translation'].map(async (name) => {
  const source = await fs.readFile(new URL(`../src/main/${name}Ipc.ts`, import.meta.url), 'utf8')
  const ast = ts.createSourceFile(`${name}.ts`, source, ts.ScriptTarget.Latest, true)
  const text = ast.statements.filter((node) => !ts.isImportDeclaration(node)).map((node) => node.getText(ast)).join('\n')
  return [name, ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText]
})))

function ipcFixture(name, overrides = {}) {
  const dir = folder(), events = [], taskEvents = [], handlers = new Map()
  const store = new TaskRunStore(path.join(dir, 'tasks'))
  const jobs = new DocumentJobs(path.join(dir, 'documents'), (job) => events.push(structuredClone(job)))
  const state = {
    exports: {}, AbortController, AbortSignal, setTimeout, clearTimeout, structuredClone,
    ...documentTasks, ...docs, splitSegments,
    randomUUID: () => `fixture-${++counter}`,
    taskStore: () => store, jobStart: () => () => {},
    loadConfig: async () => ({ defaults: { paper: {}, translate: {} }, translateConcurrency: 2 }),
    llmFor: () => ({}), registerTranslationImportIpc() {},
    ...overrides
  }
  vm.createContext(state)
  vm.runInContext(codes[name], state)
  state.exports[`register${name[0].toUpperCase()}${name.slice(1)}Ipc`]({
    ipc: { handle: (channel, handler) => { assert.ok(!handlers.has(channel)); handlers.set(channel, handler) } },
    documentJobs: jobs, send: (channel, value) => { if (channel === 'tasks:changed') taskEvents.push(structuredClone(value)) }, log() {}, dialog: {}, getMainWindow: () => null, documentsDir: () => dir
  })
  return { dir, jobs, events, taskEvents, state, store, call: (channel, req) => handlers.get(channel)(null, req) }
}

const paper = () => ({ id: 'paper', rev: 4, title: 'Fixture', lang: 'zh', sections: [{ id: 's', title: 'Methods', content: 'Original.' }] })
const paperReq = () => ({ doc: paper(), sectionId: 's' })
const docReq = (doc, jobId = `job-${++counter}`) => ({ docId: doc.id, text: doc.text, target: '中文', style: 'academic', jobId })

test('E-03 real DocumentJobs enforces shared concurrency, per-document exclusion and isolated cancellation', async () => {
  const dir = folder(), events = []
  const jobs = new DocumentJobs(dir, (job) => events.push(job))
  const a = new AbortController(), b = new AbortController()
  await jobs.begin({ jobId: 'a', type: 'paper', id: 'same', text: 'a' }, a)
  await assert.rejects(jobs.begin({ jobId: 'same-target', type: 'paper', id: 'same' }, new AbortController()), /已有后台任务/)
  await jobs.begin({ jobId: 'b', type: 'doc', id: 'same', segments: ['b'] }, b)
  await assert.rejects(jobs.begin({ jobId: 'third', type: 'doc', id: 'third' }, new AbortController()), /并发上限/)
  assert.equal(jobs.cancel('missing'), false)
  assert.equal(jobs.cancel('a'), true)
  assert.equal(a.signal.aborted, true)
  assert.equal(b.signal.aborted, false)
  jobs.patch('a', { text: 'late cancelled output' })
  jobs.patch('b', { segments: ['translated'] })
  await jobs.finish('a', 'done')
  await jobs.finish('b', 'done', { savedRev: 5 })
  const [cancelled] = await jobs.list({ type: 'paper', id: 'same' })
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.text, 'a')
  const [done] = await jobs.list({ type: 'doc', id: 'same' })
  assert.equal(done.status, 'done')
  assert.deepEqual(done.segments, ['translated'])
  done.segments[0] = 'external mutation'
  assert.deepEqual((await jobs.list({ type: 'doc', id: 'same' }))[0].segments, ['translated'])
  assert.ok(events.every((job) => job.seq > 0))
  for (const id of ['a', 'b']) {
    const seqs = events.filter((job) => job.jobId === id).map((job) => job.seq)
    assert.deepEqual(seqs, [...new Set(seqs)].sort((a, b) => a - b), 'every observed transition advances its own sequence')
  }
  await assert.rejects(jobs.begin({ jobId: 'a', type: 'doc', id: 'other' }, new AbortController()), /不能重跑/)
})

test('E-03 restart persists interrupted snapshots once and cannot replay a completed or interrupted ID', async () => {
  const dir = folder(), original = new DocumentJobs(dir)
  await original.begin({ jobId: 'running', type: 'doc', id: 'doc', segments: ['partial'], baselineSegments: ['old'] }, new AbortController())
  original.patch('running', { segments: ['longer partial'] })
  await original.flush()
  let notifications = 0
  const recovered = new DocumentJobs(dir, () => notifications++)
  const [row] = await recovered.list({ type: 'doc', id: 'doc' })
  assert.equal(row.status, 'interrupted')
  assert.equal(row.seq, 3)
  assert.deepEqual(row.segments, ['longer partial'])
  assert.match(row.error, /未自动重跑模型、工具或审批/)
  assert.equal(notifications, 0)
  assert.equal(recovered.cancel('running'), false)
  await assert.rejects(recovered.begin({ jobId: 'running', type: 'doc', id: 'doc' }, new AbortController()), /不能重跑/)
  const second = new DocumentJobs(dir)
  assert.equal((await second.list({ type: 'doc', id: 'doc' }))[0].seq, row.seq)
})

test('E-03 timeout remains failed; snapshot write failure is observable and later writes can recover', async () => {
  const dir = folder(), events = [], jobs = new DocumentJobs(dir, (job) => events.push(job))
  const controller = new AbortController()
  await jobs.begin({ jobId: 'timeout', type: 'paper', id: 'p' }, controller)
  controller.abort('timeout')
  await jobs.finish('timeout', 'failed', { error: 'timed out' })
  assert.equal((await jobs.list({ type: 'paper', id: 'p' }))[0].status, 'failed')
  await jobs.begin({ jobId: 'disk', type: 'doc', id: 'd' }, new AbortController())
  await fs.rm(dir, { recursive: true, force: true })
  await fs.writeFile(dir, 'not a directory')
  await assert.rejects(jobs.finish('disk', 'done'), /ENOTDIR|EEXIST/)
  assert.equal(events.at(-1).status, 'failed')
  assert.match(events.at(-1).error, /快照保存失败/)
  await fs.rm(dir)
  await jobs.flush()
  const reopened = new DocumentJobs(dir)
  assert.equal((await reopened.list({ type: 'doc', id: 'd' }))[0].status, 'failed')
  await jobs.begin({ jobId: 'recovered', type: 'doc', id: 'new' }, new AbortController())
  await jobs.finish('recovered', 'done')
})

test('E-03 paper IPC save errors and prefix-shaped edits fail visibly without overwriting content', async () => {
  for (const failure of ['disk', 'edited-prefix', 'deleted', 'old-rev']) {
    const current = paper(), writes = []
    if (failure === 'edited-prefix') current.sections[0].content = 'Generated'
    const h = ipcFixture('paperGeneration', {
      writeSection: async (_llm, _req, _signal, delta) => { delta('Generated content.'); return { ok: true, text: 'Generated content.' } },
      readPaper: async () => failure === 'deleted' ? null : structuredClone(current),
      savePaper: async (value) => { writes.push(value); throw new Error(failure === 'old-rev' ? 'REV_CONFLICT' : 'disk full') }
    })
    const result = await h.call('paper:write', paperReq())
    assert.equal(result.ok, false, failure)
    const [job] = await h.jobs.list({ type: 'paper', id: 'paper' })
    assert.equal(job.status, 'failed', failure)
    assert.equal(job.savedRev, undefined)
    assert.equal(job.text, 'Generated content.')
    assert.match(job.error, /disk full|修改|REV_CONFLICT/)
    assert.equal(writes.length, failure === 'disk' || failure === 'old-rev' ? 1 : 0)
    const run = await h.store.get(result.taskRunId)
    assert.equal(run.documentJob.saved, undefined)
    assert.equal(run.status, 'failed')
    assert.equal(run.steps.at(-1).status, 'failed')
    assert.ok(h.taskEvents.every((event) => event.status !== 'done'), 'home/task subscribers must never observe a premature done')
    assert.equal(h.taskEvents.at(-1).status, 'failed')
  }
})

test('E-03 translation baseline stays separate from streaming and subset only replaces its actual source index', async () => {
  const source = 'First paragraph.\n\nSecond paragraph.'
  const doc = await docs.saveDoc({ name: 'Baseline', text: source, out: ['原译一', '原译二'] })
  const h = ipcFixture('translation', {
    translateSegments: async (_llm, _req, _signal, callbacks) => {
      callbacks.onSegment(0, '新译二', 1)
      return ['新译二']
    }
  })
  const result = await h.call('translate:subset', { ...docReq(doc), texts: [splitSegments(source)[1]], sourceText: source, outputIndexes: [1] })
  assert.equal(result.ok, true)
  const saved = await docs.readDoc(doc.id)
  assert.deepEqual(saved.out, ['原译一', '新译二'])
  assert.ok(saved.rev > doc.rev)
  const [job] = await h.jobs.list({ type: 'doc', id: doc.id })
  assert.equal(job.status, 'done')
  assert.equal(job.savedRev, saved.rev)
  assert.deepEqual(job.baselineSegments, ['原译一', '原译二'])
  assert.deepEqual(job.segments, ['原译一', '新译二'])
  assert.equal((await h.store.get(result.taskRunId)).documentJob.saved.rev, saved.rev)
  await assert.rejects(docs.saveDoc({ ...doc, out: ['late old revision'] }), /REV_CONFLICT|版本冲突/)
})

test('E-03 full translation rejects user edits, including clearing output and prefixes of the model output', async () => {
  for (const edited of ['', 'Generated', 'manual edit']) {
    const doc = await docs.saveDoc({ text: 'Source.', out: ['Original translation'] })
    const h = ipcFixture('translation', {
      translateSegments: async (_llm, _req, _signal, callbacks) => {
        callbacks.onDelta(0, 'Generated', 1)
        callbacks.onSegment(0, 'Generated output', 1)
        await docs.saveDoc({ ...doc, out: [edited], text: edited === '' ? 'Source. ' : doc.text })
        // saveDoc intentionally retains all-empty output for unchanged source;
        // use the actual observed output as the baseline for this case below.
        if (edited === '') {
          const changed = await docs.readDoc(doc.id)
          await fs.writeFile(path.join(root, 'data', 'translate', `${doc.id}.json`), JSON.stringify({ ...changed, out: [''], rev: (changed.rev ?? 0) + 1 }))
        }
        return ['Generated output']
      }
    })
    const result = await h.call('translate:run', docReq(doc))
    assert.equal(result.ok, false, edited)
    const [job] = await h.jobs.list({ type: 'doc', id: doc.id })
    assert.equal(job.status, 'failed')
    assert.match(job.error, /修改/)
    assert.deepEqual(job.segments, ['Generated output'])
    assert.equal(job.savedRev, undefined)
    assert.equal((await docs.readDoc(doc.id)).out[0], edited)
  }
})

test('E-03 translation save failures cannot be returned as success or marked done', async () => {
  const doc = await docs.saveDoc({ text: 'Source.', out: ['Old'] })
  const h = ipcFixture('translation', {
    translateSegments: async () => ['New'],
    saveDoc: async () => { throw new Error('REV_CONFLICT: late save') }
  })
  const result = await h.call('translate:run', docReq(doc))
  assert.equal(result.ok, false)
  assert.match(result.error, /REV_CONFLICT/)
  const [job] = await h.jobs.list({ type: 'doc', id: doc.id })
  assert.equal(job.status, 'failed')
  assert.equal(job.savedRev, undefined)
  assert.deepEqual((await docs.readDoc(doc.id)).out, ['Old'])
  const run = await h.store.get(result.taskRunId)
  assert.equal(run.status, 'failed')
  assert.match(run.error, /REV_CONFLICT/)
  assert.equal(run.steps.at(-1).status, 'failed')
  assert.ok(h.taskEvents.every((event) => event.status !== 'done'))
  assert.equal(h.taskEvents.at(-1).status, 'failed')
})

test('E-03 unreadable baseline, changed source and invalid subset indexes never start a model or strand the local ID', async () => {
  const doc = await docs.saveDoc({ text: 'Source.', out: ['Old'] })
  let calls = 0
  const h = ipcFixture('translation', {
    readDoc: async () => { throw new Error('baseline read denied') },
    translateSegments: async () => { calls++; return ['New'] }
  })
  const request = docReq(doc, 'retryable-local-id')
  assert.match((await h.call('translate:run', request)).error, /baseline read denied/)
  h.state.readDoc = docs.readDoc
  assert.match((await h.call('translate:run', { ...request, text: 'Wrong source' })).error, /原文已改变/)
  assert.deepEqual(await h.jobs.list({ type: 'doc', id: doc.id }), [])
  assert.equal(calls, 0)
  assert.equal((await h.call('translate:run', request)).ok, true, 'failed preflight must release its local controller')
  const subset = await h.call('translate:subset', { ...docReq(doc), texts: ['Source.'], sourceText: doc.text, outputIndexes: [-1] })
  assert.equal(subset.ok, false)
  assert.match(subset.error, /索引不匹配/)
  assert.equal(calls, 1)
})

test('E-03 cancellation during delayed document reread prevents paper and translation saves', async () => {
  for (const kind of ['paperGeneration', 'translation']) {
    const entered = deferred(), release = deferred(), writes = []
    const doc = await docs.saveDoc({ text: 'Source.', out: ['Old'] })
    let reads = 0
    const h = ipcFixture(kind, {
      writeSection: async () => ({ ok: true, text: 'Generated' }),
      translateSegments: async () => ['New'],
      readPaper: async () => { entered.resolve(); await release.promise; return paper() },
      readDoc: async () => { if (++reads > 1) { entered.resolve(); await release.promise } return doc },
      savePaper: async (value) => { writes.push(value); return value },
      saveDoc: async (value) => { writes.push(value); return value }
    })
    const pending = h.call(kind === 'paperGeneration' ? 'paper:write' : 'translate:run', kind === 'paperGeneration' ? paperReq() : docReq(doc))
    await entered.promise
    const [job] = await h.jobs.list({ type: kind === 'paperGeneration' ? 'paper' : 'doc', id: kind === 'paperGeneration' ? 'paper' : doc.id })
    assert.equal(h.jobs.cancel(job.jobId), true)
    release.resolve()
    assert.equal((await pending).ok, false)
    assert.equal(writes.length, 0)
    assert.equal((await h.jobs.list({ type: job.type, id: job.id }))[0].status, 'cancelled')
    assert.equal((await h.store.get((await pending).taskRunId)).status, 'cancelled')
  }
})

const modelCfg = { providerId: 'fixture-provider', model: 'fixture-model', baseUrl: 'http://127.0.0.1:9', apiKey: 'fake', maxTokens: 20, temperature: 0, pricing: { currency: 'CNY', inputPerMillion: 1000, outputPerMillion: 1000 } }
const limits = { tokenBudget: 10000, maxRequests: 20 }
async function request(cfg = modelCfg, signal) {
  let text = ''
  for await (const event of openStream({ cfg, task: 'document-budget-test', messages: [{ role: 'user', content: 'x' }], maxTokens: 20, signal })) {
    if (event.type === 'text_delta') text += event.delta
    if (event.type === 'error') throw new Error(event.error.errorMessage)
    if (event.type === 'done') break
  }
  return text
}
async function budgetFixture(policy = {}) {
  const jobs = new DocumentJobs(folder(), undefined, policy)
  const a = new AbortController(), b = new AbortController()
  await jobs.begin({ jobId: 'a', type: 'paper', id: 'pa' }, a)
  await jobs.begin({ jobId: 'b', type: 'doc', id: 'db' }, b)
  const run = (id, work, override = {}) => jobs.run(id, `task-${id}`, modelCfg, { ...limits, ...override }, work)
  return { jobs, a, b, run }
}
const resetModel = (steps) => { fake.requests.length = 0; fake.queue = steps; fake.responder = null }

test('E-03 real provider boundary shares request concurrency and cancellation removes queued requests without touching another job', async () => {
  resetModel([{ text: 'one' }, { text: 'two' }, { text: 'must never send' }])
  const gate = deferred(), stream = fake.stream
  fake.stream = (model, context, options) => {
    const source = stream(model, context, options)
    return (async function* () { await gate.promise; yield* source })()
  }
  const h = await budgetFixture()
  const a = h.run('a', () => Promise.all([request(), request()]))
  try {
    await until(() => fake.requests.length === 2)
    let queued = false
    const b = h.run('b', () => { queued = true; return request() })
    await until(() => queued)
    assert.equal(h.jobs.cancel('b'), true)
    await assert.rejects(b, /取消|abort/i)
    assert.equal(h.a.signal.aborted, false)
  } finally { gate.resolve(); fake.stream = stream }
  await a
  assert.equal(fake.requests.length, 2)
  await h.jobs.finish('a', 'done')
  await h.jobs.finish('b', 'cancelled')
})

test('E-03 real provider boundary reserves shared token/fee budget before requests and settles cache usage before the next request', async () => {
  resetModel([{ text: 'a', usage: { input: 30, output: 20, cacheRead: 40, cacheWrite: 10 } }, { text: 'must not send' }])
  const h = await budgetFixture({ tokenBudget: 100 })
  await h.run('a', () => request())
  await assert.rejects(h.run('b', () => request()), /共享 token 预算/)
  assert.equal(fake.requests.length, 1)
  const [a] = await h.jobs.list({ type: 'paper', id: 'pa' })
  assert.deepEqual(a.model, { providerId: modelCfg.providerId, modelId: modelCfg.model })
  assert.equal(a.taskRunId, 'task-a')
  assert.deepEqual(a.approval, { mode: 'none', owner: 'task-a' })
  assert.deepEqual(a.budget.usage, { requests: 1, input: 30, output: 20, cacheRead: 40, cacheWrite: 10, estimatedTokens: 0, cost: 0.1, estimatedCost: 0 })
  assert.equal(a.budget.limits.costBudget, undefined, 'no invented default monetary cap')
  const raw = await fs.readFile(path.join(root, 'data', 'pi', 'costs.jsonl'), 'utf8')
  const ledger = raw.trim().split('\n').map(JSON.parse).at(-1)
  assert.equal(ledger.documentJobId, 'a')
  assert.equal(ledger.taskRunId, 'task-a')
  assert.equal(typeof ledger.requestId, 'string')
  assert.equal(ledger.estimated, false)
  assert.equal(ledger.cost, 0.1)
  assert.equal(ledger.currency, 'CNY')
  assert.ok(ledger.durationMs >= 0)
  assert.ok(!('apiKey' in ledger) && !('prompt' in ledger))
  await h.jobs.finish('a', 'done')
  await h.jobs.finish('b', 'failed')
  await h.jobs.begin({ jobId: 'new', type: 'doc', id: 'new' }, new AbortController())
  assert.equal(await h.jobs.run('new', 'task-new', modelCfg, limits, () => request()), 'must not send', 'a fresh independent batch must not inherit old task consumption')
  await h.jobs.finish('new', 'done')
})

test('E-03 shared monetary cap blocks another document and missing or mismatched pricing fails closed', async () => {
  for (const cfg of [modelCfg, { ...modelCfg, pricing: undefined }, { ...modelCfg, pricing: { ...modelCfg.pricing, currency: 'USD' } }]) {
    resetModel([{ text: 'charged', usage: { input: 60, output: 40 } }, { text: 'must not send' }])
    const h = await budgetFixture({ costBudget: 0.1, currency: 'CNY' })
    if (cfg === modelCfg) {
      await h.run('a', () => request(cfg))
      await assert.rejects(h.run('b', () => request(cfg)), /共享费用预算/)
      assert.equal(fake.requests.length, 1)
    } else {
      await assert.rejects(h.run('a', () => request(cfg)), /同币种有效价格/)
      assert.equal(fake.requests.length, 0)
    }
    await h.jobs.finish('a', 'failed')
    await h.jobs.finish('b', 'failed')
  }
})

test('E-03 in-flight reservations prevent simultaneous oversubscription; missing usage remains conservatively estimated', async () => {
  resetModel([{ chunks: ['partial'], delayMs: 80, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }, { text: 'must not send' }])
  const h = await budgetFixture({ tokenBudget: 65 })
  const pending = h.run('a', () => request())
  await until(() => fake.requests.length === 1)
  await assert.rejects(h.run('b', () => request()), /共享 token 预算/)
  await pending
  const [a] = await h.jobs.list({ type: 'paper', id: 'pa' })
  assert.equal(a.budget.usage.requests, 1)
  assert.ok(a.budget.usage.estimatedTokens > 0)
  await assert.rejects(h.jobs.run('a', 'task-a', modelCfg, { ...limits, maxRequests: 1 }, () => request()), /不能|预算|已配置/)
  await h.jobs.finish('a', 'done')
  await h.jobs.finish('b', 'failed')
  assert.equal(fake.requests.length, 1)
})

test('E-03 IPC runtime request limit stops translation retries at the real stream boundary and persists failure/usage consistently', async () => {
  resetModel([{ error: 'retryable upstream error' }, { text: 'unexpected retry' }])
  const { translateSegments } = await import('../src/engine/translate.ts')
  const doc = await docs.saveDoc({ text: 'Source paragraph for translation.', out: ['Old'] })
  const h = ipcFixture('translation', {
    loadConfig: async () => ({ defaults: { paper: {}, translate: {} }, runtime: { tokenBudget: 10000, maxTurns: 1 }, translateConcurrency: 2 }),
    llmFor: () => modelCfg,
    translateSegments
  })
  const result = await h.call('translate:run', { ...docReq(doc), bypassCache: true })
  assert.equal(result.ok, false)
  assert.match(result.error, /请求次数预算/)
  assert.equal(fake.requests.length, 1, 'second translation attempt must never reach the provider')
  const [job] = await h.jobs.list({ type: 'doc', id: doc.id })
  const run = await h.store.get(result.taskRunId)
  assert.equal(job.status, 'failed')
  assert.equal(run.status, 'failed')
  assert.equal(job.taskRunId, run.id)
  assert.equal(job.budget.usage.requests, 1)
  assert.equal(run.usage.input, 120)
  assert.equal(run.documentJob.saved, undefined)
  assert.equal(h.taskEvents.at(-1).status, 'failed')
  assert.deepEqual((await docs.readDoc(doc.id)).out, ['Old'])
})

test('E-03 restart retains exact budget estimates and ownership without issuing model requests or replaying approvals', async () => {
  resetModel([{ text: 'partial', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }])
  const dir = folder(), jobs = new DocumentJobs(dir)
  await jobs.begin({ jobId: 'restart-budget', type: 'doc', id: 'doc' }, new AbortController())
  await jobs.run('restart-budget', 'task-before-restart', modelCfg, limits, () => request())
  jobs.patch('restart-budget', { segments: ['partial snapshot'] })
  await jobs.flush()
  const [before] = await jobs.list({ type: 'doc', id: 'doc' })
  const restored = new DocumentJobs(dir)
  const [after] = await restored.list({ type: 'doc', id: 'doc' })
  assert.equal(after.status, 'interrupted')
  assert.deepEqual(after.budget, before.budget)
  assert.deepEqual(after.model, before.model)
  assert.deepEqual(after.approval, { mode: 'none', owner: 'task-before-restart' })
  assert.equal(after.taskRunId, 'task-before-restart')
  assert.ok(after.budget.usage.estimatedTokens > 0)
  await assert.rejects(restored.run(after.jobId, 'task-replay', modelCfg, limits, () => request()), /已结束/)
  await assert.rejects(restored.begin({ jobId: after.jobId, type: 'doc', id: 'doc' }, new AbortController()), /不能重跑/)
  assert.equal(fake.requests.length, 1)
})

test('E-03 snapshot disk failure after document commit fails TaskRun, IPC and snapshot subscribers without publishing premature completion', async () => {
  for (const kind of ['paperGeneration', 'translation']) {
    const doc = await docs.saveDoc({ text: 'Source.', out: ['Old'] })
    let h
    const breakSnapshot = async () => {
      const documents = path.join(h.dir, 'documents')
      await fs.rm(documents, { recursive: true, force: true })
      await fs.writeFile(documents, 'not a directory')
    }
    h = ipcFixture(kind, {
      writeSection: async () => ({ ok: true, text: 'Generated' }),
      translateSegments: async () => ['New'],
      readPaper: async () => paper(),
      savePaper: async (value) => { await breakSnapshot(); return { ...value, rev: 5 } },
      saveDoc: async (value) => { const saved = await docs.saveDoc(value); await breakSnapshot(); return saved }
    })
    const result = await h.call(kind === 'paperGeneration' ? 'paper:write' : 'translate:run', kind === 'paperGeneration' ? paperReq() : docReq(doc))
    assert.equal(result.ok, false)
    assert.match(result.error, /快照|ENOTDIR|EEXIST/)
    const run = await h.store.get(result.taskRunId)
    assert.equal(run.status, 'failed')
    assert.equal(run.documentJob.saved, undefined)
    assert.equal(h.events.at(-1).status, 'failed')
    assert.equal(h.taskEvents.at(-1).status, 'failed')
    assert.ok(h.taskEvents.every((event) => event.status !== 'done'))
    await fs.rm(path.join(h.dir, 'documents'))
    await h.jobs.flush()
    const reopened = new DocumentJobs(path.join(h.dir, 'documents'))
    assert.equal((await reopened.list({ type: kind === 'paperGeneration' ? 'paper' : 'doc', id: kind === 'paperGeneration' ? 'paper' : doc.id }))[0].status, 'failed')
  }
})

test('E-03 a failed translation worker drains only its own siblings before terminal settlement', async () => {
  resetModel([{ error: 'upstream first failed' }, { error: 'sibling stopped' }, { text: 'independent output' }])
  const { translateSegments } = await import('../src/engine/translate.ts')
  const siblingStarted = deferred(), fail = deferred(), stop = deferred(), draining = deferred(), drain = deferred()
  const independentStarted = deferred(), independentRelease = deferred()
  const signals = [], stream = fake.stream
  let workerSettled = false, siblingDrained = false, pending, independent
  const doc = await docs.saveDoc({ text: 'First source paragraph.\n\nSecond source paragraph.', out: ['Old 1', 'Old 2'] })
  const h = ipcFixture('translation', {
    loadConfig: async () => ({ defaults: { paper: {}, translate: {} }, runtime: { tokenBudget: 10000, maxTurns: 2 }, translateConcurrency: 2 }),
    llmFor: () => modelCfg,
    translateSegments: async (...args) => { try { return await translateSegments(...args) } finally { workerSettled = true } }
  })
  fake.stream = (model, context, options) => {
    const index = signals.length, source = stream(model, context, options)
    signals.push(options.signal)
    if (index === 1) {
      if (options.signal.aborted) stop.resolve()
      else options.signal.addEventListener('abort', stop.resolve, { once: true })
    }
    return (async function* () {
      if (index === 0) { await fail.promise; yield* source }
      else if (index === 1) {
        siblingStarted.resolve()
        // Keep the sibling live until abort, then hold its actual iterator cleanup.
        // A wall-clock delay can expire while failure accounting waits for disk.
        await stop.promise
        try { yield* source } finally { draining.resolve(); await drain.promise; siblingDrained = true }
      } else {
        independentStarted.resolve()
        await independentRelease.promise
        yield* source
      }
    })()
  }
  try {
    pending = h.call('translate:run', { ...docReq(doc), bypassCache: true })
    await siblingStarted.promise
    const independentController = new AbortController()
    await h.jobs.begin({ jobId: 'independent', type: 'paper', id: 'independent' }, independentController)
    fail.resolve()
    await until(() => signals[1].aborted || workerSettled, { label: 'failed worker aborts its active sibling' })
    assert.equal(signals[1].aborted, true, 'the still-running sibling is stopped before returning the job result')
    await draining.promise
    assert.equal(independentController.signal.aborted, false, 'failure does not cancel another document job')
    independent = h.jobs.run('independent', 'task-independent', modelCfg, limits, () => request())
    await independentStarted.promise
    assert.equal(workerSettled, false, 'translation work must wait for the sibling iterator cleanup')
    assert.ok(h.events.every((job) => job.status === 'running'), 'no terminal snapshot is published while a sibling is draining')
    drain.resolve()
    const result = await pending
    assert.equal(result.ok, false)
    assert.match(result.error, /请求次数预算/)
    assert.equal(siblingDrained, true)
    assert.equal(fake.requests.length, 3, 'only two translation requests and the independent request reach the provider')
    assert.equal(signals[2].aborted, false, 'another document keeps its in-flight provider request')
    const [job] = await h.jobs.list({ type: 'doc', id: doc.id })
    assert.equal(job.status, 'failed')
    const run = await h.store.get(result.taskRunId)
    assert.equal(run.status, 'failed')
    assert.equal(run.documentJob.saved, undefined)
    assert.equal(h.taskEvents.at(-1).status, 'failed')
    assert.deepEqual((await docs.readDoc(doc.id)).out, ['Old 1', 'Old 2'])
    const events = h.events.filter((event) => event.jobId === job.jobId)
    independentRelease.resolve()
    assert.equal(await independent, 'independent output')
    await h.jobs.finish('independent', 'done')
    assert.deepEqual(h.events.filter((event) => event.jobId === job.jobId), events, 'no late worker patches the terminal snapshot')
  } finally {
    fail.resolve(); stop.resolve(); drain.resolve(); independentRelease.resolve()
    await Promise.allSettled([pending, independent])
    fake.stream = stream
  }
})

test('E-03 a sibling completed before failure accounting need not be aborted', async () => {
  resetModel([{ error: 'upstream first failed' }, { text: '第二段已经完成的中文译文。' }])
  const { translateSegments } = await import('../src/engine/translate.ts')
  const completed = deferred(), signals = [], stream = fake.stream
  const doc = await docs.saveDoc({ text: 'First source paragraph.\n\nSecond source paragraph.', out: ['Old 1', 'Old 2'] })
  fake.stream = (model, context, options) => {
    const index = signals.length, source = stream(model, context, options)
    signals.push(options.signal)
    return (async function* () { if (index === 0) await completed.promise; yield* source })()
  }
  try {
    const h = ipcFixture('translation', {
      loadConfig: async () => ({ defaults: { paper: {}, translate: {} }, runtime: { tokenBudget: 10000, maxTurns: 2 }, translateConcurrency: 2 }),
      llmFor: () => modelCfg,
      translateSegments: (cfg, req, signal, callbacks, concurrency) => translateSegments(cfg, req, signal, {
        ...callbacks,
        onSegment: (index, text, seq) => { callbacks.onSegment(index, text, seq); if (index === 1) completed.resolve() }
      }, concurrency)
    })
    const result = await h.call('translate:run', { ...docReq(doc), bypassCache: true })
    assert.equal(result.ok, false)
    assert.match(result.error, /请求次数预算/)
    assert.equal(fake.requests.length, 2)
    assert.equal(signals[1].aborted, false, 'a completed stream has already detached its abort listener')
    const [job] = await h.jobs.list({ type: 'doc', id: doc.id })
    assert.equal(job.status, 'failed')
    assert.equal(job.segments[1], '第二段已经完成的中文译文。')
    assert.equal((await h.store.get(result.taskRunId)).status, 'failed')
    assert.deepEqual((await docs.readDoc(doc.id)).out, ['Old 1', 'Old 2'])
  } finally { completed.resolve(); fake.stream = stream }
})

test('F-04 paper and translation watchdogs abort then drain actual work before terminal snapshots and IPC return', async () => {
  for (const channel of ['paper:write', 'translate:run', 'translate:subset']) {
    const started = deferred(), draining = deferred(), drain = deferred()
    let watchdog, settled = false, evaluationStarted = false, pending, writes = 0
    const work = async (signal, result) => {
      started.resolve()
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      draining.resolve()
      await drain.promise
      return result
    }
    const doc = await docs.saveDoc({ text: 'Source.', out: ['Old'] })
    const h = ipcFixture(channel === 'paper:write' ? 'paperGeneration' : 'translation', {
      runDocumentTask: (input) => documentTasks.runDocumentTask({
        ...input, evaluate: (result) => { evaluationStarted = true; return input.evaluate(result) }
      }),
      setTimeout: (fn, ms, ...args) => {
        if (ms === 900000) { watchdog = fn; return { fixtureWatchdog: true } }
        return setTimeout(fn, ms, ...args)
      },
      clearTimeout: (timer) => { if (!timer?.fixtureWatchdog) clearTimeout(timer) },
      writeSection: (_cfg, _req, signal) => work(signal, { ok: true, text: 'Late body' }),
      translateSegments: (_cfg, _req, signal) => work(signal, ['Late translation']),
      readPaper: async () => paper(),
      savePaper: async (value) => { writes++; return { ...value, rev: 5 } },
      saveDoc: async (value) => { writes++; return docs.saveDoc(value) }
    })
    try {
      const req = channel === 'paper:write' ? paperReq() : channel === 'translate:run' ? docReq(doc)
        : { ...docReq(doc), texts: ['Source.'], sourceText: doc.text, outputIndexes: [0] }
      pending = h.call(channel, req).then((value) => { settled = true; return value })
      await started.promise
      watchdog()
      await draining.promise
      // setImmediate lets the old Promise.race finish its real disk writes if it still exists.
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(settled, false, channel)
      assert.equal(evaluationStarted, false, 'evaluation must wait for actual work cleanup')
      assert.ok(h.events.every((event) => event.status === 'running'), channel)
      assert.ok(h.taskEvents.every((event) => event.status === 'running'), channel)
      assert.equal(writes, 0)
      drain.resolve()
      const result = await pending
      assert.equal(result.ok, false, channel)
      assert.match(result.error, /超时|15 分钟/, channel)
      assert.equal((await h.store.get(result.taskRunId)).status, 'failed', channel)
      assert.equal(h.events.at(-1).status, 'failed', channel)
      assert.equal(writes, 0)
    } finally { drain.resolve(); await pending }
  }
})

test('F-04 a translation ledger write failure after output never retries or publishes a finalized segment', async () => {
  const { translateSegments } = await import('../src/engine/translate.ts')
  resetModel([{ text: '这是足够完整的一段中文译文。' }, { text: '绝不能发出的第二次请求。' }])
  const ledgerDir = path.join(root, 'data', 'pi')
  await fs.mkdir(ledgerDir, { recursive: true })
  const ledgerFile = path.join(ledgerDir, 'costs.jsonl')
  const saved = await fs.readFile(ledgerFile).catch(() => undefined)
  await fs.rm(ledgerFile, { force: true })
  await fs.mkdir(ledgerFile)
  const segments = []
  try {
    await assert.rejects(translateSegments(modelCfg, {
      segments: ['A complete source paragraph for translation.'], target: '中文', style: 'academic', glossary: [], bypassCache: true
    }, new AbortController().signal, { onSegment: (_index, text) => segments.push(text) }, 1), /持久化|EISDIR|EPERM|EACCES/)
    assert.equal(fake.requests.length, 1, 'a ledger failure cannot be treated as a transient provider error')
    assert.deepEqual(segments, [])
  } finally {
    await fs.rm(ledgerFile, { recursive: true, force: true })
    if (saved) await fs.writeFile(ledgerFile, saved)
  }
})

test('E-03 budget reservation storage failure prevents the first real provider request', async () => {
  resetModel([{ text: 'must not send' }])
  const dir = folder(), jobs = new DocumentJobs(dir)
  await jobs.begin({ jobId: 'disk-budget', type: 'doc', id: 'doc' }, new AbortController())
  await assert.rejects(jobs.run('disk-budget', 'task-disk', modelCfg, limits, async () => {
    await fs.rm(dir, { recursive: true, force: true })
    await fs.writeFile(dir, 'not a directory')
    await request()
  }), /ENOTDIR|EEXIST/)
  assert.equal(fake.requests.length, 0)
  await fs.rm(dir)
  await jobs.finish('disk-budget', 'failed')
})
