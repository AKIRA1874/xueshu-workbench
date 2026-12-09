import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import { register, mock, srcPath } from './helpers/ts-loader.mjs'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-pi-migration-ipc-'))
const data = path.join(root, 'data')
process.env.XUESHU_DATA_ROOT = data
process.env.XUESHU_DATA_DIR = data
register()
mock(srcPath('main', 'config.ts'), 'export function dataDir() { return process.env.XUESHU_DATA_ROOT }')
const host = await import('../src/main/store.ts')
const { migratePiSession } = await import('../src/main/piSessionMigration.ts')
const { createPiSessionStore } = await import('../src/main/piSessionStore.ts')
const { SessionLifecycle } = await import('../src/main/sessionLifecycle.ts')
const { asUserFileOperation, isUserFileOperation, writeTextAtomic, setWriteGuard } = await import('../src/main/atomic.ts')
const sdk = createPiSessionStore({ dataDir: data })
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const assertFixtureWrite = (file) => assert.ok(path.resolve(file).startsWith(path.resolve(root) + path.sep), `fixture only: ${file}`)
setWriteGuard(assertFixtureWrite)
const source = await fs.readFile(new URL('../src/main/index.ts', import.meta.url), 'utf8')
const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true)
const registerIpc = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'registerIpc')
const code = ts.transpileModule(registerIpc.getText(ast), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done }); return { resolve, promise } }
let serial = 0
const fixture = async () => {
  const id = `ipc-migrate-${++serial}`
  const record = { id, title: id, project: '', projectId: '', workspaceDir: root, pinned: false, archived: false,
    createdAt: 1, updatedAt: 1, lastMessageAt: 1, messageCount: 0, messages: [], ui: [], rev: 1 }
  await fs.mkdir(path.join(data, 'sessions'), { recursive: true }); await fs.writeFile(path.join(data, 'sessions', `${id}.json`), JSON.stringify(record))
  return id
}
function harness(patch = {}) {
  const handlers = new Map(), workbench = new Map()
  const state = {
    path, fs, Buffer, Map, Set, Object, Number, String, Array, Promise, structuredClone,
    session: null, activeId: 'different-active-session', activeBusy: false, activeTurnRevision: 0,
    sessionOwners: new Map(), pendingConfirms: new Map(), persistChain: Promise.resolve(), activeUi: [],
    lifecycle: new SessionLifecycle(async () => assert.fail('migration fixture must not rebuild a runtime')),
    taskToolsDirty: false, refreshTaskTools: async () => {},
    flushPendingConfig: async () => {},
    migratePiSession, asUserFileOperation, writeTextAtomic, rollbackPiSessionRecord: host.rollbackPiSessionRecord, dataDir: () => data, readSession: host.readSession, writeSession: host.writeSession, listTasks: async () => [],
    activateStarts: 0, ensureStarts: 0, newStarts: 0,
    trustedTaskSender: (event) => event?.trusted === true,
    activateSession: async () => { state.activateStarts++; return { ui: [] } },
    ensureSession: async () => { state.ensureStarts++; throw new Error('fixture ensure stopped before runtime construction') },
    ensureDataDir: async () => { state.newStarts++; throw new Error('fixture new stopped before runtime construction') },
    loadConfig: async () => { throw new Error('fixture no config access') },
    registerWorkbenchIpc: ({ ipc }) => { ipc.handle('project:set', async () => { workbench.set('called', true) }) },
    ...Object.fromEntries(['TaskCapability', 'Knowledge', 'Runtime', 'Media', 'Maintenance', 'Document'].map((name) => [`register${name}Ipc`, () => {}])),
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn), on() {} },
    getProject() {}, applyConfigChange() {}, send() {}, log() {}, allowRead() {}, allowedReads: new Set(),
    mainWindow: null, dialog: {}, shell: {}, ...patch
  }
  vm.createContext(state); vm.runInContext(code, state); state.registerIpc()
  return { state, workbench, call: (channel, payload, event = { trusted: true }) => handlers.get(channel)(event, payload) }
}
after(async () => { setWriteGuard(null); await fs.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 30 }) })

