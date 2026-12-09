import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { register, mock, srcPath } from './helpers/ts-loader.mjs'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-pi-migration-'))
const data = path.join(root, 'data')
process.env.XUESHU_DATA_ROOT = data
process.env.XUESHU_DATA_DIR = data
register()
mock(srcPath('main', 'config.ts'), 'export function dataDir() { return process.env.XUESHU_DATA_ROOT }')
const host = await import('../src/main/store.ts')
const { createPiSessionStore, PiSessionStore } = await import('../src/main/piSessionStore.ts')
const { migratePiSession } = await import('../src/main/piSessionMigration.ts')
const { TaskRunStore } = await import('../src/main/taskStore.ts')
const { createTaskRun } = await import('../src/shared/taskRun.ts')
const { uiFromTranscript } = await import('../src/shared/transcriptUi.ts')
const { serialize, setWriteGuard } = await import('../src/main/atomic.ts')
const sdk = createPiSessionStore({ dataDir: data })
const taskStore = new TaskRunStore(path.join(data, 'tasks'))
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }], timestamp: 100 })
const assistant = (text) => ({ role: 'assistant', content: [{ type: 'text', text }], timestamp: 101, api: 'openai-completions', provider: 'fixture', model: 'fixture', stopReason: 'stop', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } })
const side = (id) => path.join(data, 'sessions', `${id}.json`)
const services = (overrides = {}) => ({ dataDir: data, readSession: host.readSession, writeSession: host.writeSession, rollbackSession: host.rollbackPiSessionRecord, listTasks: (id) => taskStore.list(id), assertBoundary() {}, ...overrides })
const migrate = (id, overrides) => migratePiSession({ sessionId: id }, services(overrides))
const missing = async (file) => assert.rejects(fs.stat(file), { code: 'ENOENT' })
const assertImportedUi = async (record, original) => {
  const snapshot = await sdk.readSnapshot(record.id)
  const projected = uiFromTranscript(snapshot.uiMessages)
  assert.equal(projected.length, original.ui.length)
  const expected = original.ui.map((row, index) => ({ ...row, id: projected[index].id, entryId: projected[index].entryId,
    ...(projected[index].role === 'assistant' ? { usage: projected[index].usage } : {}) }))
  assert.deepEqual(JSON.parse(JSON.stringify(record.ui)), JSON.parse(JSON.stringify(expected)))
  for (const row of record.ui) assert.ok(snapshot.entries.some((entry) => entry.id === row.entryId && entry.type === 'message'))
}
const fixture = async (id, patch = {}) => {
  const messages = [user('fixture-question'), assistant('fixture-answer')]
  const ui = uiFromTranscript(messages)
  ui[0].attachments = ['fixture/image.png']; ui[0].source = { title: 'paper fixture', page: 2 }
  const record = { id, title: 'fixture', project: 'fixture-project', projectId: 'p-fixture', workspaceDir: root,
    model: { providerId: 'fixture-provider', modelId: 'fixture-model', thinking: 'high' }, pinned: false, archived: false,
    createdAt: 1, updatedAt: 2, lastMessageAt: 2, messageCount: ui.length, messages, ui, rev: 7,
    source: { kind: 'paper', id: 'paper-fixture' }, attachments: [{ path: 'fixture/reference.pdf' }], runtimeState: { disabledTools: ['write_file'] }, ...patch }
  const bytes = Buffer.from(JSON.stringify(record, null, '\t') + '\r\n')
  await fs.mkdir(path.dirname(side(id)), { recursive: true }); await fs.writeFile(side(id), bytes)
  return { record: JSON.parse(bytes.toString('utf8')), bytes }
}
setWriteGuard((file) => assert.ok(path.resolve(file).startsWith(path.resolve(data) + path.sep), `fixture only: ${file}`))
after(async () => { setWriteGuard(null); await fs.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 30 }) })

test('B07 real SDK import + real Store CAS preserves raw bytes, metadata and single authority; retry is idempotent', async () => {
  const id = 'success', source = await fixture(id)
  const result = await migrate(id)
  assert.equal(result.status, 'converted', JSON.stringify(result)); assert.equal(result.ok, true); assert.equal(result.requiresReopen, true)
  assert.deepEqual(result.source, { rev: 7, sha256: hash(source.bytes) }); assert.equal(result.hostRev, 8)
  assert.deepEqual(await fs.readFile(sdk.paths(id).originalFile), source.bytes)
  const read = await host.readSession(id), disk = JSON.parse(await fs.readFile(side(id), 'utf8'))
  assert.equal(disk.backend, 'pi-session-manager'); assert.equal(Object.hasOwn(disk, 'messages'), false)
  for (const key of ['model', 'runtimeState', 'source', 'attachments']) assert.deepEqual(read[key], source.record[key])
  await assertImportedUi(read, source.record)
  assert.deepEqual(read.messages, source.record.messages)
  const before = await fs.readFile(sdk.paths(id).sessionFile), metadata = await fs.readFile(side(id))
  const retry = await migrate(id)
  assert.equal(retry.status, 'already-pi'); assert.deepEqual(await fs.readFile(side(id)), metadata)
  assert.deepEqual(await fs.readFile(sdk.paths(id).sessionFile), before)
  console.log(JSON.stringify({ fixture: id, originalSha256: hash(source.bytes), sdkSha256: hash(before), hostSha256: hash(metadata), realModelCalls: 0, realToolCalls: 0 }))
})

test('B07 explicit sessionId and data root required; no implicit active conversion', async () => {
  for (const request of [{}, { sessionId: '../escape' }, { sessionId: 'x', action: 'rollback' }]) {
    const result = await migratePiSession(request, services())
    assert.equal(result.code, 'INVALID_REQUEST'); assert.equal(result.ok, false)
  }
})

