import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { register, mock, srcPath } from './helpers/ts-loader.mjs'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-pi-rollback-'))
const data = path.join(root, 'data')
process.env.XUESHU_DATA_ROOT = data
process.env.XUESHU_DATA_DIR = data
register()
mock(srcPath('main', 'config.ts'), 'export function dataDir() { return process.env.XUESHU_DATA_ROOT }')
const host = await import('../src/main/store.ts')
const { createPiSessionStore } = await import('../src/main/piSessionStore.ts')
const { migratePiSession } = await import('../src/main/piSessionMigration.ts')
const { TaskRunStore } = await import('../src/main/taskStore.ts')
const { createTaskRun } = await import('../src/shared/taskRun.ts')
const { uiFromTranscript } = await import('../src/shared/transcriptUi.ts')
const { setWriteGuard } = await import('../src/main/atomic.ts')
const sdk = createPiSessionStore({ dataDir: data })
const taskStore = new TaskRunStore(path.join(data, 'tasks'))
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }], timestamp: 100 })
const side = (id) => path.join(data, 'sessions', `${id}.json`)
const services = (overrides = {}) => ({ dataDir: data, readSession: host.readSession, writeSession: host.writeSession, rollbackSession: host.rollbackPiSessionRecord, listTasks: (id) => taskStore.list(id), assertBoundary() {}, ...overrides })
const migrate = (id) => migratePiSession({ sessionId: id }, services())
const exportSession = (id) => migratePiSession({ sessionId: id, action: 'export-readable' }, services())
const reviewed = (result) => ({ hostRev: result.hostRev, hostSha256: result.hostSha256, sdkSha256: result.sdk?.sha256, originalSha256: result.sdk?.originalSha256 })
const rollback = (id, expected, overrides) => migratePiSession({ sessionId: id, action: 'rollback', expected }, services(overrides))
const fixture = async (id) => {
  const messages = [user('fixture-question')], ui = uiFromTranscript(messages)
  ui[0].attachments = ['fixture/image.png']
  const record = { id, title: 'fixture', project: '', projectId: '', workspaceDir: root,
    model: { providerId: 'fixture', modelId: 'fixture' }, pinned: false, archived: false,
    createdAt: 1, updatedAt: 2, lastMessageAt: 2, messageCount: ui.length, messages, ui, rev: 7,
    attachments: [{ path: 'fixture/reference.pdf' }], runtimeState: { disabledTools: ['write_file'] } }
  const bytes = Buffer.from(JSON.stringify(record, null, '\t') + '\r\n')
  await fs.mkdir(path.dirname(side(id)), { recursive: true }); await fs.writeFile(side(id), bytes)
  return { record, bytes }
}
const guard = (file) => assert.ok(path.resolve(file).startsWith(path.resolve(data) + path.sep), `fixture only: ${file}`)
setWriteGuard(guard)
after(async () => { setWriteGuard(null); await fs.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 30 }) })

test('B07 explicit safe rollback preserves current metadata, exact source, SDK bytes and exportable pre-rollback host; rev stays monotonic', async () => {
  const id = 'rollback-success', source = await fixture(id)
  const converted = await migrate(id)
  assert.equal(converted.hostSha256, hash(await fs.readFile(side(id))))
  await host.patchSession(id, { title: 'renamed after conversion', model: { providerId: 'retained', modelId: 'selection' } })
  const exported = await exportSession(id)
  assert.equal(exported.hostRev, 9); assert.equal(exported.hostSha256, hash(await fs.readFile(side(id))))
  const before = await fs.readFile(side(id)), log = await fs.readFile(sdk.paths(id).sessionFile), manifest = await fs.readFile(sdk.paths(id).manifestFile)
  const result = await rollback(id, reviewed(exported))
  assert.equal(result.status, 'rolled-back', JSON.stringify(result)); assert.equal(result.hostRev, 10)
  const record = await host.readSession(id)
  assert.equal(record.backend, 'legacy'); assert.equal(record.title, 'renamed after conversion')
  assert.deepEqual(record.model, { providerId: 'retained', modelId: 'selection' }); assert.deepEqual(record.messages, source.record.messages)
  assert.deepEqual(record.ui, source.record.ui); assert.equal(result.hostSha256, hash(await fs.readFile(side(id))))
  assert.deepEqual(await fs.readFile(sdk.paths(id).originalFile), source.bytes)
  assert.deepEqual(await fs.readFile(sdk.paths(id).sessionFile), log); assert.deepEqual(await fs.readFile(sdk.paths(id).manifestFile), manifest)
  const archive = (await exportSession(id)).archive
  const receiptFile = archive.files.find((file) => file.name === `rollback-preserved/${hash(before)}.json`)
  const receipt = JSON.parse(Buffer.from(receiptFile.bytesBase64, 'base64'))
  assert.deepEqual(Buffer.from(receipt.hostBytesBase64, 'base64'), before); assert.deepEqual(receipt.expected, reviewed(exported))
  const repeat = await rollback(id, reviewed(exported))
  assert.equal(repeat.code, 'ROLLBACK_REQUIRES_PI'); assert.equal((await host.readSession(id)).rev, 10)
})

