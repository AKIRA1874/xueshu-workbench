import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import { register } from './helpers/ts-loader.mjs'
import path from 'node:path'
import vm from 'node:vm'
import test from 'node:test'
import ts from 'typescript'

register()
const { DocumentJobs } = await import('../src/main/documentJobs.ts')
const { registerTaskResourceIpc } = await import('../src/main/taskResourceIpc.ts')
const { registerMcpIpc } = await import('../src/main/mcpIpc.ts')
const { TASK_RESOURCE_CHANNELS } = await import('../src/shared/taskResources.ts')
const temporary = await mkdtemp(path.join(os.tmpdir(), 'main-domain-ipc-'))
const fixtures = new Set()
test.after(async () => {
  await Promise.all([...fixtures].map((fixture) => fixture.dispose()))
  await rm(temporary, { recursive: true, force: true })
})
let domainCount = 0

// Execute the real domain modules with imports removed at the AST boundary. No Electron,
// host config, model, network or filesystem implementation is loaded into these contexts.
const names = ['knowledge', 'workbench', 'runtime', 'media', 'maintenance', 'document']
const documentChildren = ['paperGeneration', 'paperExport', 'translationImport', 'paper', 'translation']
const sources = Object.fromEntries(await Promise.all([...names, ...documentChildren].map(async (name) => [name,
  await readFile(new URL(`../src/main/${name}Ipc.ts`, import.meta.url), 'utf8')
])))
const mainSource = await readFile(new URL('../src/main/index.ts', import.meta.url), 'utf8')
const preloadSource = await readFile(new URL('../src/preload/index.ts', import.meta.url), 'utf8')
const compiled = Object.fromEntries([...names, ...documentChildren].map((name) => {
  const ast = ts.createSourceFile(`${name}.ts`, sources[name], ts.ScriptTarget.Latest, true)
  const withoutImports = ast.statements.filter((node) => !ts.isImportDeclaration(node))
    .map((node) => node.getText(ast)).join('\n')
  return [name, ts.transpileModule(withoutImports, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  }).outputText]
}))
const plain = (value) => JSON.parse(JSON.stringify(value))
const fakeFs = () => new Proxy({}, { get: (_target, method) => async () => {
  throw new Error(`Unexpected filesystem operation: ${String(method)}`)
} })
const configuration = () => ({
  workspace: { roots: ['/allowed'], defaultRoot: '/default' }, project: '/old',
  defaults: { chat: { modelId: 'chat' }, translate: { modelId: 'translate' }, paper: { modelId: 'paper' } },
  llm: { pricing: { input: 2, output: 3 } }
})

function domain(name, overrides = {}, dependencies = {}) {
  const registered = new Map(), events = [], logs = [], pending = new Set()
  const authorities = new Set(dependencies.documentJobs ? [dependencies.documentJobs] : [])
  let disposing, closed = false
  const documentRoot = path.join(temporary, `domain-${++domainCount}`)
  class FixtureDocumentJobs extends (overrides.DocumentJobs ?? DocumentJobs) {
    init() {
      // Registration stays lazy, including the composition test's unused /fake-data authority.
      authorities.add(this)
      return super.init()
    }
    begin(input, controller) {
      // A paper handler may still be awaiting list/init when disposal aborts its registry.
      if (closed) controller.abort('user')
      return super.begin(input, controller)
    }
  }
  const state = {
    exports: {}, AbortController, AbortSignal, Buffer, setTimeout, clearTimeout, structuredClone, path: path.posix, fs: fakeFs(),
    dataDir: () => '/fake-data', cacheRoot: () => '/fake-cache',
    loadConfig: async () => configuration(), ensureDataDir: async () => {},
    randomUUID: () => 'isolated-id', ...overrides, DocumentJobs: FixtureDocumentJobs
  }
  vm.createContext(state)
  if (name === 'document' || documentChildren.includes(name)) {
    for (const child of documentChildren) {
      if (child !== name) vm.runInContext(compiled[child], state, { filename: `${child}Ipc.ts` })
    }
  }
  vm.runInContext(compiled[name], state, { filename: `${name}Ipc.ts` })
  const deps = {
    ipc: { handle(channel, handler) {
      assert.ok(!registered.has(channel), `duplicate domain channel ${channel}`)
      registered.set(channel, handler)
    } },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    shell: { openPath: async () => '', showItemInFolder() {} },
    getMainWindow: () => ({}),
    dataDir: () => name === 'document' ? documentRoot : '/fake-data', documentsDir: () => '/fake-documents',
    allowRead: (file) => file, isReadAllowed: () => false,
    getActiveTask: () => ({ id: null, busy: false, workspaceDir: '' }),
    applyConfigChange: async () => {},
    send: (channel, payload) => events.push({ channel, payload: plain(payload) }),
    log: (line) => logs.push(line), ...dependencies
  }
  const register = `register${name[0].toUpperCase()}${name.slice(1)}Ipc`
  state.exports[register](deps)
  const fixture = { state, deps, registered, events, logs, documentRoot,
    call: (channel, ...args) => {
      assert.ok(!closed, 'domain fixture is disposed')
      assert.ok(registered.has(channel), `missing domain channel ${channel}`)
      const result = registered.get(channel)(null, ...args)
      if (result && typeof result.then === 'function') {
        const settled = Promise.resolve(result)
        pending.add(settled)
        void settled.then(() => pending.delete(settled), () => pending.delete(settled))
      }
      return result
    },
    dispose: () => disposing ??= (async () => {
      closed = true
      for (const channel of ['paper:abort', 'translate:abort']) await registered.get(channel)?.(null)
      // Aborting only signals work; finalizers and already queued atomic writes still own the root.
      await Promise.allSettled([...pending])
      await Promise.all([...authorities].map((jobs) => jobs.flush()))
      fixtures.delete(fixture)
    })()
  }
  fixtures.add(fixture)
  return fixture
}