test('B07 active owner/pending approval boundary refuses before any Pi write', async () => {
  const id = 'owned', source = await fixture(id)
  const result = await migrate(id, { assertBoundary() { throw Object.assign(new Error('fixture pending approval'), { code: 'SESSION_OWNED' }) } })
  assert.equal(result.code, 'SESSION_OWNED'); assert.deepEqual(await fs.readFile(side(id)), source.bytes)
  await missing(sdk.paths(id).directory)
})

for (const status of ['running', 'plan', 'paused', 'failed']) test(`B07 rejects ${status} TaskRun even with all recorded steps complete`, async () => {
  const id = `task-${status}`, source = await fixture(id)
  await taskStore.save({ ...createTaskRun({ id: `run-${id}`, sessionId: id, prompt: 'fixture', title: id, status }), steps: [{ id: 'done', index: 0, title: 'done', status: 'done' }] })
  const result = await migrate(id)
  assert.equal(result.code, 'OPEN_TASK'); assert.deepEqual(await fs.readFile(side(id)), source.bytes); await missing(sdk.paths(id).directory)
})

test('B07 corrupt task file fails closed rather than TaskRunStore tolerant empty list', async () => {
  const id = 'corrupt-task'; await fixture(id)
  const file = path.join(data, 'tasks', 'corrupt.json'); await fs.writeFile(file, '{')
  try { assert.equal((await migrate(id)).code, 'TASK_STATE_UNCERTAIN'); await missing(sdk.paths(id).directory) } finally { await fs.unlink(file) }
})

test('B07 closed TaskRun stays untouched and does not block migration', async () => {
  const id = 'closed-task'; await fixture(id)
  const run = createTaskRun({ id: 'closed-run', sessionId: id, prompt: 'fixture', title: id, status: 'done' })
  await taskStore.save(run)
  assert.equal((await migrate(id)).ok, true); assert.deepEqual(await taskStore.get(run.id), run)
})

for (const [label, patch, expected] of [
  ['runtime-context', { runtimeState: { disabledTools: [], context: { version: 1 } } }, 'UNSUPPORTED_RUNTIME'],
  ['runtime-queue', { runtimeState: { queueItems: [{ status: 'queued' }] } }, 'UNSUPPORTED_RUNTIME'],
  ['runtime-budget', { runtimeState: { budget: { runId: 'paused-run' } } }, 'UNSUPPORTED_RUNTIME'],
  ['runtime-codemode', { runtimeState: { codemodeStore: { x: 1 } } }, 'UNSUPPORTED_RUNTIME'],
  ['bad-ui', { ui: [{ id: 'u', role: 'user', content: 'unmatched attachment-bearing draft', tools: [], attachments: ['do-not-drop'] }] }, 'UI_REQUIRES_REVIEW'],
  ['bad-model', { model: { modelId: 'missing-provider' } }, 'UNSUPPORTED_MODEL'],
  ['no-cwd', { workspaceDir: '' }, 'CWD_REQUIRED'],
  ['new-schema', { schemaVersion: 99 }, 'UNSUPPORTED_SOURCE']
]) test(`B07 ${label} is explicitly rejected with source unchanged`, async () => {
  const source = await fixture(label, patch)
  assert.equal((await migrate(label)).code, expected)
  assert.deepEqual(await fs.readFile(side(label)), source.bytes); await missing(sdk.paths(label).directory)
})

test('B07 dangling calls in earlier assistant rounds and orphan results are refused without tool execution', async () => {
  for (const [id, messages, expected] of [
    ['dangling', [user('q'), { ...assistant(''), content: [{ type: 'toolCall', id: 'unresolved', name: 'write_file', arguments: { path: 'must-not-execute' } }] }, assistant('later answer')], 'DANGLING_TOOL_CALLS'],
    ['orphan', [user('q'), { role: 'toolResult', toolCallId: 'unknown', toolName: 'write_file', content: 'done' }], 'UNCERTAIN_TOOL_CALLS']
  ]) {
    const source = await fixture(id, { messages, ui: uiFromTranscript(messages) })
    assert.equal((await migrate(id)).code, expected); assert.deepEqual(await fs.readFile(side(id)), source.bytes); await missing(sdk.paths(id).directory)
  }
})

test('B07 successful completed tool-call history is imported, not executed', async () => {
  const id = 'completed-tool', messages = [user('q'), { ...assistant(''), content: [{ type: 'toolCall', id: 'complete', name: 'write_file', arguments: { path: 'must-not-execute' } }] }, { role: 'toolResult', toolCallId: 'complete', toolName: 'write_file', content: [{ type: 'text', text: 'fixture-only receipt' }], timestamp: 102 }, assistant('done')]
  await fixture(id, { messages, ui: uiFromTranscript(messages) })
  assert.equal((await migrate(id)).ok, true)
  assert.deepEqual((await host.readSession(id)).messages, messages)
})

for (const stage of ['backup', 'sdk-publish', 'host-cas']) test(`B07 fault at ${stage} retains original and retry succeeds with real disk Store`, async (t) => {
  const id = `fault-${stage}`, source = await fixture(id)
  const originalWrite = fs.writeFile.bind(fs), originalRename = fs.rename.bind(fs)
  let injected = false
  if (stage === 'backup') t.mock.method(fs, 'writeFile', async (file, ...args) => {
    if (!injected && String(file).endsWith('legacy.original.json')) { injected = true; throw new Error('fixture-backup-fault') }
    return originalWrite(file, ...args)
  })
  if (stage === 'sdk-publish') t.mock.method(fs, 'rename', async (from, to) => {
    if (!injected && path.resolve(String(to)) === path.resolve(sdk.paths(id).directory)) { injected = true; throw new Error('fixture-publish-fault') }
    return originalRename(from, to)
  })
  const result = await migrate(id, stage === 'host-cas' ? { writeSession: async (...args) => {
    setWriteGuard((file) => { if (path.resolve(file) === path.resolve(side(id))) throw new Error('fixture-cas-write-fault') })
    try { return await host.writeSession(...args) } finally { setWriteGuard(null) }
  } } : undefined)
  t.mock.restoreAll()
  assert.equal(result.ok, false, JSON.stringify(result)); assert.deepEqual(await fs.readFile(side(id)), source.bytes)
  const stillReadable = await host.readSession(id)
  assert.equal(stillReadable.backend ?? 'legacy', 'legacy'); assert.deepEqual(stillReadable.messages, source.record.messages)
  if (stage === 'host-cas') assert.deepEqual(await fs.readFile(sdk.paths(id).originalFile), source.bytes)
  assert.equal((await migrate(id)).status, 'converted')
  assert.deepEqual(await fs.readFile(sdk.paths(id).originalFile), source.bytes)
})