test('B07 actual activation IPC holds historyMutation from first await to finally; conversion zero writes and failure releases', async () => {
  const id = await fixture(), entered = deferred(), gate = deferred()
  const h = harness({ activateSession: async () => { entered.resolve(); await gate.promise; throw new Error('fixture activation failed') } })
  const opening = h.call('sessions:activate', id)
  await entered.promise
  const result = await h.call('sessions:migrate-pi', { sessionId: id })
  assert.equal(result.code, 'BUSY'); assert.equal(result.ok, false)
  await assert.rejects(fs.stat(path.join(data, 'pi-sessions', id)), { code: 'ENOENT' })
  assert.equal(JSON.parse(await fs.readFile(path.join(data, 'sessions', `${id}.json`))).backend, undefined)
  gate.resolve(); await assert.rejects(opening, /activation failed/)
  assert.equal((await h.call('sessions:migrate-pi', { sessionId: id })).status, 'converted')
})

test('B07 actual conversion gate prevents activation/new/item task/implicit ensure/config/workbench from starting', async () => {
  const id = await fixture(), gate = deferred(), entered = deferred()
  const h = harness({ listTasks: async () => { entered.resolve(); await gate.promise; return [] } })
  const converting = h.call('sessions:migrate-pi', { sessionId: id })
  await entered.promise
  for (const [channel, payload] of [
    ['sessions:activate', id], ['sessions:new', {}], ['item:create', { type: 'task' }], ['sessions:fork', {}],
    ['chat:send', { text: 'must not run' }], ['chat:continue'], ['chat:retryTool', {}], ['chat:section', {}], ['chat:thinking', 'high'],
    ['chat:tool', {}], ['chat:notice', {}], ['chat:steer', {}], ['chat:followUp', {}], ['chat:reset'],
    ['config:save', {}], ['permission:set', 'full'], ['model:set', {}], ['model:default', {}], ['sessions:patch', { id }], ['project:set', root], ['sessions:delete', id]
  ]) {
    try {
      const result = await h.call(channel, payload)
      assert.equal(result?.ok, false, `${channel} must refuse`)
    } catch (error) { assert.match(error.message, /会话历史提交或切换中|任务运行或历史提交中/, channel) }
  }
  assert.equal((await h.call('tasks:resume', 'fixture-run')).ok, false)
  assert.equal(h.state.activateStarts, 0); assert.equal(h.state.newStarts, 0); assert.equal(h.state.ensureStarts, 0); assert.equal(h.workbench.size, 0)
  assert.equal((await h.call('sessions:migrate-pi', { sessionId: id })).code, 'BUSY')
  gate.resolve(); assert.equal((await converting).status, 'converted')
  await h.call('sessions:activate', id); assert.equal(h.state.activateStarts, 1)
})

test('B07 runtime creation already underway blocks conversion before writes and releases after failure', async (t) => {
  const id = await fixture(), entered = deferred(), gate = deferred()
  t.after(() => gate.resolve())
  const h = harness({ ensureSession: async () => { entered.resolve(); await gate.promise; throw new Error('fixture implicit creation failed') } })
  const pending = h.call('chat:section', { name: 'fixture', content: 'fixture' })
  await Promise.race([entered.promise, pending])
  assert.equal(h.state.lifecycle.isAdmitted(h.state.activeId), true, 'implicit creation retains admission while the runtime is pending')
  assert.equal((await h.call('sessions:migrate-pi', { sessionId: id })).code, 'BUSY')
  await assert.rejects(fs.stat(path.join(data, 'pi-sessions', id)), { code: 'ENOENT' })
  gate.resolve(); await assert.rejects(pending, /implicit creation failed/)
  assert.equal(h.state.lifecycle.isAdmitted(h.state.activeId), false, 'failed runtime creation releases admission')
  assert.equal((await h.call('sessions:migrate-pi', { sessionId: id })).ok, true)
})

test('B07 actual IPC rejects untrusted, busy, active, owner and pending approval without Pi import', async () => {
  const id = await fixture()
  for (const [patch, event, expected] of [
    [{}, { trusted: false }, 'UNTRUSTED_SENDER'], [{ activeBusy: true }, { trusted: true }, 'BUSY'],
    [{ activeId: id }, { trusted: true }, 'SESSION_OWNED'], [{ sessionOwners: new Map([[id, {}]]) }, { trusted: true }, 'SESSION_OWNED'],
    [{ pendingConfirms: new Map([['fixture-approval', { sessionId: id }]]) }, { trusted: true }, 'SESSION_OWNED']
  ]) {
    const result = await harness(patch).call('sessions:migrate-pi', { sessionId: id }, event)
    assert.equal(result.code, expected, JSON.stringify(result)); assert.equal(result.requiresReopen, true)
    await assert.rejects(fs.stat(path.join(data, 'pi-sessions', id)), { code: 'ENOENT' })
  }
})

