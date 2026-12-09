import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import vm from 'node:vm'
import ts from 'typescript'
import { register } from './helpers/ts-loader.mjs'
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'durable-document-integration-'))
process.env.XUESHU_DATA_ROOT = root
register()
const { DocumentJobs } = await import('../src/main/documentJobs.ts')
const tasks = await import('../src/main/documentTasks.ts')
const { TaskRunStore } = await import('../src/main/taskStore.ts')
const paper = await import('../src/main/paper.ts')
const translations = await import('../src/main/translateDocs.ts')
const { splitSegments } = await import('../src/shared/segments.ts')
const { joinResume } = await import('../src/shared/paperText.ts')
const { observeDocumentJobs } = await import('../src/renderer/src/documentJobSubscription.ts')
test.after(async () => { await fs.rm(root, { recursive: true, force: true }) })
const tick = () => new Promise(setImmediate)
async function until(check) { for (let i = 0; i < 1000; i++) { if (check()) return; await new Promise((resolve) => setTimeout(resolve, 5)) } assert.fail('expected task to reach mocked model') }

const domainCode = async (name) => {
  const source = await fs.readFile(new URL(`../src/main/${name}Ipc.ts`, import.meta.url), 'utf8')
  const ast = ts.createSourceFile('domain.ts', source, ts.ScriptTarget.Latest, true)
  return ts.transpileModule(ast.statements.filter((node) => !ts.isImportDeclaration(node)).map((node) => node.getText(ast)).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
}
const compiled = { paper: await domainCode('paperGeneration'), translate: await domainCode('translation') }
async function harness(name, overrides = {}) {
  const dir = await fs.mkdtemp(path.join(root, 'job-'))
  const events = [], listeners = new Set(), handlers = new Map(), store = new TaskRunStore(path.join(dir, 'runs'))
  const jobs = new DocumentJobs(path.join(dir, 'snapshots'), (job) => { events.push(structuredClone(job)); for (const listener of listeners) listener(job) })
  const state = {
    exports: {}, AbortController, AbortSignal, setTimeout, clearTimeout, randomUUID,
    ...tasks, ...paper, ...translations, splitSegments, joinResume,
    taskStore: () => store, jobStart: () => () => {},
    loadConfig: async () => ({ defaults: { paper: {}, translate: {} }, translateConcurrency: 1 }), llmFor: () => ({}),
    registerTranslationImportIpc() {}, ...overrides
  }
  vm.runInNewContext(compiled[name], state)
  const deps = { ipc: { handle: (name, fn) => handlers.set(name, fn) }, send() {}, log() {}, documentJobs: jobs }
  state.exports[name === 'paper' ? 'registerPaperGenerationIpc' : 'registerTranslationIpc'](deps)
  return {
    jobs, store, events,
    call: (name, ...args) => handlers.get(name)(null, ...args),
    api: { documentJobs: (target) => jobs.list(target), cancelDocumentJob: (id) => Promise.resolve(jobs.cancel(id)), onDocumentJob: (listener) => { listeners.add(listener); return () => listeners.delete(listener) } },
    listeners
  }
}

test('E-03 paper main job keeps streaming after view detaches, truly saves revision and verifies artifact', async () => {
  let stream
  const h = await harness('paper', { writeSection: async (_llm, _req, signal, delta) => new Promise((resolve) => { stream = { signal, delta, resolve } }) })
  const doc = paper.newPaperDoc('Isolated background fixture')
  doc.sections = [{ id: 'same-section', title: 'Method', content: '', status: 'todo', level: 1 }]
  const saved = await paper.savePaper(doc)
  const notices = []
  const off = observeDocumentJobs(h.api, { type: 'paper', id: saved.id }, (job) => notices.push(job))
  const pending = h.call('paper:write', { doc: saved, sectionId: 'same-section' })
  await until(() => stream)
  stream.delta('first ')
  off()
  assert.equal(h.listeners.size, 0)
  stream.delta('after page change')
  assert.equal(stream.signal.aborted, false)
  stream.resolve({ ok: true, text: 'first after page change' })
  const result = await pending
  assert.equal(result.ok, true)
  const persisted = await paper.readPaper(saved.id)
  assert.equal(persisted.sections[0].content, 'first after page change')
  assert.equal(persisted.rev, saved.rev + 1)
  const run = await h.store.get(result.taskRunId)
  assert.equal(run.status, 'done')
  assert.equal(run.documentRefs[0].role, 'artifact')
  assert.equal(run.documentJob.saved.rev, persisted.rev)
  const resumed = []
  const detach = observeDocumentJobs(h.api, { type: 'paper', id: saved.id }, (job) => resumed.push(job))
  await tick()
  assert.equal(resumed.at(-1).text, persisted.sections[0].content)
  assert.equal(resumed.at(-1).savedRev, persisted.rev)
  detach()
})

test('E-03 full translation and subset preserve actual source slots and saved revisions with no page listeners', async () => {
  const streams = []
  const h = await harness('translate', { translateSegments: async (_llm, req, signal, callbacks) => new Promise((resolve) => { streams.push({ req, signal, callbacks, resolve }) }) })
  const saved = await translations.saveDoc({ text: 'First source.\n\nSecond source.', out: [], name: 'Isolated translation' })
  const pending = h.call('translate:run', { docId: saved.id, jobId: 'translation-full', text: saved.text, target: '中文' })
  await until(() => streams.length === 1)
  streams[0].callbacks.onDelta(0, 'old', 1)
  streams[0].callbacks.onDelta(0, '新段', 2)
  streams[0].callbacks.onSegment(0, '第一段', 2)
  streams[0].callbacks.onDelta(0, 'late-tail', 2)
  assert.equal((await h.jobs.list({ type: 'doc', id: saved.id }))[0].segments[0], '第一段')
  streams[0].resolve(['第一段', '第二段'])
  const result = await pending
  const doc = await translations.readDoc(saved.id)
  assert.deepEqual(doc.out, ['第一段', '第二段'])
  assert.equal(doc.rev, saved.rev + 1)
  assert.equal((await h.store.get(result.taskRunId)).documentRefs[0].role, 'artifact')
  const subset = h.call('translate:subset', { docId: saved.id, jobId: 'translation-subset', sourceText: saved.text, texts: ['Second source.'], outputIndexes: [1], target: '中文' })
  await until(() => streams.length === 2)
  streams[1].callbacks.onSegment(0, '第二段修订', 1)
  streams[1].resolve(['第二段修订'])
  await subset
  assert.deepEqual((await translations.readDoc(saved.id)).out, ['第一段', '第二段修订'])
})

test('E-03 failure/cancel keeps draft snapshot without artifact, edited document conflicts never overwrite', async () => {
  let stream
  const h = await harness('paper', { writeSection: async (_llm, _req, signal, delta) => new Promise((resolve) => { stream = { signal, delta, resolve } }) })
  const original = paper.newPaperDoc('Failure isolation')
  original.sections = [{ id: 'same-section', title: 'Section', content: 'original', status: 'draft', level: 1 }]
  let doc = await paper.savePaper(original)
  const pending = h.call('paper:write', { doc, sectionId: 'same-section' })
  await until(() => stream)
  stream.delta('partial')
  const job = (await h.jobs.list({ type: 'paper', id: doc.id }))[0]
  assert.equal(h.jobs.cancel(job.jobId), true)
  stream.delta('ignored late output')
  stream.resolve({ ok: true, text: 'unexpected final' })
  const cancelled = await pending
  const cancelledRun = await h.store.get(cancelled.taskRunId)
  assert.equal(cancelledRun.status, 'cancelled')
  assert.equal(cancelledRun.documentRefs[0].role, 'target')
  assert.equal((await paper.readPaper(doc.id)).sections[0].content, 'original')
  assert.equal((await h.jobs.list({ type: 'paper', id: doc.id }))[0].text, 'partial')
  stream = undefined
  const again = h.call('paper:write', { doc, sectionId: 'same-section' })
  await until(() => stream)
  doc = await paper.savePaper({ ...doc, sections: [{ ...doc.sections[0], content: 'manual edit' }] })
  stream.resolve({ ok: true, text: 'generated result' })
  const conflicting = await again
  assert.equal((await paper.readPaper(doc.id)).sections[0].content, 'manual edit')
  const conflict = (await h.jobs.list({ type: 'paper', id: doc.id })).at(-1)
  assert.match(conflict.error, /修改/)
  assert.equal(conflict.savedRev, undefined)
  assert.equal((await h.store.get(conflicting.taskRunId)).documentRefs[0].role, 'target')
})

test('E-03 process restart recovers persisted streaming draft as interrupted without rerun or approvals', async () => {
  const dir = await fs.mkdtemp(path.join(root, 'restart-'))
  const moduleUrl = new URL('../src/main/documentJobs.ts', import.meta.url).href
  const loaderUrl = new URL('./helpers/ts-loader.mjs', import.meta.url).href
  const script = `const {register}=await import(${JSON.stringify(loaderUrl)});register();const {DocumentJobs}=await import(${JSON.stringify(moduleUrl)});const jobs=new DocumentJobs(process.argv[1]);await jobs.begin({jobId:'restart-job',type:'paper',id:'restart-doc',sectionId:'s',text:''},new AbortController());jobs.patch('restart-job',{text:'durable partial draft'});await jobs.flush();process.exit(0)`
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, dir], { encoding: 'utf8', timeout: 30000 })
  assert.equal(child.status, 0, child.stderr)
  const recovered = new DocumentJobs(dir)
  const [snapshot] = await recovered.list({ type: 'paper', id: 'restart-doc' })
  assert.equal(snapshot.status, 'interrupted')
  assert.equal(snapshot.text, 'durable partial draft')
  assert.match(snapshot.error, /未自动重跑/)
  assert.equal(recovered.cancel('restart-job'), false)
  await assert.rejects(recovered.begin({ jobId: 'restart-job', type: 'paper', id: 'restart-doc' }, new AbortController()), /不能重跑/)
  assert.equal((await new DocumentJobs(dir).list({ type: 'paper', id: 'restart-doc' }))[0].status, 'interrupted')
})