test('B07 rollback restores exact legacy identity while preserving newer attachment and unknown annotations', async () => {
  const id = 'rollback-ui-references', source = await fixture(id)
  assert.equal((await migrate(id)).status, 'converted')
  let read = await host.readSession(id)
  const entryId = read.ui[0].entryId
  read.ui[0].attachments.push('new-after-convert.png')
  read.ui[0].vendor = { unknown: ['retain', 12] }
  await host.writeSession(read, read.rev)
  const disk = JSON.parse(await fs.readFile(side(id), 'utf8'))
  assert.deepEqual(disk.uiReferences[entryId].attachments, ['fixture/image.png', 'new-after-convert.png'])
  disk.ui = []
  await fs.writeFile(side(id), JSON.stringify(disk))
  read = await host.readSession(id)
  assert.equal(read.ui[0].entryId, entryId)
  assert.deepEqual(read.ui[0].vendor, { unknown: ['retain', 12] })
  await host.writeSession(read, read.rev)
  const exported = await exportSession(id)
  const result = await rollback(id, reviewed(exported))
  assert.equal(result.status, 'rolled-back', JSON.stringify(result))
  const restored = await host.readSession(id)
  assert.equal(restored.ui[0].id, source.record.ui[0].id)
  assert.equal(Object.hasOwn(restored.ui[0], 'entryId'), false)
  assert.deepEqual(restored.ui[0].attachments, ['fixture/image.png', 'new-after-convert.png'])
  assert.deepEqual(restored.ui[0].vendor, { unknown: ['retain', 12] })
  assert.deepEqual(await fs.readFile(sdk.paths(id).originalFile), source.bytes)
})

for (const field of ['hostRev', 'hostSha256', 'sdkSha256', 'originalSha256']) test(`B07 rollback refuses stale reviewed ${field} without changing history`, async () => {
  const id = `rollback-stale-${field}`; await fixture(id)
  const converted = await migrate(id), expected = reviewed(converted)
  const before = await fs.readFile(side(id)), log = await fs.readFile(sdk.paths(id).sessionFile)
  expected[field] = field === 'hostRev' ? expected[field] + 1 : '0'.repeat(64)
  const result = await rollback(id, expected)
  assert.equal(result.ok, false); assert.equal(result.code, { hostRev: 'CAS_CONFLICT', hostSha256: 'CAS_CONFLICT', sdkSha256: 'HISTORY_CHANGED', originalSha256: 'SOURCE_CHANGED' }[field])
  assert.deepEqual(await fs.readFile(side(id)), before); assert.deepEqual(await fs.readFile(sdk.paths(id).sessionFile), log)
})

for (const mode of ['message', 'inactive-branch', 'branch-only', 'crash-suffix']) test(`B07 rollback refuses SDK ${mode}, even with a freshly exported matching hash`, async () => {
  const id = `rollback-advanced-${mode}`, source = await fixture(id)
  await migrate(id)
  const oldManifest = await fs.readFile(sdk.paths(id).manifestFile), handle = await sdk.open(id)
  if (mode !== 'branch-only') await handle.withWriter((manager) => manager.appendMessage(user('new history must survive rollback')))
  if (mode === 'inactive-branch' || mode === 'branch-only') await handle.rewind({ userTurnIndex: 0 })
  handle.close()
  if (mode === 'crash-suffix') await fs.writeFile(sdk.paths(id).manifestFile, oldManifest)
  const exported = await exportSession(id)
  assert.equal(exported.ok, true, JSON.stringify(exported))
  const before = await fs.readFile(side(id)), log = await fs.readFile(sdk.paths(id).sessionFile), manifest = await fs.readFile(sdk.paths(id).manifestFile)
  const result = await rollback(id, reviewed(exported))
  assert.equal(result.code, 'SDK_HISTORY_ADVANCED', JSON.stringify(result))
  assert.deepEqual(await fs.readFile(side(id)), before); assert.deepEqual(await fs.readFile(sdk.paths(id).sessionFile), log)
  assert.deepEqual(await fs.readFile(sdk.paths(id).manifestFile), manifest); assert.deepEqual(await fs.readFile(sdk.paths(id).originalFile), source.bytes)
})