test('B07 actual new IPC and failed migration release shared switch lock', async () => {
  const id = await fixture(), h = harness()
  await assert.rejects(h.call('sessions:new', {}), /new stopped/)
  const failed = await h.call('sessions:migrate-pi', { sessionId: 'not-found' }); assert.equal(failed.ok, false)
  assert.equal((await h.call('sessions:migrate-pi', { sessionId: id })).ok, true)
  await h.call('sessions:activate', id); assert.equal(h.state.activateStarts, 1)
})

test('B07 actual IPC typed export retains full new SDK history and never changes active page', async () => {
  const id = await fixture(), h = harness()
  assert.equal((await h.call('sessions:migrate-pi', { sessionId: id })).status, 'converted')
  const result = await h.call('sessions:migrate-pi', { sessionId: id, action: 'export-readable' })
  assert.equal(result.status, 'exported'); assert.equal(result.archive.files.length, 4)
  assert.equal(h.state.activeId, 'different-active-session'); assert.equal(h.state.activateStarts, 0); assert.equal(h.state.ensureStarts, 0)
})

test('B07 actual IPC rollback uses the shared mutation gate, preserves active page and releases after completion', async () => {
  const id = await fixture(), h = harness()
  const converted = await h.call('sessions:migrate-pi', { sessionId: id })
  assert.equal(converted.status, 'converted')
  const expected = { hostRev: converted.hostRev, hostSha256: converted.hostSha256, sdkSha256: converted.sdk.sha256, originalSha256: converted.sdk.originalSha256 }
  const gate = deferred(), entered = deferred()
  h.state.rollbackPiSessionRecord = async (...args) => { entered.resolve(); await gate.promise; return host.rollbackPiSessionRecord(...args) }
  const restoring = h.call('sessions:migrate-pi', { sessionId: id, action: 'rollback', expected })
  await entered.promise
  const overlapping = await h.call('sessions:migrate-pi', { sessionId: id, action: 'export-readable' })
  assert.equal(overlapping.code, 'BUSY')
  await assert.rejects(h.call('sessions:activate', id), /会话历史提交或切换中/)
  assert.equal(h.state.activateStarts, 0); assert.equal(h.state.activeId, 'different-active-session')
  gate.resolve()
  const result = await restoring
  assert.equal(result.status, 'rolled-back', JSON.stringify(result)); assert.equal((await host.readSession(id)).backend, 'legacy')
  await h.call('sessions:activate', id); assert.equal(h.state.activateStarts, 1)
})

test('B07 actual IPC rollback refuses owned sessions before changing the converted backend', async () => {
  const id = await fixture(), h = harness()
  const converted = await h.call('sessions:migrate-pi', { sessionId: id })
  const expected = { hostRev: converted.hostRev, hostSha256: converted.hostSha256, sdkSha256: converted.sdk.sha256, originalSha256: converted.sdk.originalSha256 }
  h.state.sessionOwners.set(id, {})
  assert.equal((await h.call('sessions:migrate-pi', { sessionId: id, action: 'rollback', expected })).code, 'SESSION_OWNED')
  assert.equal((await host.readSession(id)).backend, 'pi-session-manager')
  h.state.sessionOwners.clear()
  assert.equal((await h.call('sessions:migrate-pi', { sessionId: id, action: 'rollback', expected })).status, 'rolled-back')
})