test('H-05 actual main composition registers every domain once without channel collisions', () => {
  const registered = new Set(), invoked = []
  const ipc = {
    handle(channel) { assert.ok(!registered.has(channel), `duplicate main channel ${channel}`); registered.add(channel) },
    on(channel) { assert.ok(!registered.has(channel)); registered.add(channel) }
  }
  const state = {
    ipcMain: ipc, dialog: {}, shell: {}, mainWindow: null,
    activeId: null, activeBusy: false, activeWorkspaceDir: '',
    send() {}, log() {}, allowRead: (file) => file, allowedReads: new Set(), dataDir: () => '/fake-data',
    applyConfigChange() {}, registerTaskResourceIpc, registerMcpIpc,
    trustedTaskSender: () => false, taskToolsChanged: async () => {},
    taskResourcesFor: async () => { throw new Error('registration must remain lazy') }, mcpManager: {},
    ...Object.fromEntries(names.map((name) => {
      const module = domain(name)
      const register = `register${name[0].toUpperCase()}${name.slice(1)}Ipc`
      return [register, (deps) => { invoked.push(name); module.state.exports[register](deps) }]
    }))
  }
  const ast = ts.createSourceFile('index.ts', mainSource, ts.ScriptTarget.Latest, true)
  const register = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'registerIpc')
  assert.ok(register)
  const capabilityRegister = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'registerTaskCapabilityIpc')
  assert.ok(capabilityRegister)
  const code = ts.transpileModule(`${capabilityRegister.getText(ast)}\n${register.getText(ast)}\nregisterIpc()`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
  }).outputText
  vm.runInNewContext(code, state)
  assert.deepEqual(invoked.sort(), [...names].sort())
  const bridgeChannels = new Set([...preloadSource.matchAll(/ipcRenderer\.(?:invoke|send)\(\s*['"]([^'"]+)/g)]
    .map((match) => match[1]))
  assert.deepEqual([...registered].sort(), [...new Set([...bridgeChannels, ...Object.values(TASK_RESOURCE_CHANNELS), 'sessions:active', 'paper:patch'])].sort())
  for (const channel of ['workbench:index', 'glossary:suggest', 'library:import', 'pi:builtin:oauth',
    'media:video:create', 'data:backup', 'paper:write', 'translate:export', 'sessions:patch', 'chat:send']) {
    assert.ok(registered.has(channel), `lost main channel ${channel}`)
  }
  assert.doesNotMatch(mainSource, /ipcMain\.handle\(\s*['"](?:glossary|snippet|library|projects|workbench|workspace|pi|media|diag|data|paths|trash|providers):/)
})

test('H-05 paper and translation register independently and compose exactly the same document channels', () => {
  const paper = domain('paper'), translation = domain('translation'), facade = domain('document')
  assert.ok([...paper.registered.keys()].every((channel) => /^(paper|templates):/.test(channel)))
  assert.ok([...translation.registered.keys()].every((channel) => /^(docs|translate|ocr|file):/.test(channel)))
  const combined = [...paper.registered.keys(), ...translation.registered.keys(), 'tasks:documentSaved', 'documentJobs:list', 'documentJobs:cancel']
  assert.equal(combined.length, 51)
  assert.equal(new Set(combined).size, combined.length)
  assert.deepEqual([...facade.registered.keys()].sort(), combined.sort())
})

test('H-05 document facade uses the injected durable authority and validates list targets before access', async () => {
  const jobs = new DocumentJobs(path.join(temporary, 'injected-authority'))
  const paperController = new AbortController(), translationController = new AbortController()
  await jobs.begin({ jobId: 'paper-authority', type: 'paper', id: 'target' }, paperController)
  await jobs.begin({ jobId: 'translation-authority', type: 'doc', id: 'target' }, translationController)
  const h = domain('document', { DocumentJobs: class { constructor() { throw new Error('injected authority must not be replaced') } } }, { documentJobs: jobs })
  for (const target of [null, {}, { type: 'task', id: 'target' }, { type: 'paper', id: 7 }, { type: 'paper', id: 'x'.repeat(201) }]) {
    await assert.rejects(h.call('documentJobs:list', target), /目标无效/)
  }
  assert.deepEqual((await h.call('documentJobs:list', { type: 'paper', id: 'target' })).map((row) => row.jobId), ['paper-authority'])
  assert.deepEqual((await h.call('documentJobs:list', { type: 'doc', id: 'target' })).map((row) => row.jobId), ['translation-authority'])
  assert.equal(await h.call('documentJobs:cancel', 'paper-authority'), true)
  assert.equal(paperController.signal.aborted, true)
  assert.equal(translationController.signal.aborted, false)
  assert.equal(await h.call('documentJobs:cancel', 'missing'), false)
  await jobs.finish('paper-authority', 'cancelled')
  await jobs.finish('translation-authority', 'done')
})

const tick = () => new Promise((resolve) => setImmediate(resolve))
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done }); return { promise, resolve } }
const runTaskFixture = async (request) => {
  const unregister = request.registerJob(request.jobId)
  const execution = { status: 'failed', taskRunId: 'task-fixture' }
  try {
    try {
      request.signal.throwIfAborted()
      execution.result = await request.work(execution.taskRunId)
      execution.status = request.signal.aborted ? 'cancelled' : 'done'
    } catch (error) {
      execution.status = request.signal.aborted ? 'cancelled' : 'failed'
      execution.error = String(error)
    }
    // Match runDocumentTask's lifecycle even though this fixture omits the TaskRun store.
    await request.finalize?.(execution)
    return execution
  } finally { unregister() }
}
const generationFixture = () => ({
  taskStore: () => ({}), runDocumentTask: runTaskFixture, jobStart: () => () => {},
  llmFor: (_cfg, ref) => ref
})
const paperRequest = (id = 'paper-1') => ({
  doc: { id, title: 'Fixture', lang: 'zh', sections: [{ id: 'section', title: 'Method', content: 'Original.' }] },
  sectionId: 'section'
})

test('H-05 cancelled fixture responses leave no delayed DocumentJobs persistence behind', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const jobs = new DocumentJobs(path.join(temporary, 'cancelled-fixture-lifecycle'))
  const persist = t.mock.method(jobs, 'persist')
  const started = deferred()
  const h = domain('document', {
    ...generationFixture(), paperOutcome() {}, paperTaskOutput() {},
    writeSection: async (_llm, _req, signal, delta) => {
      delta('Partial output')
      started.resolve()
      return new Promise((resolve) => signal.addEventListener('abort', () => resolve({ ok: false, text: '' }), { once: true }))
    }
  }, { documentJobs: jobs })
  const pending = h.call('paper:write', paperRequest('cancelled-fixture'))
  try {
    await started.promise
    await h.call('paper:abort')
    assert.equal((await pending).reason, 'user')
    const writes = persist.mock.callCount()
    t.mock.timers.tick(250)
    assert.equal(persist.mock.callCount(), writes, 'a settled IPC fixture must not leave its 250ms snapshot timer armed')
    assert.equal((await jobs.list({ type: 'paper', id: 'cancelled-fixture' }))[0].status, 'cancelled')
  } finally {
    await h.call('paper:abort')
    await pending
    const [job] = await jobs.list({ type: 'paper', id: 'cancelled-fixture' })
    if (job) await jobs.finish(job.jobId, 'cancelled')
    await jobs.flush()
    t.mock.timers.reset()
  }
})

test('H-05 fixture disposal drains aborted work, a fired snapshot chain and its next timer before removing the root', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const started = deferred(), aborted = deferred(), workerRelease = deferred()
  const writing = deferred(), writeRelease = deferred(), finalizing = deferred()
  let jobs, delta, blockWrite = false, disposed = false
  const h = domain('document', {
    ...generationFixture(), paperOutcome() {}, paperTaskOutput() {},
    DocumentJobs: class extends DocumentJobs { constructor(...args) { super(...args); jobs = this } },
    writeSection: async (_llm, _req, signal, onDelta) => {
      delta = onDelta
      delta('First')
      started.resolve()
      await new Promise((resolve) => signal.addEventListener('abort', () => { aborted.resolve(); resolve() }, { once: true }))
      await workerRelease.promise
      return { ok: false, text: '' }
    }
  })
  const snapshots = path.join(h.documentRoot, 'jobs', 'documents')
  const open = fs.open, finish = jobs.finish.bind(jobs)
  const persist = t.mock.method(jobs, 'persist')
  t.mock.method(jobs, 'finish', (...args) => { finalizing.resolve(); return finish(...args) })
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (blockWrite && path.dirname(file) === snapshots && file.endsWith('.tmp')) {
      blockWrite = false
      writing.resolve()
      await writeRelease.promise
    }
    return open(file, ...args)
  })
  const pending = h.call('paper:write', paperRequest('draining-fixture'))
  try {
    await started.promise
    blockWrite = true
    t.mock.timers.tick(250)
    await writing.promise
    delta(' second') // A second timer now coexists with the already fired atomic write.
    const disposal = h.dispose()
    assert.equal(h.dispose(), disposal, 'disposal must be idempotent')
    void disposal.then(() => { disposed = true }, () => {})
    await aborted.promise
    await tick()
    assert.equal(disposed, false, 'abort signals cannot replace waiting for worker cleanup')
    workerRelease.resolve()
    await finalizing.promise
    await tick()
    assert.equal(disposed, false, 'terminal flush must wait for the already fired persistence chain')
    writeRelease.resolve()
    await disposal
    assert.equal((await pending).reason, 'user')
    const [saved] = JSON.parse(await readFile(path.join(snapshots, 'snapshots.json'), 'utf8'))
    assert.equal(saved.status, 'cancelled')
    assert.equal(saved.text, 'First second')
    await rm(h.documentRoot, { recursive: true, force: true })
    const writes = persist.mock.callCount()
    t.mock.timers.tick(250)
    assert.equal(persist.mock.callCount(), writes, 'no timer can recreate the removed fixture root')
    await assert.rejects(fs.access(h.documentRoot), { code: 'ENOENT' })
    assert.throws(() => h.call('documentJobs:list', { type: 'paper', id: 'draining-fixture' }), /disposed/)
  } finally {
    workerRelease.resolve(); writeRelease.resolve()
    await h.dispose()
    await Promise.allSettled([pending])
    t.mock.timers.reset()
  }
})