test('B07 durable import before interrupted return retries by original hash/rev without replay', async (t) => {
  const id = 'after-import', source = await fixture(id)
  const original = PiSessionStore.prototype.importLegacy
  t.mock.method(PiSessionStore.prototype, 'importLegacy', async function(input) { const handle = await original.call(this, input); handle.close(); throw new Error('fixture interrupted after import') })
  assert.equal((await migrate(id)).ok, false)
  t.mock.restoreAll()
  const before = await fs.readFile(sdk.paths(id).sessionFile)
  assert.deepEqual(await fs.readFile(side(id)), source.bytes)
  assert.equal((await migrate(id)).status, 'converted'); assert.deepEqual(await fs.readFile(sdk.paths(id).sessionFile), before)
})

test('B07 source metadata or rev change after interrupted import rejects retry even with identical messages', async () => {
  for (const [id, patch] of [['source-rev', { rev: 8 }], ['source-metadata', { title: 'different source title' }]]) {
    const source = await fixture(id)
    assert.equal((await migrate(id, { writeSession: async () => ({ ok: false, rev: 99 }) })).code, 'CAS_CONFLICT')
    const log = await fs.readFile(sdk.paths(id).sessionFile)
    const changed = Buffer.from(JSON.stringify({ ...source.record, ...patch }))
    await fs.writeFile(side(id), changed)
    assert.equal((await migrate(id)).code, 'SOURCE_CHANGED')
    assert.deepEqual(await fs.readFile(side(id)), changed); assert.deepEqual(await fs.readFile(sdk.paths(id).originalFile), source.bytes); assert.deepEqual(await fs.readFile(sdk.paths(id).sessionFile), log)
  }
})

test('B07 uncoordinated source write during import is detected; no host backend commit occurs', async (t) => {
  const id = 'source-race', source = await fixture(id)
  const original = PiSessionStore.prototype.importLegacy
  t.mock.method(PiSessionStore.prototype, 'importLegacy', async function(input) { const handle = await original.call(this, input); await fs.writeFile(side(id), JSON.stringify({ ...source.record, rev: 9 })); return handle })
  const result = await migrate(id); t.mock.restoreAll()
  assert.equal(result.code, 'SOURCE_CHANGED'); assert.equal(JSON.parse(await fs.readFile(side(id))).rev, 9)
  assert.deepEqual(await fs.readFile(sdk.paths(id).originalFile), source.bytes)
})

test('B07 actual Store CAS serializes a concurrent metadata writer after conversion and rejects stale rev', async () => {
  const id = 'serialized-cas', source = await fixture(id)
  let release, started
  const gate = new Promise((resolve) => { release = resolve }), entered = new Promise((resolve) => { started = resolve })
  let checks = 0
  const converting = migrate(id, { listTasks: async (sid) => { if (++checks === 1) { started(); await gate } return taskStore.list(sid) } })
  await entered
  const writer = host.writeSession({ ...source.record, title: 'stale writer' }, 7)
  release()
  assert.equal((await converting).status, 'converted'); assert.deepEqual(await writer, { ok: false, rev: 8 })
  assert.equal((await host.readSession(id)).title, source.record.title)
})

test('B07 post-commit error reports committed-needs-review and never reverses backend', async () => {
  const id = 'after-commit', source = await fixture(id)
  const result = await migrate(id, { writeSession: async (...args) => { await host.writeSession(...args); throw new Error('fixture return interrupted after CAS') } })
  assert.equal(result.status, 'committed-needs-review'); assert.equal(result.ok, false)
  assert.equal((await host.readSession(id)).backend, 'pi-session-manager')
  const handle = await sdk.open(id); await handle.withWriter((manager) => manager.appendMessage(user('new SDK history'))); handle.close()
  const log = await fs.readFile(sdk.paths(id).sessionFile)
  assert.equal((await migrate(id)).status, 'already-pi')
  assert.deepEqual(await fs.readFile(sdk.paths(id).sessionFile), log); assert.deepEqual(await fs.readFile(sdk.paths(id).originalFile), source.bytes)
})

test('B07 advanced SDK history or branches cannot silently commit/replay; explicit read export preserves all bytes', async () => {
  const id = 'advanced', source = await fixture(id)
  assert.equal((await migrate(id, { writeSession: async () => ({ ok: false, rev: 7 }) })).ok, false)
  const handle = await sdk.open(id)
  await handle.withWriter((manager) => { manager.appendMessage(user('SDK ADDED')); manager.appendMessage(assistant('SDK NEW ANSWER')) })
  const target = handle.locateTurn({ userTurnIndex: 1 }); await handle.rewind({ entryId: target.userEntryId }); handle.close()
  const bytes = await fs.readFile(sdk.paths(id).sessionFile), manifest = await fs.readFile(sdk.paths(id).manifestFile)
  assert.equal((await migrate(id)).code, 'SDK_HISTORY_ADVANCED')
  assert.deepEqual(await fs.readFile(side(id)), source.bytes)
  const exported = await migratePiSession({ sessionId: id, action: 'export-readable' }, services())
  assert.equal(exported.status, 'exported', JSON.stringify(exported))
  const files = new Map(exported.archive.files.map((file) => [file.name, Buffer.from(file.bytesBase64, 'base64')]))
  assert.deepEqual(files.get('legacy.original.json'), source.bytes); assert.deepEqual(files.get('session.jsonl'), bytes)
  assert.deepEqual(files.get('manifest.json'), manifest); assert.deepEqual(files.get('host.json'), source.bytes)
  assert.match(files.get('session.jsonl').toString(), /SDK ADDED|SDK NEW ANSWER/)
  for (const file of exported.archive.files) assert.equal(hash(Buffer.from(file.bytesBase64, 'base64')), file.sha256)
  assert.deepEqual(await fs.readFile(sdk.paths(id).sessionFile), bytes)
})