const exportFiles = async (id) => {
  const paths = sdk.paths(id)
  return new Map(await Promise.all([
    ['host.json', path.join(data, 'sessions', `${id}.json`)],
    ['legacy.original.json', paths.originalFile], ['manifest.json', paths.manifestFile], ['session.jsonl', paths.sessionFile]
  ].map(async ([name, file]) => [name, await fs.readFile(file)])))
}
const assertExportSources = async (id, before) => {
  const after = await exportFiles(id)
  assert.deepEqual(after, before, 'native export must leave host, original, SDK history and manifest unchanged')
}
const assertExportReadback = async (filePath, id, before) => {
  const archive = JSON.parse(await fs.readFile(filePath, 'utf8'))
  assert.equal(archive.format, 'heimao-pi-readable-v1'); assert.equal(archive.sessionId, id)
  for (const [name, expected] of before) {
    const entry = archive.files.find((entry) => entry.name === name)
    assert.ok(entry, `missing preserved file ${name}`)
    const bytes = Buffer.from(entry.bytesBase64, 'base64')
    assert.deepEqual(bytes, expected); assert.equal(entry.sha256, hash(bytes)); assert.equal(entry.sha256, hash(expected))
  }
  return archive
}
const nativeHarness = (filePath, patch = {}) => {
  const picks = [], mainWindow = { isDestroyed: () => false }
  const h = harness({ mainWindow, dialog: { showSaveDialog: async (window, options) => {
    picks.push({ window, options }); return { canceled: false, filePath }
  } }, ...patch })
  return { ...h, picks, mainWindow }
}
const assertActiveUnchanged = (h) => {
  assert.equal(h.state.activeId, 'different-active-session'); assert.equal(h.state.activeBusy, false)
  assert.equal(h.state.activateStarts, 0); assert.equal(h.state.ensureStarts, 0); assert.equal(h.state.newStarts, 0)
  assert.deepEqual(h.state.activeUi, [])
}

test('B07 native export invokes save dialog, writes as user, and reads back exact original/host/manifest/all SDK branches with matching hashes', async () => {
  const id = await fixture(), filePath = path.join(root, 'exports', `${id}.json`), h = nativeHarness(filePath)
  assert.equal((await h.call('sessions:migrate-pi', { sessionId: id })).status, 'converted')
  const handle = await sdk.open(id)
  await handle.withWriter((manager) => {
    manager.appendMessage({ role: 'user', content: 'native export branch one', timestamp: 100 })
    manager.appendMessage({ role: 'user', content: 'native export branch two', timestamp: 101 })
  })
  await handle.rewind({ userTurnIndex: 1 }); handle.close()
  const before = await exportFiles(id)
  let userWrites = 0
  setWriteGuard((file) => {
    assertFixtureWrite(file)
    if (path.resolve(file) === path.resolve(filePath)) { assert.equal(isUserFileOperation(), true); userWrites++ }
  })
  let result
  try { result = await h.call('sessions:export-pi', { sessionId: id }) } finally { setWriteGuard(assertFixtureWrite) }
  assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(result.status, 'exported'); assert.equal(result.filePath, filePath)
  assert.equal(Object.hasOwn(result, 'archive'), false, 'IPC returns metadata/path rather than shipping the full preservation package to renderer')
  assert.equal(userWrites, 1); assert.equal(h.picks.length, 1); assert.equal(h.picks[0].window, h.mainWindow)
  assert.equal(h.picks[0].options.defaultPath, `${id}-session-preservation.json`)
  assert.deepEqual(JSON.parse(JSON.stringify(h.picks[0].options.filters)), [{ name: '会话保全包', extensions: ['json'] }])
  const archive = await assertExportReadback(filePath, id, before)
  assert.equal(archive.readability.sdkSnapshot, 'valid'); assert.equal(archive.readability.hostJson, 'valid')
  assert.match(Buffer.from(archive.files.find((entry) => entry.name === 'session.jsonl').bytesBase64, 'base64').toString(), /native export branch two/)
  assert.equal(archive.activeMessages.some((message) => message.content === 'native export branch two'), false, 'inactive branch remains preserved in raw SDK bytes')
  assertActiveUnchanged(h); await assertExportSources(id, before)
})

for (const picked of [{ canceled: true }, { canceled: false }]) test(`B07 native export ${picked.canceled ? 'cancel' : 'missing destination'} does not write or change active session`, async () => {
  const id = await fixture(), filePath = path.join(root, `${id}-cancelled.json`), h = nativeHarness(filePath, { dialog: { showSaveDialog: async () => picked } })
  await h.call('sessions:migrate-pi', { sessionId: id })
  const before = await exportFiles(id)
  let writes = 0
  h.state.writeTextAtomic = async () => { writes++; throw new Error('cancelled save must not write') }
  const result = await h.call('sessions:export-pi', { sessionId: id })
  assert.equal(result.ok, false); assert.equal(result.cancelled, true); assert.equal(result.filePath, undefined); assert.equal(writes, 0)
  assert.equal(Object.hasOwn(result, 'archive'), false)
  await assert.rejects(fs.stat(filePath), { code: 'ENOENT' }); assertActiveUnchanged(h); await assertExportSources(id, before)
})

