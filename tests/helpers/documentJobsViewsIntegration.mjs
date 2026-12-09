import assert from 'node:assert/strict'
import { promises as fs, renameSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import test from 'node:test'
import ts from 'typescript'
import { register, mock, srcPath } from './ts-loader.mjs'
import { installFakeModel, until } from './fakeModel.mjs'

// Component hooks/events + real main services and disk; no Electron window/transport or live model.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'document-jobs-views-integration-'))
const envKeys = ['APPDATA', 'LOCALAPPDATA', 'XUESHU_DATA_ROOT', 'XUESHU_DATA_DIR']
const oldEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))
Object.assign(process.env, { APPDATA: path.join(root, 'appdata'), LOCALAPPDATA: path.join(root, 'localappdata'), XUESHU_DATA_ROOT: path.join(root, 'data'), XUESHU_DATA_DIR: path.join(root, 'data') })
const originalFetch = globalThis.fetch
let networkCalls = 0
globalThis.fetch = () => { networkCalls++; throw new Error('DocumentJobs view integration forbids network requests') }
test.after(async () => {
  globalThis.fetch = originalFetch
  for (const [key, value] of Object.entries(oldEnv)) if (value === undefined) delete process.env[key]; else process.env[key] = value
  await fs.rm(root, { recursive: true, force: true })
  assert.equal(networkCalls, 0, 'only the deterministic model substitute may be used')
})
register()
mock(srcPath('main', 'config.ts'), `import { promises as fs } from 'node:fs'; export const dataDir = () => ${JSON.stringify(path.join(root, 'data'))}; export const ensureDataDir = () => fs.mkdir(dataDir(), {recursive:true});`)
mock(srcPath('main', 'trash.ts'), `export const moveToTrash = () => { throw new Error('Unexpected trash access') }`)
const { DocumentJobs } = await import('../../src/main/documentJobs.ts')
const fake = await installFakeModel()
const { TaskRunStore } = await import('../../src/main/taskStore.ts')
const documentTasks = await import('../../src/main/documentTasks.ts')
const docs = await import('../../src/main/translateDocs.ts')
const { translateSegments, splitSegments } = await import('../../src/engine/translate.ts')

// Same import-free IPC registration technique as documentJobs.test.mjs: execute the
// current production handler bodies, replacing imports only at their host boundaries.
const source = await fs.readFile(new URL('../../src/main/translationIpc.ts', import.meta.url), 'utf8')
const ast = ts.createSourceFile('translationIpc.ts', source, ts.ScriptTarget.Latest, true)
const code = ts.transpileModule(ast.statements.filter((node) => !ts.isImportDeclaration(node)).map((node) => node.getText(ast)).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText
const cfg = { providerId: 'views-fixture', model: 'views-fake-model', baseUrl: 'http://127.0.0.1:9', apiKey: 'fake', maxTokens: 20, temperature: 0, pricing: { currency: 'CNY', inputPerMillion: 1000, outputPerMillion: 1000 } }
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done }); return { promise, resolve } }
let counter = 0