test('H-05 facade cancellation stays inside its paper/translation registry and preserves event envelopes', async (t) => {
  let paperSignal
  const translations = []
  const h = domain('document', {
    ...generationFixture(), splitSegments: (text) => [text],
    writeSection: async (_llm, _req, signal, delta, status) => {
      paperSignal = signal; delta('Paper delta'); status('writing', 'write-job')
      return new Promise((resolve) => signal.addEventListener('abort', () => resolve({ ok: false, text: '' }), { once: true }))
    },
    translateSegments: async (_llm, _req, signal, callbacks) => {
      translations.push(signal)
      callbacks.onDelta(0, 'Translation delta', 7)
      return new Promise((resolve) => signal.addEventListener('abort', () => resolve([]), { once: true }))
    }, paperOutcome() {}, translationOutcome() {}, paperTaskOutput() {}, translationTaskOutput() {}
  })
  t.after(() => h.dispose())
  const paper = h.call('paper:write', paperRequest())
  const first = h.call('translate:run', { text: 'Source', target: '中文', jobId: 'tr-1' })
  for (let attempt = 0; attempt < 100 && !paperSignal; attempt++) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.ok(paperSignal)
  assert.equal(translations.length, 1)
  assert.equal((await h.call('translate:abort', 'tr-1')), true)
  assert.equal((await first).error, '已取消')
  assert.equal(paperSignal.aborted, false)
  const second = h.call('translate:run', { text: 'Source two', target: '中文', jobId: 'tr-2' })
  await tick()
  await h.call('paper:abort', 'paper-1:section')
  assert.equal((await paper).reason, 'user')
  assert.equal(translations[1].aborted, false)
  await h.call('translate:abort', 'tr-2')
  assert.equal((await second).error, '已取消')
  assert.ok(h.events.some((event) => event.channel === 'paper:delta' && event.payload.sectionId === 'section' && event.payload.text === 'Paper delta'))
  assert.ok(h.events.some((event) => event.channel === 'paper:status' && event.payload.jobId === 'write-job'))
  assert.ok(h.events.some((event) => event.channel === 'translate:delta' && event.payload.jobId === 'tr-1' && event.payload.seq === 7))
})