test('E-03 total limit two, same-document exclusion and cancelled late events cannot corrupt a different target', async () => {
  const jobs = new DocumentJobs(path.join(root, 'limits'))
  const a = new AbortController(), b = new AbortController()
  await jobs.begin({ jobId: 'a', type: 'paper', id: 'a', sectionId: 'same' }, a)
  await assert.rejects(jobs.begin({ jobId: 'same-doc', type: 'paper', id: 'a' }, new AbortController()), /已有后台任务/)
  await jobs.begin({ jobId: 'b', type: 'doc', id: 'b' }, b)
  await assert.rejects(jobs.begin({ jobId: 'c', type: 'paper', id: 'c' }, new AbortController()), /上限/)
  jobs.cancel('a')
  jobs.patch('a', { text: 'late event must be ignored' })
  jobs.patch('b', { segments: ['independent'] })
  await jobs.finish('a', 'cancelled')
  await jobs.finish('b', 'done', { segments: ['independent'] })
  assert.equal((await jobs.list({ type: 'paper', id: 'a' }))[0].text, undefined)
  assert.deepEqual((await jobs.list({ type: 'doc', id: 'b' }))[0].segments, ['independent'])
})

test('E-03 subscribe-before-replay rejects stale replay, wrong type/id, old job and detached late events', async () => {
  let callback, resolveList
  let detached = 0
  const api = { onDocumentJob: (cb) => { callback = cb; return () => { detached++ } }, documentJobs: () => new Promise((resolve) => { resolveList = resolve }) }
  const received = [], row = { jobId: 'new', type: 'paper', id: 'a', status: 'running', seq: 5, startedAt: 20, updatedAt: 21, text: 'new content' }
  const off = observeDocumentJobs(api, { type: 'paper', id: 'a' }, (job) => received.push(job))
  callback({ ...row, type: 'doc' })
  callback({ ...row, id: 'other' })
  callback(row)
  callback({ ...row, seq: 4, text: 'late old sequence' })
  callback({ ...row, jobId: 'old', seq: 100, startedAt: 10 })
  resolveList([{ ...row, seq: 1, text: 'stale replay' }])
  await tick()
  assert.equal(received.length, 1)
  off()
  callback({ ...row, seq: 6 })
  assert.equal(received.length, 1)
  assert.equal(detached, 1)
})