test('B07 converted metadata corruption cannot restore legacy backup via read/list/patch/write, even in a fresh process; export retains new SDK branches', async () => {
  const id = 'converted-metadata-damaged', source = await fixture(id)
  await host.readSession(id) // Prime atomic.ts lastGood with legacy before conversion.
  assert.equal((await migrate(id)).status, 'converted')
  assert.deepEqual(await fs.readFile(`${side(id)}.bak`), source.bytes, 'actual first CAS backup is legacy; do not hide the crash window with a second write')
  const handle = await sdk.open(id)
  await handle.withWriter((manager) => { manager.appendMessage(user('POST-CONVERSION SDK HISTORY')); manager.appendMessage(assistant('POST-CONVERSION SDK ANSWER')) })
  const target = handle.locateTurn({ userTurnIndex: 1 }); await handle.rewind({ entryId: target.userEntryId }); handle.close()
  const log = await fs.readFile(sdk.paths(id).sessionFile), manifest = await fs.readFile(sdk.paths(id).manifestFile)
  const damaged = Buffer.from('{fixture damaged converted primary')
  await fs.writeFile(side(id), damaged)
  for (const job of [() => host.readSession(id), () => host.patchSession(id, { title: 'must not patch legacy' }), () => host.writeSession({ ...source.record, backend: 'legacy' }, 7)]) {
    await assert.rejects(job(), (error) => error.code === 'PI_METADATA_RECOVERY_REQUIRED')
    assert.deepEqual(await fs.readFile(side(id)), damaged)
  }
  assert.equal((await host.listSessions()).some((record) => record.id === id), false)
  assert.deepEqual(await fs.readFile(side(id)), damaged, 'metadata list must not invoke generic legacy recovery first')
  const child = `
    import assert from 'node:assert/strict';
    const { register, mock, srcPath } = await import(${JSON.stringify(new URL('./helpers/ts-loader.mjs', import.meta.url).href)});
    register(); mock(srcPath('main', 'config.ts'), 'export function dataDir() { return process.env.XUESHU_DATA_ROOT }');
    const host = await import(${JSON.stringify(new URL('../src/main/store.ts', import.meta.url).href)});
    const id = ${JSON.stringify(id)};
    let code; try { await host.readSession(id) } catch(error) { code = error.code }
    assert.equal(code, 'PI_METADATA_RECOVERY_REQUIRED');
    assert.equal((await host.listSessions()).some(record => record.id === id), false);
    await assert.rejects(host.patchSession(id, {title:'must not recover'}), error => error.code === 'PI_METADATA_RECOVERY_REQUIRED');
    console.log(JSON.stringify({freshProcessRead: code, listed: false, legacyReplay: false}));
  `
  const childResult = JSON.parse(execFileSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', child], { cwd: root, env: { ...process.env, XUESHU_DATA_ROOT: data, XUESHU_DATA_DIR: data }, encoding: 'utf8' }).trim())
  assert.equal(childResult.freshProcessRead, 'PI_METADATA_RECOVERY_REQUIRED')
  assert.deepEqual(await fs.readFile(side(id)), damaged)
  const exported = await migratePiSession({ sessionId: id, action: 'export-readable' }, services())
  assert.equal(exported.status, 'exported', JSON.stringify(exported)); assert.equal(exported.archive.readability.hostJson, 'invalid'); assert.equal(exported.archive.readability.sdkSnapshot, 'valid')
  const files = new Map(exported.archive.files.map((entry) => [entry.name, Buffer.from(entry.bytesBase64, 'base64')]))
  assert.deepEqual(files.get('host.json'), damaged); assert.deepEqual(files.get('legacy.original.json'), source.bytes); assert.deepEqual(files.get('session.jsonl'), log)
  assert.match(files.get('session.jsonl').toString(), /POST-CONVERSION SDK HISTORY/)
  assert.deepEqual(await fs.readFile(sdk.paths(id).sessionFile), log); assert.deepEqual(await fs.readFile(sdk.paths(id).manifestFile), manifest)
  assert.deepEqual(await fs.readFile(`${side(id)}.bak`), source.bytes)
  console.log(JSON.stringify({fixture:id, originalSha256:hash(source.bytes), sdkWithNewBranchSha256:hash(log), damagedHostSha256:hash(damaged), exportedSDKHash:exported.archive.files.find(entry => entry.name === 'session.jsonl').sha256, freshProcess:childResult}))
})

test('B07 invalid SDK export returns an explicit failure plus every available raw file and no fabricated readable projection', async () => {
  const id = 'invalid-sdk-export', source = await fixture(id)
  assert.equal((await migrate(id)).ok, true)
  const corrupt = Buffer.from('fixture-corrupt-sdk\n')
  await fs.writeFile(sdk.paths(id).sessionFile, corrupt); await fs.writeFile(side(id), '{broken-host')
  const result = await migratePiSession({ sessionId: id, action: 'export-readable' }, services())
  assert.equal(result.ok, false); assert.equal(result.phase, 'export'); assert.equal(result.archive.readability.sdkSnapshot, 'invalid'); assert.equal(result.archive.readability.hostJson, 'invalid')
  assert.equal(Object.hasOwn(result.archive, 'activeMessages'), false)
  const files = new Map(result.archive.files.map((entry) => [entry.name, Buffer.from(entry.bytesBase64, 'base64')]))
  assert.deepEqual(files.get('session.jsonl'), corrupt); assert.deepEqual(files.get('legacy.original.json'), source.bytes)
  assert.equal(files.get('host.json').toString(), '{broken-host'); assert.equal(result.archive.files.length, 4)
  assert.equal(await fs.readFile(side(id), 'utf8'), '{broken-host'); assert.deepEqual(await fs.readFile(sdk.paths(id).sessionFile), corrupt)
})

test('M12 legacy branch metadata remains attached to its own imported history across conversion, reopen and retry', async () => {
  const parentId = 'm12-legacy-parent', childId = 'm12-legacy-branch'
  const parent = await fixture(parentId)
  const messages = [user('legacy branch question'), assistant('legacy branch answer')]
  const child = await fixture(childId, { parentId, branchAt: { parentMessageId: 'legacy-parent-message', userTurnIndex: 0, userCount: 1 }, messages, ui: uiFromTranscript(messages) })
  const result = await migrate(childId)
  assert.equal(result.status, 'converted', JSON.stringify(result))
  const reopened = await host.readSession(childId)
  assert.equal(reopened.parentId, parentId); assert.deepEqual(reopened.branchAt, child.record.branchAt)
  assert.deepEqual(reopened.messages, child.record.messages); await assertImportedUi(reopened, child.record)
  const listed = (await host.listSessions()).find((entry) => entry.id === childId)
  assert.equal(listed.parentId, parentId); assert.deepEqual(listed.branchAt, child.record.branchAt)
  assert.deepEqual(await fs.readFile(side(parentId)), parent.bytes, 'importing the child must not convert or rewrite the parent')
  await missing(sdk.paths(parentId).directory)
  const before = await fs.readFile(sdk.paths(childId).sessionFile)
  assert.equal((await migrate(childId)).status, 'already-pi')
  assert.deepEqual(await fs.readFile(sdk.paths(childId).sessionFile), before)
  assert.deepEqual(await fs.readFile(sdk.paths(childId).originalFile), child.bytes)
})

async function usageForkFixture(id, { own = false, userOnly = false } = {}) {
  const parentId = `${id}-parent`
  const inheritedUsage = { input: 113, output: 29, cacheRead: 17, cacheWrite: 7, totalTokens: 166,
    cost: { input: 0.011, output: 0.007, cacheRead: 0.003, cacheWrite: 0.005, total: 0.026 } }
  const parentMessages = [user('inherited question'), { ...assistant('inherited answer'), usage: inheritedUsage },
    user('parent-only later question'), assistant('parent-only answer')]
  const parent = await fixture(parentId, { messages: parentMessages, ui: uiFromTranscript(parentMessages) })
  const messages = parentMessages.slice(0, userOnly ? 1 : 2)
  if (own) messages.push(user('child own question'), { ...assistant('child own answer'), usage: {
    input: 53, output: 19, cacheRead: 23, cacheWrite: 5, totalTokens: 100,
    cost: { input: 0.005, output: 0.002, cacheRead: 0.001, cacheWrite: 0.001, total: 0.009 } } })
  const child = await fixture(id, { parentId, branchAt: { parentMessageId: parent.record.ui[userOnly ? 0 : 1].id, userTurnIndex: 0, userCount: 1 },
    messages, ui: uiFromTranscript(messages).map(({ usage, ...row }) => row) })
  assert.equal((await host.writeSession(child.record, child.record.rev)).ok, true, 'legacy fork is saved through real Store before conversion')
  return { parentId, parent, child: await host.readSession(id), childBytes: await fs.readFile(side(id)), inheritedUsage }
}

test('C16 verified legacy fork conversion excludes inherited usage across reopen without recharging', async () => {
  const id = 'c16-usage-fork', f = await usageForkFixture(id)
  const result = await migrate(id)
  assert.equal(result.status, 'converted', JSON.stringify(result))
  const snapshot = await sdk.readSnapshot(id), inherited = snapshot.manifest.import.inheritedUsage
  assert.equal(inherited.messageCount, 2)
  assert.equal(inherited.throughEntryId, snapshot.entries[1].id)
  assert.equal(inherited.parentSid, f.parentId)
  assert.equal(inherited.parentOriginalFingerprint, hash(f.parent.bytes))
  assert.equal(snapshot.manifest.forkedFrom, undefined, 'legacy lineage never fabricates an SDK parent identity')
  assert.deepEqual(snapshot.messages, f.child.messages)
  assert.deepEqual(snapshot.messages[1].usage, f.inheritedUsage)
  assert.deepEqual(await fs.readFile(sdk.paths(id).originalFile), f.childBytes)
  assert.deepEqual(await fs.readFile(path.join(sdk.paths(id).directory, inherited.parentOriginalFile)), f.parent.bytes)
  const code = `
    import assert from 'node:assert/strict';
    import { promises as fs } from 'node:fs';
    import path from 'node:path';
    const { installFakeModel } = await import(${JSON.stringify(new URL('./helpers/fakeModel.mjs', import.meta.url).href)});
    const fake = await installFakeModel();
    fake.model = { ...fake.model, provider: 'fixture', id: 'fixture' };
    const { DEFAULT_CONFIG } = await import(${JSON.stringify(new URL('../src/main/config.ts', import.meta.url).href)});
    const { ChatSession } = await import(${JSON.stringify(new URL('../src/engine/session.ts', import.meta.url).href)});
    const { createPiSessionStore } = await import(${JSON.stringify(new URL('../src/main/piSessionStore.ts', import.meta.url).href)});
    const store = createPiSessionStore({dataDir:process.env.XUESHU_DATA_ROOT});
    const open = async () => {
      const handle = await store.open(${JSON.stringify(id)});
      const session = new ChatSession({...DEFAULT_CONFIG,permission:'full',runtime:{...DEFAULT_CONFIG.runtime,telemetry:false}},
        {onDelta(){},onToolStart(){},onToolEnd(){},onDone(){},onConfirm:async()=>true},()=>{},[],[${JSON.stringify(root)}],${JSON.stringify(id)},[],'','',{
          sessionManager:handle.manager,inheritedUsageThrough:handle.manifest.import.inheritedUsage.throughEntryId,
          withWriter:operation=>handle.withWriter(()=>operation()),close:()=>handle.close()});
      await session.ready(); session.high.settingsManager.applyOverrides({compaction:{enabled:false},retry:{enabled:false}});
      return session;
    };
    const zero={input:0,output:0,cacheRead:0,cacheWrite:0};
    let session=await open(); assert.deepEqual(session.sessionUsage,zero); await session.dispose();
    session=await open(); assert.deepEqual(session.sessionUsage,zero); assert.equal(fake.requests.length,0);
    const own={input:53,output:19,cacheRead:23,cacheWrite:5};
    fake.queue=[{text:'child-only new response',usage:{...own,totalTokens:100}}];
    await session.prompt('new child request'); await session.waitForIdle(); assert.deepEqual(session.sessionUsage,own); await session.dispose();
    const ledger=path.join(process.env.XUESHU_DATA_ROOT,'pi','costs.jsonl');
    const before=await fs.readFile(ledger);
    const rows=before.toString().trim().split('\\n').map(line=>JSON.parse(line));
    assert.equal(rows.length,1); assert.equal(rows[0].sessionId,${JSON.stringify(id)});
    session=await open(); assert.deepEqual(session.sessionUsage,own); await session.dispose();
    assert.deepEqual(await fs.readFile(ledger),before); assert.equal(fake.requests.length,1);
    console.log(JSON.stringify({initial:zero,reopened:own,substituteRequests:fake.requests.length,ledgerRows:rows.length,realModelRequests:0}));
  `
  const checked = JSON.parse(execFileSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', code], {
    cwd: root, env: { ...process.env, XUESHU_DATA_ROOT: data, XUESHU_DATA_DIR: data, HEIMAO_PAUSE_EVIDENCE_DIR: '' }, encoding: 'utf8', timeout: 20000 }).trim())
  assert.equal(checked.ledgerRows, 1); assert.equal(checked.substituteRequests, 1)
  assert.deepEqual(await fs.readFile(side(f.parentId)), f.parent.bytes)
  assert.deepEqual(await fs.readFile(sdk.paths(id).originalFile), f.childBytes)
  assert.deepEqual((await sdk.readSnapshot(id)).entries[1].message.usage, f.inheritedUsage)
})