test('B07 native export rejects an untrusted sender before dialog, user write or history access', async () => {
  const id = await fixture(), filePath = path.join(root, `${id}-untrusted.json`), h = nativeHarness(filePath)
  let migrations = 0, writes = 0
  h.state.migratePiSession = async () => { migrations++; throw new Error('untrusted must not read migration files') }
  h.state.writeTextAtomic = async () => { writes++; throw new Error('untrusted must not write') }
  const result = await h.call('sessions:export-pi', { sessionId: id }, { trusted: false })
  assert.equal(result.ok, false); assert.equal(result.code, 'UNTRUSTED_SENDER')
  assert.equal(migrations, 0); assert.equal(writes, 0); assert.equal(h.picks.length, 0); assertActiveUnchanged(h)
  await assert.rejects(fs.stat(filePath), { code: 'ENOENT' })
})

test('B07 native export saves a damaged host verbatim without restoring legacy .bak, while retaining new SDK history', async () => {
  const id = await fixture(), filePath = path.join(root, 'exports', `${id}-damaged.json`), h = nativeHarness(filePath)
  const original = await fs.readFile(path.join(data, 'sessions', `${id}.json`))
  await h.call('sessions:migrate-pi', { sessionId: id })
  const handle = await sdk.open(id)
  await handle.withWriter((manager) => manager.appendMessage({ role: 'user', content: 'post-conversion native preservation', timestamp: 100 })); handle.close()
  const damaged = Buffer.from('{fixture damaged host with invalid JSON\r\n')
  await fs.writeFile(path.join(data, 'sessions', `${id}.json`), damaged)
  const before = await exportFiles(id)
  const result = await h.call('sessions:export-pi', { sessionId: id })
  assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(result.filePath, filePath); assert.equal(result.hostRev, undefined); assert.equal(result.hostSha256, hash(damaged))
  const archive = await assertExportReadback(filePath, id, before)
  assert.equal(archive.readability.hostJson, 'invalid'); assert.equal(archive.readability.sdkSnapshot, 'valid')
  assert.match(Buffer.from(archive.files.find((entry) => entry.name === 'session.jsonl').bytesBase64, 'base64').toString(), /post-conversion native preservation/)
  assert.deepEqual(await fs.readFile(path.join(data, 'sessions', `${id}.json.bak`)), original)
  assertActiveUnchanged(h); await assertExportSources(id, before)
})

test('B07 native export reports atomic write failure without modifying source histories or existing destination', async () => {
  const id = await fixture(), filePath = path.join(root, 'exports', `${id}-write-fault.json`), h = nativeHarness(filePath)
  await h.call('sessions:migrate-pi', { sessionId: id })
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const destination = Buffer.from('existing fixture destination must remain intact')
  await fs.writeFile(filePath, destination)
  const before = await exportFiles(id)
  let attempted = false
  setWriteGuard((file) => {
    assertFixtureWrite(file)
    if (path.resolve(file) === path.resolve(filePath)) { attempted = true; assert.equal(isUserFileOperation(), true); throw new Error('fixture native export write denied') }
  })
  let result
  try { result = await h.call('sessions:export-pi', { sessionId: id }) } finally { setWriteGuard(assertFixtureWrite) }
  assert.equal(attempted, true); assert.equal(result.ok, false); assert.equal(result.code, 'EXPORT_WRITE_FAILED'); assert.match(result.error, /fixture native export write denied/)
  assert.equal(result.filePath, undefined); assert.deepEqual(await fs.readFile(filePath), destination)
  assertActiveUnchanged(h); await assertExportSources(id, before)
})