test('H-05 paper job replacement remains scoped to its registration instance', async (t) => {
  const signals = []
  const overrides = {
    ...generationFixture(), paperOutcome() {}, paperTaskOutput() {},
    writeSection: async (_llm, _req, signal) => {
      signals.push(signal)
      return new Promise((resolve) => signal.addEventListener('abort', () => resolve({ ok: false, text: '' }), { once: true }))
    }
  }
  const first = domain('paperGeneration', overrides), other = domain('paperGeneration', overrides)
  t.after(() => Promise.all([first.dispose(), other.dispose()]))
  const old = first.call('paper:write', paperRequest())
  const independent = other.call('paper:write', paperRequest())
  await tick()
  const replacement = first.call('paper:write', paperRequest())
  await tick()
  assert.equal(signals.length, 3)
  assert.equal((await old).reason, 'replaced')
  assert.equal(signals[1].aborted, false)
  assert.equal(signals[2].aborted, false, 'old job cleanup cannot remove the replacement')
  await first.call('paper:abort')
  assert.equal((await replacement).reason, 'user')
  assert.equal(signals[1].aborted, false)
  await other.call('paper:abort')
  await independent
})

test('H-05 translation subset preserves source indexes, model override, cache flag and concurrency', async () => {
  const calls = [], outputs = []
  const h = domain('translation', {
    ...generationFixture(),
    loadConfig: async () => ({ ...configuration(), translateConcurrency: 99 }),
    translateSegments: async (...args) => { calls.push(args); return ['译文三', '译文一'] },
    translationOutcome() {}, translationTaskOutput: (...args) => outputs.push(plain(args))
  })
  // Evaluate the output callback too; the fixture does not touch a TaskRun store.
  h.state.runDocumentTask = async (request) => {
    const result = await runTaskFixture(request)
    request.output(result.result)
    return result
  }
  const result = await h.call('translate:subset', {
    texts: ['Third', 'First'], sourceText: 'First\n\nSecond\n\nThird', outputIndexes: [2, 0],
    model: { modelId: 'override' }, bypassCache: true, target: '中文', jobId: 'subset'
  })
  assert.equal(result.ok, true)
  assert.equal(result.taskRunId, 'task-fixture')
  assert.deepEqual(plain(calls[0][0]), { modelId: 'override' })
  assert.deepEqual(plain(calls[0][1].segments), ['Third', 'First'])
  assert.equal(calls[0][1].bypassCache, true)
  assert.equal(calls[0][4], 8)
  assert.deepEqual(outputs, [['First\n\nSecond\n\nThird', ['译文三', '译文一'], [2, 0]]])
})

test('H-05 translation import retains one authorization boundary for binary reread and file OCR', async () => {
  const allowed = new Set(), reads = [], ocr = [], imported = []
  const h = domain('translationImport', {
    fs: { readFile: async (file) => { reads.push(file); return Buffer.from('fixture') } },
    extractText: async (file) => { imported.push(file); return { name: 'Fixture', text: 'Source' } },
    ocrImageFile: async (file) => { ocr.push(file); return { ok: true, text: 'OCR text' } }
  }, {
    allowRead: (file) => { allowed.add(path.posix.resolve(file)); return file },
    isReadAllowed: (file) => allowed.has(file)
  })
  assert.equal((await h.call('file:readBinary', '/unselected')).ok, false)
  assert.equal((await h.call('ocr:file', '/unselected')).ok, false)
  assert.deepEqual(reads, []); assert.deepEqual(ocr, [])
  assert.equal(await h.call('translate:import'), null, 'canceling the picker grants no file access')
  assert.equal(allowed.size, 0)
  assert.equal((await h.call('translate:importPath', '/selected')).text, 'Source')
  const bytes = await h.call('file:readBinary', '/selected')
  assert.equal(bytes.base64, Buffer.from('fixture').toString('base64'))
  assert.equal((await h.call('ocr:file', '/selected')).text, 'OCR text')
  assert.deepEqual(imported, ['/selected']); assert.deepEqual(reads, ['/selected']); assert.deepEqual(ocr, ['/selected'])
})

test('H-05 paper preview/export share document style overrides and honor injected output/runtime paths', async () => {
  const files = new Map(), removed = [], styles = []
  let destroyed = 0
  const doc = { title: 'Fixture', templateId: 'tpl', style: { fontSizePt: 15 } }
  const render = (kind, _doc, style, scope, format) => { styles.push(plain({ kind, style, scope, format })); return kind }
  const h = domain('paperExport', {
    fs: {
      mkdir: async () => {}, writeFile: async (file, value) => files.set(file, value),
      rm: async (file) => { removed.push(file); files.delete(file) }
    },
    findTemplate: async () => ({ style: { fontSizePt: 10, lineHeight: 2, marginMm: 25, fontFamily: 'Template font' } }),
    paperToPreviewHtml: (...args) => render('preview', ...args), paperToHtml: (...args) => render('html', ...args),
    paperToDocx: async (...args) => render('docx', ...args),
    paperToMarkdown: () => 'markdown', paperToLatex: (_doc, name) => `latex:${name}`, paperToBib: () => 'bibtex',
    formatMeta: (format) => ({ ext: format, label: format }), safeFileName: () => 'Fixture',
    BrowserWindow: class {
      webContents = { printToPDF: async () => Buffer.from('pdf-fixture') }
      async loadFile(file) { assert.equal(files.get(file), 'html') }
      destroy() { destroyed++ }
    }
  }, {
    dataDir: () => '/injected-data', documentsDir: () => '/injected-documents',
    dialog: { showSaveDialog: async (_owner, options) => {
      assert.equal(options.defaultPath, '/injected-documents/Fixture-APA.docx')
      return { canceled: false, filePath: '/delivery/dialog.docx' }
    } }
  })
  assert.equal(await h.call('paper:previewHtml', { doc, style: 'invalid', scope: 'invalid' }), 'preview')
  assert.equal((await h.call('paper:export', { doc, style: 'apa', format: 'docx' })).ok, true)
  for (const format of ['md', 'tex', 'bib', 'pdf']) {
    const result = await h.call('paper:exportTo', { doc, style: 'apa', format, scope: 'body', path: `/delivery/paper.${format}` })
    assert.equal(result.ok, true, format)
    if (format === 'tex') assert.equal(result.extra, '/delivery/paper.bib')
  }
  assert.equal(files.get('/delivery/paper.md'), 'markdown')
  assert.equal(files.get('/delivery/paper.tex'), 'latex:paper')
  assert.equal(files.get('/delivery/paper.bib'), 'bibtex')
  assert.equal(files.get('/delivery/dialog.docx'), 'docx')
  assert.equal(files.get('/delivery/paper.pdf').toString(), 'pdf-fixture')
  assert.equal(destroyed, 1)
  assert.equal(removed.length, 1)
  assert.match(removed[0], /^\/injected-data\/runtime\/export-\d+\.html$/)
  assert.deepEqual(styles[0], { kind: 'preview', style: 'gbt', scope: 'full',
    format: { fontSizePt: 15, lineHeight: 2, marginMm: 25, fontFamily: 'Template font' } })
  assert.deepEqual(styles[1].format, styles[0].format)
  assert.deepEqual(styles[2].format, styles[0].format)
})