test('C16 nonzero legacy fork without a provable parent boundary is rejected unchanged', async () => {
  for (const damage of ['missing-parent', 'different-prefix', 'ambiguous-node', 'bad-count']) {
    const id = `c16-unverified-${damage}`, f = await usageForkFixture(id)
    if (damage === 'missing-parent') await fs.unlink(side(f.parentId))
    if (damage === 'different-prefix') await fs.writeFile(side(f.parentId), JSON.stringify({ ...f.parent.record, messages: [user('changed'), ...f.parent.record.messages.slice(1)] }))
    if (damage === 'ambiguous-node') await fs.writeFile(side(f.parentId), JSON.stringify({ ...f.parent.record, ui: [...f.parent.record.ui, f.parent.record.ui[1]] }))
    if (damage === 'bad-count') await fs.writeFile(side(id), JSON.stringify({ ...f.child, branchAt: { ...f.child.branchAt, userCount: 9 } }))
    const before = await fs.readFile(side(id))
    const result = await migrate(id)
    assert.equal(result.code, 'LEGACY_USAGE_BOUNDARY_UNVERIFIED', JSON.stringify(result))
    assert.deepEqual(await fs.readFile(side(id)), before)
    await missing(sdk.paths(id).directory)
  }
})

test('C16 legacy fork readable export and explicit rollback preserve both originals', async () => {
  const id = 'c16-export-fork', f = await usageForkFixture(id, { own: true })
  assert.equal((await migrate(f.parentId)).status, 'converted', 'an already converted parent is verified through its retained legacy original')
  assert.equal((await migrate(id)).status, 'converted')
  const snapshot = await sdk.readSnapshot(id)
  assert.equal(snapshot.manifest.import.inheritedUsage.messageCount, 2, 'child requests after fork never enter the inherited prefix')
  const log = await fs.readFile(sdk.paths(id).sessionFile)
  const exported = await migratePiSession({ sessionId: id, action: 'export-readable' }, services())
  assert.equal(exported.status, 'exported')
  const files = new Map(exported.archive.files.map((file) => [file.name, Buffer.from(file.bytesBase64, 'base64')]))
  assert.deepEqual(files.get('legacy.original.json'), f.childBytes)
  assert.deepEqual(files.get('legacy.parent.original.json'), f.parent.bytes)
  const rolled = await migratePiSession({ sessionId: id, action: 'rollback', expected: {
    hostRev: exported.hostRev, hostSha256: exported.hostSha256, sdkSha256: exported.sdk.sha256, originalSha256: exported.sdk.originalSha256
  } }, services())
  assert.equal(rolled.status, 'rolled-back', JSON.stringify(rolled))
  const restored = await host.readSession(id)
  assert.deepEqual(restored.messages, f.child.messages); assert.deepEqual(restored.ui, f.child.ui)
  assert.deepEqual(await fs.readFile(sdk.paths(id).sessionFile), log)
  assert.deepEqual(await fs.readFile(path.join(sdk.paths(id).directory, 'legacy.parent.original.json')), f.parent.bytes)
  assert.deepEqual(await fs.readFile(sdk.paths(id).originalFile), f.childBytes)
})