test('B07 native export readback detects a corrupted package instead of claiming saved success', async () => {
  const id = await fixture(), filePath = path.join(root, 'exports', `${id}-readback-fault.json`), h = nativeHarness(filePath)
  await h.call('sessions:migrate-pi', { sessionId: id })
  const before = await exportFiles(id)
  h.state.writeTextAtomic = async (...args) => {
    assert.equal(isUserFileOperation(), true)
    await writeTextAtomic(...args)
    await fs.writeFile(filePath, JSON.stringify({ format: 'fixture-corrupt-export' }))
  }
  const result = await h.call('sessions:export-pi', { sessionId: id })
  assert.equal(result.ok, false); assert.equal(result.code, 'EXPORT_WRITE_FAILED'); assert.match(result.error, /保全包回读不一致/)
  assert.equal(result.filePath, undefined); assertActiveUnchanged(h); await assertExportSources(id, before)
})

for (const mainWindow of [null, { isDestroyed: () => true }]) test(`B07 native export refuses ${mainWindow ? 'destroyed' : 'missing'} window before dialog or user write`, async () => {
  const id = await fixture(), filePath = path.join(root, `${id}-no-window.json`), h = nativeHarness(filePath, { mainWindow })
  await h.call('sessions:migrate-pi', { sessionId: id })
  const before = await exportFiles(id)
  const result = await h.call('sessions:export-pi', { sessionId: id })
  assert.equal(result.ok, false); assert.equal(result.code, 'WINDOW_UNAVAILABLE'); assert.equal(h.picks.length, 0)
  await assert.rejects(fs.stat(filePath), { code: 'ENOENT' }); assertActiveUnchanged(h); await assertExportSources(id, before)
})

test('B07 native export preserves raw bytes even when SDK validation fails, returning the original failure plus saved path', async () => {
  const id = await fixture(), filePath = path.join(root, 'exports', `${id}-raw-invalid-sdk.json`), h = nativeHarness(filePath)
  await h.call('sessions:migrate-pi', { sessionId: id })
  await fs.writeFile(sdk.paths(id).sessionFile, 'fixture corrupt SDK with exact raw bytes\r\n')
  await fs.writeFile(path.join(data, 'sessions', `${id}.json`), '{fixture damaged host and SDK')
  const before = await exportFiles(id)
  const result = await h.call('sessions:export-pi', { sessionId: id })
  assert.equal(result.ok, false); assert.equal(result.code, 'INVALID_FORMAT'); assert.equal(result.phase, 'export')
  assert.equal(result.filePath, filePath, 'raw preservation must remain available even without a valid SDK projection')
  assert.equal(h.picks.length, 1); assert.equal(Object.hasOwn(result, 'archive'), false)
  const archive = await assertExportReadback(filePath, id, before)
  assert.equal(archive.readability.sdkSnapshot, 'invalid'); assert.equal(archive.readability.hostJson, 'invalid')
  assert.equal(Object.hasOwn(archive, 'activeMessages'), false, 'do not fabricate a validated projection from corrupt SDK bytes')
  assertActiveUnchanged(h); await assertExportSources(id, before)
})

test('B07 native export returns an explicit dialog failure without attempting a user write or changing active state', async () => {
  const id = await fixture(), filePath = path.join(root, `${id}-dialog-fault.json`), h = nativeHarness(filePath, {
    dialog: { showSaveDialog: async () => { throw new Error('fixture native dialog failed') } }
  })
  await h.call('sessions:migrate-pi', { sessionId: id })
  const before = await exportFiles(id)
  let writes = 0
  h.state.writeTextAtomic = async () => { writes++; throw new Error('failed dialog must never write') }
  const result = await h.call('sessions:export-pi', { sessionId: id })
  assert.equal(result.ok, false); assert.equal(result.code, 'EXPORT_DIALOG_FAILED'); assert.match(result.error, /fixture native dialog failed/)
  assert.equal(result.filePath, undefined); assert.equal(writes, 0)
  await assert.rejects(fs.stat(filePath), { code: 'ENOENT' }); assertActiveUnchanged(h); await assertExportSources(id, before)
})

test('--pi-tests actual exit guard fails if any individual selftest fails', () => {
  const guard = source.match(/if \((!faux\.ok[^\n]+)\) \{\s*setTimeout\(\(\) => app\.exit\(1\)/)?.[1]
  assert.ok(guard)
  const evaluate = new Function('faux', 'compat', 'codemode', 'highLevel', `return ${guard}`)
  for (let failure = 0; failure < 4; failure++) assert.equal(evaluate(...Array.from({ length: 4 }, (_, index) => ({ ok: index !== failure }))), true)
  assert.equal(evaluate(...Array.from({ length: 4 }, () => ({ ok: true }))), false)
})