test('knowledge glossary persistence sanitizes entries and preserves other project ownership', async () => {
  const files = new Map(), writes = [], ensured = []
  files.set('/fake-data/glossary-projects.json', JSON.stringify({ other: [{ src: 'keep', dst: '保留' }] }))
  const h = domain('knowledge', {
    ensureDataDir: async () => ensured.push(true),
    fs: {
      readFile: async (file) => { if (!files.has(file)) throw new Error('missing'); return files.get(file) },
      writeFile: async (file, raw) => { writes.push(file); files.set(file, raw) }
    }
  })
  assert.deepEqual(plain(await h.call('glossary:get')), [])
  assert.deepEqual(plain(await h.call('glossary:save', [{ src: ' DNA ', dst: ' 脱氧核糖核酸 ' }, { src: '', dst: 'drop' }])),
    [{ src: 'DNA', dst: '脱氧核糖核酸' }])
  await h.call('glossary:project:save', { projectId: ' p1 ', items: [{ src: ' RNA ', dst: ' 核糖核酸 ' }] })
  assert.deepEqual(plain(await h.call('glossary:project:get', 'p1')), [{ src: 'RNA', dst: '核糖核酸' }])
  assert.deepEqual(plain(await h.call('glossary:project:get', 'other')), [{ src: 'keep', dst: '保留' }])
  assert.equal(ensured.length, 2)
  assert.deepEqual(writes, ['/fake-data/glossary.json', '/fake-data/glossary-projects.json'])
})

test('knowledge malformed glossary roots retain empty-array/object fallback', async () => {
  for (const raw of ['broken JSON', 'false', 'null']) {
    const h = domain('knowledge', { fs: { readFile: async () => raw } })
    assert.deepEqual(plain(await h.call('glossary:get')), [])
    assert.deepEqual(plain(await h.call('glossary:project:get', 'p')), [])
  }
})

test('knowledge import preserves unique naming, origin and failure results', async () => {
  let entries = [{ src: 'a', dst: '甲' }], saved
  const h = domain('knowledge', {
    parseGlossaryFile: async (file, origin) => { assert.equal(file, origin); return entries },
    listLibs: async () => [{ source: 'imported', name: 'Terms' }, { source: 'imported', name: 'Terms (2)' }],
    saveLib: async (lib) => { saved = plain(lib); return [lib] }
  })
  const result = await h.call('glossary:lib:importPath', { file: '/imports/Terms.csv' })
  assert.equal(result.ok, true)
  assert.equal(saved.name, 'Terms (3)')
  assert.equal(saved.id, 'isolated-id')
  assert.equal(saved.origin, 'Terms.csv')
  assert.equal(saved.source, 'imported')
  entries = []
  assert.equal((await h.call('glossary:lib:importPath', { file: '/imports/empty.csv' })).ok, false)
  h.state.parseGlossaryFile = async () => { throw new Error('parse failure') }
  assert.match((await h.call('glossary:lib:importPath', { file: '/imports/bad.csv' })).error, /parse failure/)
  assert.equal((await h.call('glossary:lib:import')).canceled, true)
})

test('knowledge extraction replaces only its own previous job and keeps progress envelopes', async () => {
  const pending = [], requests = []
  const h = domain('knowledge', {
    fs: { readFile: async () => '[]' }, llmFor: (_cfg, ref) => ref,
    suggestGlossary: async (...args) => {
      requests.push(args); args[5](1, 2)
      return new Promise((resolve) => pending.push(resolve))
    }
  })
  const first = h.call('glossary:suggest', { text: 'one', target: '' })
  while (pending.length < 1) await new Promise((resolve) => setImmediate(resolve))
  const second = h.call('glossary:suggest', { text: 'two', target: 'English' })
  while (pending.length < 2) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(requests[0][4].aborted, true)
  assert.equal(requests[1][4].aborted, false)
  assert.equal(requests[0][2], '中文')
  assert.equal(requests[1][0].modelId, 'translate')
  pending[0]([]); pending[1]([{ src: 'x', dst: 'y' }])
  assert.equal((await first).ok, true)
  assert.equal((await second).items.length, 1)
  assert.deepEqual(h.events, Array.from({ length: 2 }, () => ({ channel: 'glossary:progress', payload: { done: 1, total: 2 } })))
  const isolated = domain('knowledge', {
    fs: { readFile: async () => '[]' }, llmFor: () => ({}),
    suggestGlossary: async () => { throw new Error('model unavailable') }
  })
  assert.equal((await isolated.call('glossary:suggest', { text: 'x' })).ok, false)
  assert.equal(requests[1][4].aborted, false)
})