test('M12 legacy attachment references and embedded image blocks survive import/export without reading referenced files', async (t) => {
  const id = 'm12-legacy-attachments', attachment = path.join(data, 'attachments', 'm12-reference.pdf')
  await fs.mkdir(path.dirname(attachment), { recursive: true }); await fs.writeFile(attachment, 'fixture attachment bytes must not be read by conversion')
  const messages = [user('attachment question'), assistant('attachment answer')]
  messages[0].content.push({ type: 'image', data: 'fixture-inline-base64', mimeType: 'image/png' })
  const ui = uiFromTranscript(messages)
  ui[0].attachments = ['attachments/m12-relative.png', attachment]
  ui[0].source = { title: 'attachment citation', page: 4 }
  const source = await fixture(id, { messages, ui, attachments: [{ path: attachment, mimeType: 'application/pdf' }, { path: 'attachments/m12-relative.png' }] })
  const originalRead = fs.readFile.bind(fs)
  let attachmentReads = 0
  t.mock.method(fs, 'readFile', async (file, ...args) => {
    if (path.resolve(String(file)) === path.resolve(attachment)) { attachmentReads++; throw new Error('conversion must retain references without opening attachments') }
    return originalRead(file, ...args)
  })
  try {
    const result = await migrate(id)
    assert.equal(result.status, 'converted', JSON.stringify(result))
    const reopened = await host.readSession(id)
    assert.deepEqual(reopened.messages, source.record.messages); await assertImportedUi(reopened, source.record)
    assert.deepEqual(reopened.attachments, source.record.attachments)
    const exported = await migratePiSession({ sessionId: id, action: 'export-readable' }, services())
    assert.equal(exported.status, 'exported'); assert.deepEqual(exported.archive.activeMessages, source.record.messages)
    assert.deepEqual(Buffer.from(exported.archive.files.find((entry) => entry.name === 'legacy.original.json').bytesBase64, 'base64'), source.bytes)
    assert.equal(exported.archive.files.some((entry) => entry.name.endsWith('.pdf') || entry.name.endsWith('.png')), false, 'preservation package includes references rather than external attachments')
    assert.equal(attachmentReads, 0)
  } finally { t.mock.restoreAll() }
})