test('B07 rollback requires explicit valid expectations and a wired host service', async () => {
  const id = 'rollback-explicit'; await fixture(id)
  const result = await migrate(id)
  for (const expected of [undefined, {}, { ...reviewed(result), hostRev: -1 }, { ...reviewed(result), sdkSha256: '../invalid' }]) assert.equal((await rollback(id, expected)).code, 'INVALID_REQUEST')
  assert.equal((await rollback(id, reviewed(result), { rollbackSession: undefined })).code, 'ROLLBACK_UNAVAILABLE')
  assert.equal((await host.readSession(id)).backend, 'pi-session-manager')
})

test('B07 rollback blocks active runtime, pending tasks and a live SDK writer', async () => {
  const id = 'rollback-owned'; await fixture(id)
  const converted = await migrate(id), before = await fs.readFile(side(id))
  const result = await rollback(id, reviewed(converted), { assertBoundary() { throw Object.assign(new Error('fixture owner'), { code: 'SESSION_OWNED' }) } })
  assert.equal(result.code, 'SESSION_OWNED')
  await taskStore.save(createTaskRun({ id: 'rollback-pending-task', sessionId: id, prompt: 'fixture', title: id, status: 'paused' }))
  assert.equal((await rollback(id, reviewed(converted))).code, 'OPEN_TASK')
  await taskStore.save(createTaskRun({ id: 'rollback-pending-task', sessionId: id, prompt: 'fixture', title: id, status: 'cancelled' }))
  const unlock = await sdk.lock(id)
  try { assert.equal((await rollback(id, reviewed(converted))).code, 'WRITER_BUSY') } finally { await unlock() }
  assert.deepEqual(await fs.readFile(side(id)), before)
})

test('B07 rollback stages under SDK writer lock and rechecks runtime immediately before commit', async () => {
  const id = 'rollback-boundary'; await fixture(id)
  const converted = await migrate(id), before = await fs.readFile(side(id))
  let checks = 0
  const result = await rollback(id, reviewed(converted), { rollbackSession: (sid, expected) => host.rollbackPiSessionRecord(sid, expected, async () => {
    if (++checks === 2) {
      await assert.rejects(sdk.lock(id), (error) => error.code === 'WRITER_BUSY')
      throw Object.assign(new Error('fixture owner appeared'), { code: 'SESSION_OWNED' })
    }
  }) })
  assert.equal(result.code, 'SESSION_OWNED'); assert.equal(checks, 2)
  assert.deepEqual(await fs.readFile(side(id)), before)
  const receipt = JSON.parse(await fs.readFile(path.join(sdk.paths(id).directory, 'rollback-preserved', `${hash(before)}.json`)))
  assert.deepEqual(Buffer.from(receipt.hostBytesBase64, 'base64'), before)
  assert.equal((await rollback(id, reviewed(converted))).status, 'rolled-back', 'failure releases host and SDK locks')
})

for (const stage of ['preservation', 'host-stage', 'host-rename', 'after-rename']) test(`B07 rollback ${stage} fault is recoverable and reports durable commit honestly`, async (t) => {
  const id = `rollback-fault-${stage}`; await fixture(id)
  const converted = await migrate(id), before = await fs.readFile(side(id)), log = await fs.readFile(sdk.paths(id).sessionFile)
  const originalRename = fs.rename.bind(fs)
  let injected = false
  if (stage === 'preservation' || stage === 'host-stage') setWriteGuard((file) => {
    guard(file)
    if ((stage === 'preservation' && String(file).includes('rollback-preserved')) || (stage === 'host-stage' && path.resolve(file) === path.resolve(side(id)))) { injected = true; throw new Error(`fixture-${stage}`) }
  })
  else t.mock.method(fs, 'rename', async (from, to) => {
    if (!injected && path.resolve(String(to)) === path.resolve(side(id))) {
      injected = true
      if (stage === 'after-rename') await originalRename(from, to)
      throw new Error(`fixture-${stage}`)
    }
    return originalRename(from, to)
  })
  let result
  try { result = await rollback(id, reviewed(converted)) } finally { t.mock.restoreAll(); setWriteGuard(guard) }
  assert.equal(injected, true); assert.equal(result.ok, false); assert.deepEqual(await fs.readFile(sdk.paths(id).sessionFile), log)
  if (stage === 'after-rename') {
    assert.equal(result.status, 'committed-needs-review'); assert.equal(result.hostRev, 9)
    assert.equal(result.hostSha256, hash(await fs.readFile(side(id)))); assert.equal((await host.readSession(id)).backend, 'legacy')
  } else {
    assert.deepEqual(await fs.readFile(side(id)), before)
    assert.equal((await rollback(id, reviewed(converted))).status, 'rolled-back')
  }
})