test('knowledge snippet save wraps success and errors without changing the domain API', async () => {
  const h = domain('knowledge', {
    saveSnippet: async (input) => ({ ...input, id: 's1' }),
    listSnippets: async (projectId) => [{ projectId }], removeSnippet: async (id) => id
  })
  assert.deepEqual(plain(await h.call('snippet:save', { kind: 'quote', text: 'evidence' })),
    { ok: true, item: { id: 's1', kind: 'quote', text: 'evidence' } })
  assert.deepEqual(plain(await h.call('snippet:list', 'project')), [{ projectId: 'project' }])
  assert.equal(await h.call('snippet:remove', 3), '3')
  h.state.saveSnippet = async () => { throw new Error('write rejected') }
  assert.match((await h.call('snippet:save', {})).error, /write rejected/)
})

test('knowledge library import and lookup normalize arguments and retain cancel/empty behavior', async () => {
  const calls = []
  const h = domain('knowledge', {
    importBooks: async (files) => { calls.push(plain(files)); return { ok: true, added: [{ id: 'b' }], errors: [] } },
    searchBooks: (...args) => plain(args), readBookChunk: (...args) => plain(args),
    listBooks: async () => [{ id: 'b', title: 'Book' }], bookRef: (book) => ({ title: book.title })
  })
  assert.equal((await h.call('library:import')).canceled, true)
  assert.equal((await h.call('library:importPaths', [])).ok, false)
  assert.equal((await h.call('library:importPaths', [null, '/book.pdf', 42])).ok, true)
  assert.deepEqual(calls, [['/book.pdf', '42']])
  assert.deepEqual(await h.call('library:search', { query: 7 }), ['7', '', 30])
  assert.deepEqual(await h.call('library:read', { id: 'b' }), ['b', 0, 8])
  assert.deepEqual(plain(await h.call('library:ref', 'b')), { title: 'Book' })
  assert.equal(await h.call('library:ref', 'missing'), null)
  const noWindow = domain('knowledge', {}, { getMainWindow: () => null })
  assert.equal((await noWindow.call('library:import')).ok, false)
  assert.equal(await noWindow.call('file:pickText'), null)
})

test('workbench projection uses section caches and live task state rather than a registration snapshot', async () => {
  const sections = [], active = { id: 's', busy: true, workspaceDir: '/work' }
  let damaged = ['/bad.json']
  const h = domain('workbench', {
    listProjects: async () => [{ id: 'p' }],
    listSessions: async () => [{ id: 's', title: 'Task', projectId: 'p', workspaceDir: '/work/task', lastMessageAt: 12, updatedAt: 13 }],
    listDocs: async () => [{ id: 'd', name: 'Translation', segs: 2, chars: 9, updatedAt: 10 }],
    listPapers: async () => [{ id: 'r', title: 'Proposal', kind: 'proposal', sections: 3, chars: 100, updatedAt: 11 }],
    cachedIndex: async (section, read) => { sections.push(section); return read() },
    damagedFiles: () => damaged
  }, { getActiveTask: () => active })
  const first = plain(await h.call('workbench:index'))
  assert.deepEqual(sections, ['projects', 'sessions', 'docs', 'papers'])
  assert.deepEqual(first.items.map((row) => row.type), ['task', 'doc', 'paper'])
  assert.equal(first.items[0].status, 'running')
  assert.equal(first.items[0].lastMessageAt, 12)
  assert.equal(first.items[0].meta, 'task')
  assert.equal(first.items[1].meta, '2 段 · 9 字')
  assert.equal(first.items[2].meta, '开题 · 3 节 · 100 字')
  active.id = 'other'; active.busy = false
  assert.equal((await h.call('workbench:index')).items[0].status, undefined)
  assert.equal(h.events.length, 1)
  damaged = ['/second-bad.json']
  await h.call('workbench:index')
  assert.deepEqual(h.events.map((event) => event.payload.files), [['/bad.json'], ['/second-bad.json']])
})

test('workbench deleting a project detaches only matching task/document/paper ownership', async () => {
  const patches = []
  const h = domain('workbench', {
    deleteProject: async (id) => [{ deleted: id }],
    listSessions: async () => [{ id: 's', projectId: 'p' }, { id: 'safe', projectId: 'other' }],
    listDocs: async () => [{ id: 'd', projectId: 'p' }], listPapers: async () => [{ id: 'r', projectId: 'p' }],
    ...Object.fromEntries(['Session', 'Doc', 'Paper'].map((type) => [`patch${type}`, async (id, patch) => patches.push([type, id, plain(patch)])]))
  })
  assert.deepEqual(plain(await h.call('projects:delete', 'p')), [{ deleted: 'p' }])
  assert.deepEqual(patches, [['Session', 's', { projectId: '' }], ['Paper', 'r', { projectId: '' }], ['Doc', 'd', { projectId: '' }]])
})

test('workbench project selection applies configuration without taking ownership of the session', async () => {
  const cfg = configuration(), changes = [], saves = []
  const h = domain('workbench', {
    loadConfig: async () => cfg,
    saveConfig: async (patch) => { saves.push(patch); return { ...cfg, ...patch } }
  }, {
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: ['/chosen'] }) },
    applyConfigChange: async (prev, next) => changes.push([prev.project, next.project])
  })
  assert.equal((await h.call('project:pick')).project, '/chosen')
  assert.deepEqual(changes, [['/old', '/chosen']])
  assert.equal(await h.call('project:set', '/forbidden-by-existing-selection'), cfg)
  await h.call('project:set', '/allowed')
  assert.equal(saves.length, 2)
  assert.deepEqual(changes[1], ['/old', '/allowed'])
})