test('M12 SDK-compatible custom notice imports verbatim with no extra user turn, usage or tool execution', async () => {
  const id = 'm12-custom-notice'
  const notice = { role: 'custom', customType: 'notice', content: '[系统通知] fixture warning', display: true, details: { level: 'warn', source: 'fixture' }, timestamp: 102 }
  const messages = [user('notice question'), notice, assistant('notice answer')]
  const source = await fixture(id, { messages, ui: uiFromTranscript(messages) })
  const result = await migrate(id)
  assert.equal(result.status, 'converted', JSON.stringify(result))
  const reopened = await host.readSession(id), snapshot = await sdk.readSnapshot(id)
  assert.deepEqual(reopened.messages, source.record.messages); await assertImportedUi(reopened, source.record)
  assert.equal(reopened.messages.filter((message) => message.role === 'user').length, 1)
  assert.equal(snapshot.entries.length, messages.length); assert.equal(snapshot.entries.every((entry) => entry.type === 'message'), true)
  const bytes = await fs.readFile(sdk.paths(id).sessionFile)
  assert.equal((await migrate(id)).status, 'already-pi'); assert.deepEqual(await fs.readFile(sdk.paths(id).sessionFile), bytes)
  assert.deepEqual(await fs.readFile(sdk.paths(id).originalFile), source.bytes)
})

for (const level of [undefined, 'info', 'warn', 'error']) test(`M12 legacy role notice ${level ?? 'default'} maps to official custom, preserves original hashes/input fingerprint, exports readable notice and safely rolls back`, async () => {
  const id = `m12-legacy-notice-${level ?? 'default'}`
  const notice = { role: 'notice', content: 'legacy warning must not disappear', ...(level === undefined ? {} : { level }), timestamp: 102,
    source: { kind: 'fixture-paper', id: 'notice-source' } }
  const messages = [user('legacy notice question'), notice, assistant('legacy notice answer')]
  const source = await fixture(id, { messages, ui: uiFromTranscript(messages) })
  const result = await migrate(id)
  assert.equal(result.status, 'converted', JSON.stringify(result)); assert.equal(result.source.sha256, hash(source.bytes))
  const reopened = await host.readSession(id), snapshot = await sdk.readSnapshot(id)
  const mapped = { role: 'custom', customType: 'notice', content: notice.content, display: true,
    details: { ...(level === undefined ? {} : { level }), heimaoLegacyNotice: { formatVersion: 1, message: notice } }, timestamp: notice.timestamp }
  assert.deepEqual(reopened.messages, [messages[0], mapped, messages[2]]); await assertImportedUi(reopened, source.record)
  assert.deepEqual(snapshot.entries.map((entry) => entry.message), reopened.messages)
  assert.equal(snapshot.manifest.import.noticeMappingVersion, 1)
  assert.equal(snapshot.manifest.import.originalFingerprint, hash(source.bytes))
  assert.equal(snapshot.manifest.import.fingerprint, hash(JSON.stringify({ sourceFormatVersion: 2, messages })))
  assert.notEqual(snapshot.manifest.import.fingerprint, hash(JSON.stringify({ sourceFormatVersion: 2, messages: reopened.messages })), 'input fingerprint remains on original notice input')
  assert.deepEqual(await fs.readFile(sdk.paths(id).originalFile), source.bytes)
  const log = await fs.readFile(sdk.paths(id).sessionFile), manifest = await fs.readFile(sdk.paths(id).manifestFile)
  const again = await createPiSessionStore({ dataDir: data }).importLegacy({ sid: id, cwd: root, messages, sourcePath: sdk.paths(id).originalFile, sourceFormatVersion: 2 })
  again.close()
  assert.equal((await migrate(id)).status, 'already-pi')
  assert.deepEqual(await fs.readFile(sdk.paths(id).sessionFile), log); assert.deepEqual(await fs.readFile(sdk.paths(id).manifestFile), manifest)
  const exported = await migratePiSession({ sessionId: id, action: 'export-readable' }, services())
  assert.equal(exported.status, 'exported'); assert.deepEqual(exported.archive.activeMessages, messages)
  const raw = new Map(exported.archive.files.map((file) => [file.name, Buffer.from(file.bytesBase64, 'base64')]))
  assert.deepEqual(raw.get('legacy.original.json'), source.bytes); assert.deepEqual(raw.get('session.jsonl'), log)
  const rolled = await migratePiSession({ sessionId: id, action: 'rollback', expected: { hostRev: exported.hostRev, hostSha256: exported.hostSha256,
    sdkSha256: exported.sdk.sha256, originalSha256: exported.sdk.originalSha256 } }, services())
  assert.equal(rolled.status, 'rolled-back', JSON.stringify(rolled))
  const restored = await host.readSession(id)
  assert.equal(restored.backend, 'legacy'); assert.deepEqual(restored.messages, messages); assert.deepEqual(restored.ui, source.record.ui)
  assert.deepEqual(await fs.readFile(sdk.paths(id).sessionFile), log); assert.deepEqual(await fs.readFile(sdk.paths(id).manifestFile), manifest)
  assert.deepEqual(await fs.readFile(sdk.paths(id).originalFile), source.bytes)
})