test('B07 rollback detects uncoordinated host writes after staging and serializes normal Store writers', async () => {
  const id = 'rollback-source-race'; await fixture(id)
  const converted = await migrate(id), before = JSON.parse(await fs.readFile(side(id)))
  let checks = 0
  const raced = Buffer.from(JSON.stringify({ ...before, title: 'outside writer', rev: 99 }))
  const result = await rollback(id, reviewed(converted), { rollbackSession: (sid, expected) => host.rollbackPiSessionRecord(sid, expected, async () => {
    if (++checks === 2) await fs.writeFile(side(id), raced)
  }) })
  assert.equal(result.code, 'CAS_CONFLICT'); assert.deepEqual(await fs.readFile(side(id)), raced)
  const reviewedNow = await exportSession(id)
  let release, entered
  const gate = new Promise((resolve) => { release = resolve }), started = new Promise((resolve) => { entered = resolve })
  const restoring = rollback(id, reviewed(reviewedNow), { rollbackSession: (sid, expected) => host.rollbackPiSessionRecord(sid, expected, async () => { entered(); await gate }) })
  await started
  const writer = host.writeSession({ ...before, title: 'stale ordinary writer' }, 99)
  release()
  assert.equal((await restoring).status, 'rolled-back'); assert.deepEqual(await writer, { ok: false, rev: 100 })
  assert.equal((await host.readSession(id)).title, 'outside writer')
})

for (const kind of ['original', 'sdk', 'pending-runtime', 'ui-draft']) test(`B07 rollback refuses ${kind} corruption or unsupported state and preserves forensic bytes`, async () => {
  const id = `rollback-corrupt-${kind}`; await fixture(id)
  const converted = await migrate(id)
  if (kind === 'original') await fs.writeFile(sdk.paths(id).originalFile, '{damaged retained source')
  if (kind === 'sdk') await fs.appendFile(sdk.paths(id).sessionFile, '{partial SDK tail')
  if (kind === 'pending-runtime' || kind === 'ui-draft') {
    const current = JSON.parse(await fs.readFile(side(id)))
    if (kind === 'pending-runtime') current.runtimeState = { queueItems: [{ status: 'queued' }] }
    else current.ui.push({ id: 'abandoned', role: 'user', content: 'must not silently drop draft', tools: [] })
    await fs.writeFile(side(id), JSON.stringify(current))
    converted.hostSha256 = hash(await fs.readFile(side(id)))
  }
  const before = await fs.readFile(side(id)), original = await fs.readFile(sdk.paths(id).originalFile), log = await fs.readFile(sdk.paths(id).sessionFile)
  const result = await rollback(id, reviewed(converted))
  assert.equal(result.ok, false)
  assert.equal(result.code, { original: 'INVALID_IMPORT', sdk: 'INVALID_TRANSCRIPT', 'pending-runtime': 'UNSUPPORTED_RUNTIME', 'ui-draft': 'UI_REQUIRES_REVIEW' }[kind])
  assert.deepEqual(await fs.readFile(side(id)), before); assert.deepEqual(await fs.readFile(sdk.paths(id).originalFile), original); assert.deepEqual(await fs.readFile(sdk.paths(id).sessionFile), log)
  const exported = await exportSession(id)
  assert.equal(exported.archive.files.find((file) => file.name === 'host.json').sha256, hash(before))
  assert.equal(exported.archive.files.find((file) => file.name === 'legacy.original.json').sha256, hash(original))
  assert.equal(exported.archive.files.find((file) => file.name === 'session.jsonl').sha256, hash(log))
})

test('B07 damaged converted metadata cannot rollback through a legacy .bak; export remains available', async () => {
  const id = 'rollback-damaged', source = await fixture(id), converted = await migrate(id)
  const damaged = Buffer.from('{damaged after conversion')
  await fs.writeFile(side(id), damaged)
  const result = await rollback(id, reviewed(converted))
  assert.equal(result.code, 'ROLLBACK_REQUIRES_PI'); assert.deepEqual(await fs.readFile(side(id)), damaged)
  const exported = await exportSession(id)
  assert.equal(exported.status, 'exported'); assert.equal(exported.archive.readability.hostJson, 'invalid'); assert.equal(exported.hostRev, undefined)
  assert.equal(exported.hostSha256, hash(damaged)); assert.deepEqual(await fs.readFile(`${side(id)}.bak`), source.bytes)
})