export { until }
export async function documentJobsViewsIntegration(t, mount, { sharedLimits = {}, failReservation = false } = {}) {
  const caseId = ++counter, dir = path.join(root, `case-${caseId}`), snapshots = path.join(dir, 'documents')
  const backup = `${snapshots}-before-failure`, callbacks = new Set(), events = [], pending = new Set(), pages = new Set()
  const calls = { starts: [], cancel: [], abort: [], saves: [], replay: [] }, handlers = new Map(), signals = []
  const store = new TaskRunStore(path.join(dir, 'tasks'))
  let storageBroken = false, faultInjected = false
  const jobs = new DocumentJobs(snapshots, (job) => {
    events.push(structuredClone(job))
    if (failReservation && !faultInjected && job.budget?.usage.requests === 1) {
      // Break only this temporary snapshot path after reservation, before its flush.
      renameSync(snapshots, backup)
      writeFileSync(snapshots, 'injected reservation storage failure')
      storageBroken = faultInjected = true
    }
    for (const receive of callbacks) receive(structuredClone(job))
  }, sharedLimits)
  const gates = [deferred(), deferred()]
  const partials = ['甲稿后台译文正在生成，', '乙稿后台译文正在生成，']
  const finals = partials.map((partial) => `${partial}这是完整的最终结果。`)
  fake.requests.length = 0
  fake.responder = null
  fake.queue = partials.map((partial, i) => ({ chunks: [partial, finals[i].slice(partial.length)], usage: { input: 30, output: 20, cacheRead: 4, cacheWrite: 1 } }))
  const stream = fake.stream
  fake.stream = (model, context, options) => {
    const index = signals.length, source = stream(model, context, options)
    assert.ok(gates[index], 'navigation/replay must not issue another model request')
    signals.push(options.signal)
    return (async function* () {
      let firstDelta = true
      for await (const event of source) {
        options.signal.throwIfAborted()
        if (event.type === 'text_delta' && firstDelta) {
          firstDelta = false
          yield event
          const aborted = deferred(), stop = () => aborted.resolve()
          options.signal.addEventListener('abort', stop, { once: true })
          try {
            if (!options.signal.aborted) await Promise.race([gates[index].promise, aborted.promise])
            options.signal.throwIfAborted()
          } finally { options.signal.removeEventListener('abort', stop) }
        } else yield event
      }
    })()
  }
  const state = {
    exports: {}, AbortController, AbortSignal, setTimeout, clearTimeout, structuredClone,
    ...documentTasks, ...docs, splitSegments, translateSegments,
    randomUUID: () => `views-task-${caseId}-${++counter}`,
    taskStore: () => store, jobStart: () => () => {},
    loadConfig: async () => ({ defaults: { translate: {} }, runtime: { tokenBudget: 10000, maxTurns: 2 }, translateConcurrency: 2 }),
    llmFor: () => cfg, registerTranslationImportIpc() {}
  }
  vm.createContext(state)
  vm.runInContext(code, state)
  state.exports.registerTranslationIpc({
    ipc: { handle: (channel, handler) => { assert.ok(!handlers.has(channel)); handlers.set(channel, handler) } },
    documentJobs: jobs, send() {}, log() {}, dialog: {}, getMainWindow: () => null, documentsDir: () => dir
  })
  const call = (channel, input) => {
    assert.ok(handlers.has(channel), `real IPC handler registered: ${channel}`)
    const promise = Promise.resolve().then(() => handlers.get(channel)(null, input))
    pending.add(promise)
    void promise.finally(() => pending.delete(promise)).catch(() => {})
    return promise
  }
  const bridge = {
    openDoc: (id) => call('docs:open', id), listDocs: () => call('docs:list'),
    saveDoc: (input) => { calls.saves.push(structuredClone(input)); return call('docs:save', input) },
    translateRun: (input) => { calls.starts.push(structuredClone(input)); return call('translate:run', input) },
    translateSubset: (input) => { calls.starts.push(structuredClone(input)); return call('translate:subset', input) },
    documentJobs: async (target) => {
      const rows = await jobs.list(target)
      calls.replay.push({ target: structuredClone(target), rows: structuredClone(rows) })
      return rows
    },
    onDocumentJob: (receive) => { callbacks.add(receive); return () => callbacks.delete(receive) },
    cancelDocumentJob: async (id) => { calls.cancel.push(id); return jobs.cancel(id) },
    translateAbort: (id) => { calls.abort.push(id); return call('translate:abort', id) }
  }
  const repairStorage = async () => {
    if (storageBroken) {
      await fs.unlink(snapshots)
      await fs.rename(backup, snapshots)
      storageBroken = false
    }
    await jobs.flush()
  }
  t.after(async () => {
    for (const page of [...pages]) page.close()
    for (const id of new Set(events.map((job) => job.jobId))) jobs.cancel(id)
    gates.forEach((gate) => gate.resolve())
    await Promise.allSettled([...pending])
    fake.stream = stream
    await repairStorage()
  })
  const documents = await Promise.all(['A', 'B'].map((label) => docs.saveDoc({
    id: `views-${caseId}-${label}`, name: `Integration ${label}`, text: `Integration case ${caseId} document ${label} contains a source paragraph for translation.`, out: [''], target: '中文', style: 'academic', glossary: [], projectId: ''
  })))
  const open = async (doc) => {
    const replaysBeforeOpen = calls.replay.length
    const page = mount(structuredClone(doc)), close = page.close
    Object.assign(window.api, bridge)
    pages.add(page)
    page.close = () => { if (pages.delete(page)) close() }
    await until(async () => { await page.settle(); return calls.replay.slice(replaysBeforeOpen).some((entry) => entry.target.id === doc.id) }, { label: `component opens ${doc.id}` })
    return page
  }
  return {
    jobs, store, events, calls, signals, callbacks, documents, partials, finals, open, call,
    requests: fake.requests, release: (index) => gates[index].resolve(), repairStorage,
    row: async (doc) => (await jobs.list({ type: 'doc', id: doc.id }))[0],
    saved: (doc) => docs.readDoc(doc.id),
    disk: async () => JSON.parse(await fs.readFile(path.join(snapshots, 'snapshots.json'), 'utf8')),
    ledger: async () => (await fs.readFile(path.join(root, 'data', 'pi', 'costs.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse),
    drain: () => Promise.all([...pending]),
    waitView: (page, pattern) => until(async () => { await page.settle(); return pattern.test(page.html()) }, { label: `component renders ${pattern}` })
  }
}