test('workbench directory listing keeps first-level filtering, sorting, cap and live workspace fallback', async () => {
  const roots = [], active = { workspaceDir: '/one' }
  const entry = (name, dir = false) => ({ name, isDirectory: () => dir })
  const h = domain('workbench', { fs: { readdir: async (root) => {
    roots.push(root)
    return [entry('z-dir', true), entry('.secret'), entry('node_modules', true), entry('out', true),
      ...Array.from({ length: 205 }, (_, i) => entry(`a-${String(i).padStart(3, '0')}`))]
  } } }, { getActiveTask: () => active })
  const first = await h.call('workspace:list')
  assert.equal(first.entries.length, 200)
  assert.equal(first.entries[0].name, 'z-dir')
  assert.equal(first.entries.some((row) => row.name.startsWith('.') || row.name === 'node_modules'), false)
  active.workspaceDir = '/two'
  await h.call('workspace:list')
  assert.deepEqual(roots, ['/one', '/two'])
  h.state.fs = { readdir: async () => { throw new Error('cannot list') } }
  assert.match((await h.call('workspace:list')).error, /cannot list/)
})

test('workbench v3 migration remains marker-idempotent, reassigns all item types and only fills missing directories', async () => {
  const writes = [], patches = [], backups = [], updates = []
  let marker = false
  const h = domain('workbench', {
    fs: {
      access: async () => { if (!marker) throw new Error('not migrated') },
      mkdir: async () => {}, copyFile: async (...args) => backups.push(args),
      writeFile: async (...args) => { writes.push(args); marker = true }
    },
    collapseDuplicates: async (move) => move('old-project', 'new-project'),
    listProjects: async () => [{ id: 'empty', workspaceDir: '' }, { id: 'owned', workspaceDir: '/own' }],
    updateProject: async (...args) => updates.push(plain(args)),
    ...Object.fromEntries(['Session', 'Doc', 'Paper'].flatMap((type) => [
      [`list${type === 'Session' ? 'Sessions' : type === 'Doc' ? 'Docs' : 'Papers'}`, async () => [{ id: type, projectId: 'old-project' }]],
      [`patch${type}`, async (...args) => patches.push([type, ...plain(args)])]
    ]))
  })
  await h.state.exports.migrateWorkbenchData(h.deps.log)
  await h.state.exports.migrateWorkbenchData(h.deps.log)
  assert.equal(backups.length, 2)
  assert.equal(patches.length, 3)
  assert.ok(patches.every((row) => row[2].projectId === 'new-project'))
  assert.deepEqual(updates, [['empty', { workspaceDir: '/old' }]])
  assert.equal(writes.length, 1)
  assert.equal(writes[0][0], '/fake-data/.migrated-v3')
})

test('runtime provider/auth handlers preserve normalization and do not load host authentication', async () => {
  const calls = []
  const h = domain('runtime', {
    fetchModels: async (request) => { calls.push(plain(request)); return { ok: true, models: [] } },
    saveBuiltinKey: async (...args) => calls.push(args), logoutBuiltin: async (id) => calls.push(id),
    loginBuiltinOAuth: async (id) => ({ ok: false, error: `denied ${id}` }),
    importBuiltinEnvKeys: async () => ({ imported: 2 })
  })
  assert.equal((await h.call('providers:fetchModels', { name: 'fake' })).ok, true)
  assert.deepEqual(calls[0], { baseUrl: '', apiFormat: 'openai', apiKey: '' })
  await h.call('pi:builtin:key', { providerId: 7, key: 12 })
  assert.deepEqual(calls[1], ['7', '12'])
  assert.equal((await h.call('pi:builtin:oauth', { providerId: 'fake' })).error, 'denied fake')
  await h.call('pi:builtin:logout', { providerId: 'fake' })
  assert.equal(calls[2], 'fake')
  assert.equal((await h.call('pi:builtin:env')).imported, 2)
})

test('runtime job resume selects translation versus paper configuration and keeps id conversion', async () => {
  const calls = []
  const h = domain('runtime', {
    listJobs: async () => [{ id: 't', task: 'translate' }, { id: 'p', task: 'paper' }],
    llmFor: (_cfg, ref) => ({ model: ref.modelId }),
    resumeJob: async (id, _cfg, llm) => { calls.push([id, plain(llm)]); return { ok: true } }
  })
  for (const id of ['t', 'p', 9]) assert.equal((await h.call('pi:resumeJob', id)).ok, true)
  assert.deepEqual(calls, [['t', { model: 'translate' }], ['p', { model: 'paper' }], ['9', { model: 'paper' }]])
})

test('runtime batch, metrics, usage and selftest delegate unchanged values and defaults', async () => {
  const calls = []
  const h = domain('runtime', {
    runBatch: async (_cfg, prompts, system) => { calls.push([plain(prompts), system]); return { ok: true } },
    queryMetrics: async (query) => query, queryTraces: async (query) => query,
    configurePricing: (pricing) => calls.push(plain(pricing)), readUsageSummary: async () => ({ total: 3 }),
    llmFor: (_cfg, ref) => ref, runSelfTest: async (llm) => [{ key: llm.modelId, ok: true }]
  })
  assert.equal((await h.call('batch:run', { prompts: [7, null], systemPrompt: 'system' })).ok, true)
  assert.deepEqual(calls[0], [['7', 'null'], 'system'])
  const query = { limit: 12 }
  assert.equal(await h.call('metrics:query', query), query)
  assert.equal(await h.call('traces:query', query), query)
  assert.deepEqual(plain(await h.call('pi:usage')), { total: 3 })
  assert.deepEqual(calls[1], { input: 2, output: 3 })
  assert.equal((await h.call('ai:selftest', 'invalid'))[0].key, 'paper')
  assert.equal((await h.call('ai:selftest', 'translate'))[0].key, 'translate')
})

test('media model catalog keeps custom models ahead of builtins and maps classifiers', async () => {
  const h = domain('media', {
    availableImageModels: async () => [{ provider: 'builtin', id: 'b', name: 'Builtin' }],
    availableClassifierModels: async () => [{ provider: 'classify', id: 'c', name: 'Classifier', secret: 'drop' }],
    listImageModels: () => [{ providerId: 'custom', model: 'm', label: 'Image', providerName: 'Own' }]
  })
  const catalog = plain(await h.call('pi:media:status'))
  assert.deepEqual(catalog.images.map((row) => row.source), ['custom', 'builtin'])
  assert.equal(catalog.images[0].name, 'Image（Own）')
  assert.deepEqual(catalog.classifiers, [{ provider: 'classify', id: 'c', name: 'Classifier' }])
})