for (const patch of [{ content: {} }, { level: 'fatal' }, { timestamp: '102' }, { timestamp: null }, { timestamp: undefined }]) test(`M12 malformed legacy notice ${JSON.stringify(patch)} refuses before import without changing source`, async () => {
  const id = `m12-invalid-notice-${Object.keys(patch)[0]}-${String(Object.values(patch)[0]).replace(/[^a-zA-Z0-9]/g, '') || 'empty'}`
  const messages = [user('notice invalid'), { role: 'notice', content: 'retain malformed notice', level: 'warn', timestamp: 102, ...patch }, assistant('source stays readable')]
  const source = await fixture(id, { messages, ui: uiFromTranscript(messages) })
  const result = await migrate(id)
  assert.equal(result.code, 'INVALID_MESSAGE'); assert.equal(result.ok, false)
  assert.deepEqual(await fs.readFile(side(id)), source.bytes); await missing(sdk.paths(id).directory)
})

test('M12 mapped notice readable export cannot hide an edited custom message, and new SDK history prevents rollback', async () => {
  const id = 'm12-notice-new-history'
  const messages = [user('notice question'), { role: 'notice', content: 'original notice', level: 'warn', timestamp: 102 }, assistant('notice answer')]
  const source = await fixture(id, { messages, ui: uiFromTranscript(messages) })
  assert.equal((await migrate(id)).status, 'converted')
  const snapshot = await sdk.readSnapshot(id), originalMapped = snapshot.messages[1]
  const edited = { ...originalMapped, content: 'changed custom content must remain visible' }
  const handle = await sdk.open(id)
  await handle.withWriter((manager) => manager.appendMessage(edited)); handle.close()
  const before = await fs.readFile(side(id)), log = await fs.readFile(sdk.paths(id).sessionFile)
  const exported = await migratePiSession({ sessionId: id, action: 'export-readable' }, services())
  assert.deepEqual(exported.archive.activeMessages, [...messages, edited])
  const result = await migratePiSession({ sessionId: id, action: 'rollback', expected: { hostRev: exported.hostRev, hostSha256: exported.hostSha256,
    sdkSha256: exported.sdk.sha256, originalSha256: exported.sdk.originalSha256 } }, services())
  assert.equal(result.code, 'SDK_HISTORY_ADVANCED'); assert.equal(result.ok, false)
  assert.deepEqual(await fs.readFile(side(id)), before); assert.deepEqual(await fs.readFile(sdk.paths(id).sessionFile), log)
  assert.deepEqual(await fs.readFile(sdk.paths(id).originalFile), source.bytes)
})

for (const damage of ['truncated-object', 'trailing-partial-record']) test(`M12 damaged legacy tail ${damage} refuses conversion without backup replay and exports exact raw host`, async () => {
  const id = `m12-tail-${damage}`, source = await fixture(id)
  const damaged = damage === 'truncated-object' ? source.bytes.subarray(0, source.bytes.length - 12) : Buffer.concat([source.bytes, Buffer.from('{"role":"assistant","content":"truncated')])
  await fs.writeFile(`${side(id)}.bak`, source.bytes)
  await fs.writeFile(side(id), damaged)
  const result = await migrate(id)
  assert.equal(result.ok, false); assert.equal(result.code, 'INVALID_SOURCE'); assert.equal(result.phase, 'preflight')
  assert.deepEqual(await fs.readFile(side(id)), damaged); assert.deepEqual(await fs.readFile(`${side(id)}.bak`), source.bytes)
  await missing(sdk.paths(id).directory)
  const exported = await migratePiSession({ sessionId: id, action: 'export-readable' }, services())
  assert.equal(exported.ok, false); assert.equal(exported.code, 'NOT_IMPORTED')
  const rawHost = exported.archive.files.find((entry) => entry.name === 'host.json')
  assert.deepEqual(Buffer.from(rawHost.bytesBase64, 'base64'), damaged); assert.equal(rawHost.sha256, hash(damaged))
  assert.equal(exported.archive.readability.hostJson, 'invalid'); assert.equal(Object.hasOwn(exported.archive, 'activeMessages'), false)
  assert.deepEqual(await fs.readFile(side(id)), damaged); assert.deepEqual(await fs.readFile(`${side(id)}.bak`), source.bytes)
})

test('B07 corrupt Pi SDK fails closed despite retained legacy; no automatic fallback/replay', async () => {
  const id = 'broken-pi', source = await fixture(id); assert.equal((await migrate(id)).ok, true)
  await fs.writeFile(sdk.paths(id).sessionFile, 'fixture corrupt SDK\n')
  const result = await migrate(id)
  assert.equal(result.ok, false); assert.equal(result.code, 'INVALID_FORMAT')
  assert.equal(JSON.parse(await fs.readFile(side(id))).backend, 'pi-session-manager')
  assert.equal(await fs.readFile(sdk.paths(id).sessionFile, 'utf8'), 'fixture corrupt SDK\n')
  assert.deepEqual(await fs.readFile(sdk.paths(id).originalFile), source.bytes)
})