test('media image/video submissions preserve request coercion and persisted job APIs', async () => {
  const requests = [], calls = []
  const h = domain('media', {
    generateImageVia: async (_cfg, request) => { requests.push(plain(request)); return { ok: true, path: '/image.png', ms: 1 } },
    createVideoJob: async (request) => { requests.push(plain(request)); return { id: 'video', ...request } },
    listVideoJobs: async (limit) => { calls.push(limit); return [] },
    getVideoJob: async (id) => ({ id }), cancelVideoJob: async (id) => id, retryVideoJob: async (id) => ({ id }), videoCaps: (id) => ({ id })
  })
  assert.equal((await h.call('media:image', { prompt: 8, providerId: 'own', size: '1024' })).ok, true)
  const job = await h.call('media:video:create', { prompt: 'movie', seconds: '6', mode: 'reference', images: ['a'], audios: 'not-an-array' })
  assert.equal(job.id, 'video')
  assert.deepEqual(requests[0], { prompt: '8', providerId: 'own', size: '1024' })
  assert.deepEqual(requests[1], { prompt: 'movie', seconds: 6, mode: 'reference', images: ['a'] })
  await h.call('media:video:list', 0)
  assert.deepEqual(calls, [30])
  assert.equal((await h.call('media:video:get', 9)).id, '9')
  assert.equal(await h.call('media:video:cancel', 9), '9')
  assert.equal((await h.call('media:video:retry', 9)).id, '9')
})

test('maintenance diagnostics clamp tail count and reject timestamp-only false status matches', async () => {
  const lines = [
    '[2026-12-06T00:00:00.403Z] healthy',
    '[2026-12-06T00:00:00.000Z] status 503 unavailable',
    '[2026-12-06T00:00:00.000Z] 连接超时',
    ...Array.from({ length: 70 }, (_, i) => `[timestamp] normal ${i}`)
  ]
  const h = domain('maintenance', { fs: { readFile: async () => lines.join('\n') } })
  const result = plain(await h.call('diag:logs', 2))
  assert.equal(result.ok, true)
  assert.equal(result.total, 73)
  assert.equal(result.text.split('\n').length, 50)
  assert.equal(result.fails.length, 2)
  assert.match(result.fails[0], /超时/)
  assert.equal(result.fails.some((line) => line.includes('healthy')), false)
  h.state.fs = { readFile: async () => { throw new Error('log missing') } }
  assert.equal((await h.call('diag:logs')).ok, false)
})

test('maintenance backup filters recursive exclusions and retains only newest ten snapshots', async () => {
  const removed = [], copied = []
  const h = domain('maintenance', { fs: {
    mkdir: async () => {},
    cp: async (src, dest, options) => {
      copied.push([src, dest])
      for (const name of ['logs', 'runtime', 'backups']) assert.equal(options.filter(`/fake-data/${name}/file`), false)
      assert.equal(options.filter('/fake-data/papers/file'), true)
    },
    readdir: async () => Array.from({ length: 12 }, (_, i) => `data-${i}`),
    stat: async (file) => ({ isDirectory: () => true, mtimeMs: Number(file.split('-').at(-1)) }),
    rm: async (file) => removed.push(file)
  } })
  const result = await h.call('data:backup')
  assert.equal(result.ok, true)
  assert.equal(copied[0][0], '/fake-data')
  assert.match(result.path, /^\/fake-data\/backups\/data-/)
  assert.deepEqual(removed, ['/fake-data/backups/data-0', '/fake-data/backups/data-1'])
})

test('maintenance backup failure returns error without deleting any retained snapshot', async () => {
  let removed = false
  const h = domain('maintenance', { fs: {
    mkdir: async () => {}, cp: async () => { throw new Error('copy failed') }, rm: async () => { removed = true }
  } })
  const result = await h.call('data:backup')
  assert.equal(result.ok, false)
  assert.match(result.error, /copy failed/)
  assert.equal(removed, false)
})

test('maintenance migration saves prior config only on success and returns the original report', async () => {
  const cfg = configuration(), saved = []
  let report = { ok: false, from: '/a', to: '/b', files: 0, error: 'failed' }
  const h = domain('maintenance', {
    loadConfig: async () => cfg, migrateDataRoot: async (target) => { assert.equal(target, '/b'); return report },
    saveConfig: async (value) => saved.push(value)
  })
  assert.equal(await h.call('paths:migrate', { target: '/b' }), report)
  assert.equal(saved.length, 0)
  report = { ...report, ok: true, files: 3, error: undefined }
  assert.equal(await h.call('paths:migrate', { target: '/b' }), report)
  assert.deepEqual(saved, [cfg])
})

test('maintenance shell and trash retain return values and delegate only through injected shell', async () => {
  const opened = [], revealed = [], calls = []
  const h = domain('maintenance', {
    restoreFromTrash: async (...args) => { calls.push(args); return true },
    purgeFromTrash: async (...args) => { calls.push(args); return false }, emptyTrash: async () => true,
    auditPaths: (roots) => ({ roots })
  }, { shell: {
    openPath: async (target) => { opened.push(target); return target === '/fail' ? 'cannot open' : '' },
    showItemInFolder: (target) => revealed.push(target)
  } })
  assert.equal(await h.call('config:openDataDir'), true)
  assert.deepEqual(opened, ['/fake-data'])
  assert.deepEqual(plain(await h.call('shell:openPath', '/fail')), { ok: false, error: 'cannot open' })
  assert.equal((await h.call('shell:reveal', '/outside-but-existing-policy-allows')).ok, true)
  assert.deepEqual(revealed, ['/outside-but-existing-policy-allows'])
  assert.equal(await h.call('trash:restore', { type: 'paper', id: 'r' }), true)
  assert.equal(await h.call('trash:purge', { type: 'doc', id: 'd' }), false)
  assert.deepEqual(calls, [['paper', 'r'], ['doc', 'd']])
  assert.deepEqual(plain(await h.call('paths:audit')), { roots: ['/allowed'] })
})
