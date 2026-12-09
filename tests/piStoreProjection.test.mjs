import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { register, mock, srcPath } from './helpers/ts-loader.mjs'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-pi-store-projection-'))
const data = path.join(root, 'data')
process.env.XUESHU_DATA_ROOT = data
process.env.XUESHU_DATA_DIR = data
register()
// Store needs only a data directory. Never load or migrate the host's real config.
mock(srcPath('main', 'config.ts'), 'export function dataDir() { return process.env.XUESHU_DATA_ROOT }')
const store = await import('../src/main/store.ts')
const { createPiSessionStore, piTranscriptForUi } = await import('../src/main/piSessionStore.ts')
const { uiFromTranscript, uiConsistentWith } = await import('../src/shared/transcriptUi.ts')
const { setWriteGuard } = await import('../src/main/atomic.ts')
const sdk = createPiSessionStore({ dataDir: data })
const safeGuard = (file) => {
  const relative = path.relative(data, path.resolve(file))
  assert.ok(relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative), `write must stay in fixture data: ${file}`)
}
setWriteGuard(safeGuard)
after(async () => { setWriteGuard(null); await fs.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 25 }) })
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }], timestamp: 123 })
const assistant = (text) => ({ role: 'assistant', content: [{ type: 'text', text }], api: 'openai-completions', provider: 'fixture', model: 'fixture', timestamp: 124, stopReason: 'stop', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } })
const sidePath = (sid) => path.join(data, 'sessions', `${sid}.json`)
const readSide = async (sid) => JSON.parse(await fs.readFile(sidePath(sid), 'utf8'))
const code = (expected) => (error) => error?.code === expected
const plain = (value) => JSON.parse(JSON.stringify(value))
const projectedUi = (handle) => plain(uiFromTranscript(piTranscriptForUi(handle.manager)))
function assertSdkRows(rows, handle) {
  assert.deepEqual(rows.map(({ id, entryId, role, content, tools }) => ({ id, entryId, role, content, tools: tools.map(({ id, name, args, status, preview }) => plain({ id, name, args, status, preview })) })),
    projectedUi(handle).map(({ id, entryId, role, content, tools }) => ({ id, entryId, role, content, tools })))
}
const record = (sid, overrides = {}) => ({ id: sid, title: 'fixture title', project: '', projectId: 'fixture-project', workspaceDir: path.join(root, sid), pinned: false, archived: false, createdAt: 1, updatedAt: 2, lastMessageAt: 2, messageCount: 0, backend: 'pi-session-manager', messages: [], ui: [], runtimeState: { version: 1, run: { id: `run-${sid}` } }, ...overrides })
async function create(sid, messages = [user('SDK user'), assistant('SDK answer')]) {
  const cwd = path.join(root, sid)
  await fs.mkdir(cwd)
  const handle = await sdk.create(sid, cwd)
  await handle.withWriter((manager) => { for (const message of messages) manager.appendMessage(message) })
  return handle
}
async function append(handle, ...messages) {
  return handle.withWriter((manager) => messages.map((message) => manager.appendMessage(message)))
}

// All tests exercise the installed, real SessionManager. No fake agent state or models.
test('Pi write inside a writer lease saves only side metadata and readSession projects real SDK history', async () => {
  const sid = 'pi-lease'
  const handle = await create(sid)
  const before = await fs.readFile(handle.sessionFile, 'utf8')
  const visible = projectedUi(handle)
  const userEntryId = visible[0].entryId
  visible[0].id = 'stable-user-row'
  visible[0].attachments = ['fixture.png']
  const manager = handle.manager
  await handle.withWriter(async (writer) => {
    assert.equal(writer, manager)
    const written = await store.writeSession(record(sid, { messages: [user('untrusted host snapshot')], ui: visible }), 0)
    assert.deepEqual(written, { ok: true, rev: 1 })
    const read = await store.readSession(sid)
    assert.deepEqual(read.messages, writer.buildSessionContext().messages)
    assert.equal(read.ui[0].id, `pi-${userEntryId}`)
    assert.equal(read.ui[0].entryId, userEntryId)
    assertSdkRows(read.ui, handle)
    assert.deepEqual(read.ui[0].attachments, ['fixture.png'])
    assert.equal(read.schemaVersion, 3)
    assert.equal(read.backend, 'pi-session-manager')
    assert.equal(read.messageCount, 2)
    assert.deepEqual(read.runtimeState, record(sid).runtimeState)
    await assert.rejects(sdk.open(sid), code('WRITER_BUSY'))
  })
  const side = await readSide(sid)
  assert.equal('messages' in side, false)
  assert.equal('sessionFile' in side, false)
  assert.equal('sdkSessionId' in side, false)
  assert.equal(side.schemaVersion, store.PI_SESSION_RECORD_VERSION)
  assert.equal(await fs.readFile(handle.sessionFile, 'utf8'), before)
})

test('system prompt sections remain SDK history while UI and message counts project only conversation rows', async () => {
  const sid = 'pi-system-projection'
  const system = (content, sections) => ({ role: 'system', content, sections, timestamp: 122 })
  const messages = [
    system('', { preamble: 'SDK-ONLY-PROMPT', rules: 'old rules' }),
    user('visible question'),
    system([{ type: 'text', text: 'SDK-ONLY-ADDITIONAL-INSTRUCTIONS' }], { rules: null }),
    assistant('visible answer')
  ]
  const handle = await create(sid, messages)
  await store.writeSession(record(sid))
  const lease = await handle.acquireWriter()
  const patch = system('', { project_context: 'SDK-ONLY-LIVE-SECTION' })
  try {
    lease.manager.appendMessage(patch)
    const transcript = await fs.readFile(handle.sessionFile, 'utf8')
    const manifest = await fs.readFile(sdk.paths(sid).manifestFile, 'utf8')
    const read = await store.readSession(sid)
    assert.deepEqual(read.messages, [...messages, patch])
    assert.deepEqual(read.ui.map((row) => [row.role, row.content]), [['user', 'visible question'], ['assistant', 'visible answer']])
    assert.equal(read.messageCount, 2)
    assert.deepEqual(await store.writeSession(read, read.rev), { ok: true, rev: 2 })
    assert.equal((await store.listSessions()).find((entry) => entry.id === sid).messageCount, 2)
    const side = await readSide(sid)
    assert.equal('messages' in side, false)
    assert.equal(JSON.stringify(side).includes('SDK-ONLY-'), false)
    assert.equal(await fs.readFile(handle.sessionFile, 'utf8'), transcript)
    assert.equal(await fs.readFile(sdk.paths(sid).manifestFile, 'utf8'), manifest)
  } finally { await lease.release() }
  const reopened = await sdk.open(sid)
  assert.deepEqual((await store.readSession(sid)).messages, reopened.readActiveMessages())
  assert.deepEqual(reopened.readActiveMessages(), [...messages, patch])
})

test('incoming messages never rewrite Pi SDK history or get persisted by compatibility callers', async () => {
  const sid = 'pi-no-dual-write'
  const handle = await create(sid)
  await store.writeSession(record(sid))
  const sdkBefore = await fs.readFile(handle.sessionFile, 'utf8')
  const manifestBefore = await fs.readFile(sdk.paths(sid).manifestFile, 'utf8')
  const fake = [user('HOST-ONLY-POISON'), assistant('HOST-ONLY-POISON')]
  await store.writeSession(record(sid, { messages: fake, title: 'second side revision' }), 1)
  assert.deepEqual((await store.readSession(sid)).messages, handle.readActiveMessages())
  assert.equal((await store.readSession(sid)).title, 'second side revision')
  assert.equal('messages' in await readSide(sid), false)
  const backup = JSON.parse(await fs.readFile(`${sidePath(sid)}.bak`, 'utf8'))
  assert.equal('messages' in backup, false)
  assert.equal((await fs.readFile(sidePath(sid), 'utf8')).includes('HOST-ONLY-POISON'), false)
  assert.equal(await fs.readFile(handle.sessionFile, 'utf8'), sdkBefore)
  assert.equal(await fs.readFile(sdk.paths(sid).manifestFile, 'utf8'), manifestBefore)
})

test('corrupt UI and accidental host transcript caches rebuild from SDK without changing authority', async () => {
  const sid = 'pi-corrupt-cache'
  const handle = await create(sid)
  await store.writeSession(record(sid))
  const metadata = await readSide(sid)
  for (const invalidUi of [null, { role: 'wrong' }, [null], [{ id: 'broken', role: 'assistant', content: '', tools: {} }], [{ id: 'broken-tool', role: 'assistant', content: '', tools: [null] }]]) {
    await fs.writeFile(sidePath(sid), JSON.stringify({ ...metadata, ui: invalidUi, messages: [user('cached poison')] }))
    const read = await store.readSession(sid)
    assert.deepEqual(read.messages, handle.readActiveMessages())
    assert.deepEqual(read.ui, projectedUi(handle))
    assertSdkRows(read.ui, handle)
    assert.equal(read.schemaVersion, 3)
  }
  const read = await store.readSession(sid)
  await store.writeSession(read, read.rev)
  assert.equal('messages' in await readSide(sid), false)
})

test('Pi UI reflects durable SDK branch rewinds instead of retaining abandoned cached user rows', async () => {
  const sid = 'pi-rewind-projection'
  const handle = await create(sid, [user('one'), assistant('one answer'), user('two'), assistant('two answer')])
  await store.writeSession(record(sid, { ui: uiFromTranscript(handle.readActiveMessages()) }))
  const target = handle.locateTurn({ userTurnIndex: 1 })
  await handle.rewind({ entryId: target.userEntryId })
  const read = await store.readSession(sid)
  assert.deepEqual(read.messages, handle.readActiveMessages())
  assert.deepEqual(read.ui.map((row) => row.content), ['one', 'one answer'])
  assert.equal(read.messageCount, 2)
  assert.equal((await store.listSessions()).find((entry) => entry.id === sid).messageCount, 2)
})

test('same-turn tool results repair stale UI while preserving stable row annotations', async () => {
  const sid = 'pi-tool-cache'
  const call = { ...assistant(''), stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'fixture-call', name: 'read_file', arguments: { path: 'fixture' } }] }
  const handle = await create(sid, [user('read fixture'), call])
  const ui = projectedUi(handle)
  const toolEntryId = ui[1].entryId
  ui[1].id = 'stable-tool-row'
  ui[1].tools[0].change = { fixture: true }
  await store.writeSession(record(sid, { ui }))
  await append(handle, { role: 'toolResult', toolCallId: 'fixture-call', toolName: 'read_file', content: [{ type: 'text', text: 'SDK-RECEIPT' }], timestamp: 125, isError: false })
  const read = await store.readSession(sid)
  assert.equal(read.ui[1].id, `pi-${toolEntryId}`)
  assert.equal(read.ui[1].entryId, toolEntryId)
  assertSdkRows(read.ui, handle)
  assert.equal(read.ui[1].tools[0].status, 'done')
  assert.equal(read.ui[1].tools[0].preview, 'SDK-RECEIPT')
  assert.deepEqual(read.ui[1].tools[0].change, { fixture: true })
})

test('rev CAS rejects before SDK access and patch only changes metadata', async () => {
  const sid = 'pi-cas'
  const handle = await create(sid)
  await store.writeSession(record(sid), 0)
  const sideBefore = await fs.readFile(sidePath(sid), 'utf8')
  const sdkBefore = await fs.readFile(handle.sessionFile, 'utf8')
  const manifestBefore = await fs.readFile(sdk.paths(sid).manifestFile, 'utf8')
  assert.deepEqual(await store.writeSession(record(sid, { title: 'must reject', messages: [user('bad overwrite')] }), 0), { ok: false, rev: 1 })
  assert.equal(await fs.readFile(sidePath(sid), 'utf8'), sideBefore)
  assert.equal(await fs.readFile(handle.sessionFile, 'utf8'), sdkBefore)
  // A rejected write does not require any SDK history to exist.
  assert.deepEqual(await store.writeSession(record('missing-sdk-stale'), 9), { ok: false, rev: 0 })
  await assert.rejects(fs.stat(sidePath('missing-sdk-stale')), { code: 'ENOENT' })
  await store.patchSession(sid, { title: 'renamed', projectId: 'new-project', pinned: true, archived: true, model: { providerId: 'host-override', modelId: 'host-model' } })
  const read = await store.readSession(sid)
  assert.equal(read.title, 'renamed')
  assert.equal(read.projectId, 'new-project')
  assert.equal(read.pinned, true)
  assert.equal(read.archived, true)
  assert.equal(read.updatedAt, 2)
  assert.equal(read.lastMessageAt, 2)
  assert.deepEqual(read.runtimeState, record(sid).runtimeState)
  assert.equal(read.rev, 2)
  assert.equal(await fs.readFile(handle.sessionFile, 'utf8'), sdkBefore)
  assert.equal(await fs.readFile(sdk.paths(sid).manifestFile, 'utf8'), manifestBefore)
  assert.equal('messages' in await readSide(sid), false)
})

test('metadata failure after durable SDK append recovers projection from SDK, retaining prior metadata rev', async () => {
  const sid = 'pi-side-failure'
  const handle = await create(sid)
  await store.writeSession(record(sid))
  const sideBefore = await fs.readFile(sidePath(sid), 'utf8')
  const sdkBefore = await fs.readFile(handle.sessionFile, 'utf8')
  setWriteGuard((file) => {
    safeGuard(file)
    if (path.resolve(file) === path.resolve(sidePath(sid))) throw new Error('fixture metadata commit failure')
  })
  try {
    await assert.rejects(handle.withWriter(async (manager) => {
      manager.appendMessage(user('SDK survived failed metadata'))
      manager.appendMessage(assistant('SDK still authoritative'))
      await store.writeSession(record(sid, { title: 'must not commit', ui: [] }), 1)
    }), /fixture metadata commit failure/)
  } finally { setWriteGuard(safeGuard) }
  assert.equal(await fs.readFile(sidePath(sid), 'utf8'), sideBefore)
  assert.ok((await fs.readFile(handle.sessionFile, 'utf8')).startsWith(sdkBefore))
  const read = await store.readSession(sid)
  assert.equal(read.rev, 1)
  assert.equal(read.title, 'fixture title')
  assert.deepEqual(read.messages, handle.readActiveMessages())
  assert.deepEqual(read.ui.map((row) => row.content), ['SDK user', 'SDK answer', 'SDK survived failed metadata', 'SDK still authoritative'])
})

test('damaged metadata primary/backup recovers SDK projection rather than stale cached transcript', async () => {
  const sid = 'pi-side-recovery'
  const handle = await create(sid)
  await store.writeSession(record(sid))
  await store.writeSession(record(sid, { title: 'newer metadata' }), 1)
  await append(handle, user('newer SDK turn'), assistant('newer SDK answer'))
  await fs.writeFile(sidePath(sid), '{damaged primary')
  const recovered = await store.readSession(sid)
  assert.equal(recovered.backend, 'pi-session-manager')
  assert.equal(recovered.schemaVersion, 3)
  assert.equal(recovered.rev, 1)
  assert.deepEqual(recovered.messages, handle.readActiveMessages())
  assert.equal(recovered.ui.length, 4)
  assert.equal('messages' in await readSide(sid), false)
  await fs.writeFile(sidePath(sid), '{damaged again')
  await fs.writeFile(`${sidePath(sid)}.bak`, '{damaged backup')
  const memoryRecovered = await store.readSession(sid)
  assert.deepEqual(memoryRecovered.messages, handle.readActiveMessages())
  assert.equal(memoryRecovered.ui.length, 4)
})

test('Pi backend survives omitted backend in old API callers and refuses explicit legacy downgrade', async () => {
  const sid = 'pi-backend-retention'
  const handle = await create(sid)
  await store.writeSession(record(sid))
  const missingBackend = record(sid, { messages: [user('must not become legacy')] })
  delete missingBackend.backend
  await store.writeSession(missingBackend, 1)
  assert.equal((await readSide(sid)).backend, 'pi-session-manager')
  assert.equal('messages' in await readSide(sid), false)
  await assert.rejects(store.writeSession(record(sid, { backend: 'legacy' }), 2), code('BACKEND_DOWNGRADE'))
  assert.deepEqual((await store.readSession(sid)).messages, handle.readActiveMessages())
})

test('missing or malformed SDK history never falls back to host messages', async () => {
  const sid = 'pi-missing-history'
  await assert.rejects(store.writeSession(record(sid, { messages: [user('not an authority')] })), code('SESSION_NOT_FOUND'))
  await assert.rejects(fs.stat(sidePath(sid)), { code: 'ENOENT' })
  await fs.mkdir(path.dirname(sidePath(sid)), { recursive: true })
  await fs.writeFile(sidePath(sid), JSON.stringify(record(sid, { schemaVersion: 3, messages: [user('must not restore this')] })))
  await assert.rejects(store.readSession(sid), code('SESSION_NOT_FOUND'))
  const corruptSid = 'pi-broken-history'
  const handle = await create(corruptSid)
  await store.writeSession(record(corruptSid))
  await fs.appendFile(handle.sessionFile, '{partial SDK write')
  await assert.rejects(store.readSession(corruptSid), code('INVALID_TRANSCRIPT'))
  assert.equal((await fs.readFile(handle.sessionFile, 'utf8')).endsWith('{partial SDK write'), true)
})

test('legacy records retain their original history path and schema without automatic SDK import', async () => {
  const sid = 'legacy-compatible'
  const legacy = record(sid, { messages: [user('legacy source')], ui: [{ role: 'user', content: 'legacy UI' }], schemaVersion: 7 })
  delete legacy.backend
  assert.deepEqual(await store.writeSession(legacy, 0), { ok: true, rev: 1 })
  const read = await store.readSession(sid)
  assert.equal(read.backend, undefined)
  assert.equal(read.schemaVersion, 7)
  assert.deepEqual(read.messages, legacy.messages)
  assert.deepEqual(read.ui, legacy.ui)
  assert.deepEqual((await readSide(sid)).messages, legacy.messages)
  await store.patchSession(sid, { title: 'legacy rename' })
  assert.deepEqual((await readSide(sid)).messages, legacy.messages)
  assert.equal(await sdk.readManifest(sid), null)
  await assert.rejects(fs.stat(sdk.paths(sid).directory), { code: 'ENOENT' })
  const oldSid = 'legacy-no-version'
  const old = record(oldSid, { backend: 'legacy' })
  delete old.schemaVersion
  await store.writeSession(old)
  assert.equal((await store.readSession(oldSid)).schemaVersion, 2)
  assert.equal((await readSide(oldSid)).schemaVersion, undefined)
})

test('Pi projections use the same exact JSON shape before persistence and after reopening', async () => {
  const sid = 'pi-json-projection', handle = await create(sid)
  await store.writeSession(record(sid))
  const read = await store.readSession(sid)
  assert.deepEqual(read.ui, plain(read.ui), 'the returned projection must already omit optional undefined keys')
  assert.deepEqual(read.ui, (await readSide(sid)).ui)
  assertSdkRows(read.ui, handle)
  assert.equal(Object.hasOwn(read.ui[1], 'error'), false)
  await handle.withWriter((manager) => manager.appendMessage({ ...assistant('failure'), stopReason: 'error', errorMessage: 'real SDK error' }))
  const failed = await store.readSession(sid)
  assert.equal(failed.ui.at(-1).error, 'real SDK error')
  assert.equal(failed.ui.at(-1).interrupted, true)
  assertSdkRows(failed.ui, handle)
  handle.close()
  assert.deepEqual((await store.readSession(sid)).ui, failed.ui)
})

for (const scenario of ['confirmed', 'unconfirmed', 'provider-error', 'other-branch']) {
  test(`host stop provenance ${scenario} binds only the exact SDK entry and survives Store reopen`, async () => {
    const sid = `pi-stop-${scenario}`
    const stopReason = scenario === 'provider-error' ? 'error' : 'aborted'
    const expectedError = scenario === 'confirmed' ? undefined : 'Request was aborted'
    const terminalUsage = { input: 12, output: 3, cacheRead: 2, cacheWrite: 1, totalTokens: 18,
      cost: { input: 0.01, output: 0.003, cacheRead: 0.001, cacheWrite: 0.002, total: 0.016 } }
    const messages = [user('fixture'), { ...assistant('PARTIAL_ANSWER'), stopReason,
      errorMessage: 'Request was aborted', userAborted: true, usage: terminalUsage }]
    const handle = await create(sid, messages)
    const answerId = handle.manager.getLeafId()
    if (scenario !== 'unconfirmed') await handle.withWriter((manager) => {
      manager.appendCustomEntry('host.turn-abort', { assistantEntryId: answerId })
      if (scenario === 'other-branch') {
        // An abandoned branch's intent must not leak through a global entry scan.
        manager.branch(answerId)
        manager.appendCustomEntry('fixture.branch', {})
      }
    })
    const ui = projectedUi(handle)
    ui.at(-1).error = 'STALE_CACHE_ERROR'
    ui.at(-1).usage = { input: 12, output: 3 }
    const before = await fs.readFile(handle.sessionFile, 'utf8')
    await store.writeSession(record(sid, { ui }))
    handle.close()
    const reopened = await createPiSessionStore({ dataDir: data }).open(sid)
    try {
      const read = await store.readSession(sid)
      assert.equal(read.ui.at(-1).error, expectedError, 'untrusted message fields and unrelated branches cannot claim a host abort')
      assert.equal(read.ui.at(-1).interrupted, true)
      assert.equal(read.ui.at(-1).content, 'PARTIAL_ANSWER')
      assert.equal(read.ui.at(-1).entryId, answerId)
      assert.deepEqual(read.ui.at(-1).usage, terminalUsage, 'canonical SDK usage replaces stale renderer annotations without changing abort provenance')
      assert.deepEqual(reopened.readActiveMessages(), messages, 'raw provider diagnostics and metadata stay unchanged')
      assert.deepEqual(read.ui, (await readSide(sid)).ui)
      const stale = await readSide(sid)
      stale.ui.at(-1).error = 'STALE_CACHE_ERROR'
      await fs.writeFile(sidePath(sid), JSON.stringify(stale))
      const repaired = await store.readSession(sid)
      assert.equal(repaired.ui.at(-1).error, expectedError)
      assert.equal((await store.writeSession(repaired, repaired.rev)).ok, true)
      assert.equal((await readSide(sid)).ui.at(-1).error, expectedError)
      assert.equal(await fs.readFile(reopened.sessionFile, 'utf8'), before)
    } finally { reopened.close() }
  })
}

test('a malformed cached neighbour cannot erase bound attachments; malformed annotations remain explicitly unbound', async () => {
  const sid = 'pi-mixed-cache', handle = await create(sid)
  await store.writeSession(record(sid))
  const side = await readSide(sid)
  side.ui[0].attachments = ['retained-before-reference-index.png']
  side.ui[0].vendor = { unknown: { values: [null, false, 7, 'opaque'] } }
  const broken = { id: 'malformed-neighbour', entryId: side.ui[1].entryId, role: 'assistant', content: '', tools: [null], attachments: ['unverified.png'] }
  side.ui[1] = broken
  await fs.writeFile(sidePath(sid), JSON.stringify(side))
  const read = await store.readSession(sid)
  assertSdkRows(read.ui, handle)
  assert.deepEqual(read.ui[0].attachments, side.ui[0].attachments)
  assert.deepEqual(read.ui[0].vendor, side.ui[0].vendor)
  assert.equal(read.ui[1].attachments, undefined)
  assert.deepEqual(read.uiUnboundReferences, [{ sourceUiId: broken.id, reference: { attachments: broken.attachments } }])
  await store.writeSession(read, read.rev)
  const durable = await readSide(sid)
  durable.ui = []
  await fs.writeFile(sidePath(sid), JSON.stringify(durable))
  assert.deepEqual((await store.readSession(sid)).ui, read.ui)
})

test('SDK image-processing hints are ignored only as known suffixes, while body edits clear request provenance', async () => {
  const request = { text: 'question\n\ncontext', images: ['readable.png'], context: '\n\ncontext' }
  const stable = { role: 'user', entryId: 'request-entry', content: request.text, request }
  const hints = [
    '[Image omitted: could not be resized below the inline image size limit.]',
    '[Image omitted: could not be converted to a supported inline image format.]',
    '[Image converted from image/webp to image/png.]',
    '[Image: original 1200x800, displayed at 768x512. Multiply coordinates by 1.56 to map to original image.]'
  ]
  for (const suffix of [...hints, hints.join('\n'), hints.join('\n\n')]) {
    const row = uiFromTranscript([{ ...stable, content: `${request.text}\n\n${suffix}` }])[0]
    assert.equal(row.id, 'pi-request-entry')
    assert.deepEqual(row.request, request, suffix)
    assert.deepEqual(row.images, [{ path: 'readable.png' }])
  }
  for (const content of [
    'rewritten question',
    `${request.text} changed\n\n${hints[0]}`,
    `${hints[0]}\n\n${request.text}`,
    `${request.text}\n${hints[0]}`,
    `${request.text}\n\n${hints[0]}\nrewritten body`,
    `${request.text}\n\n[Image omitted: forged cache claim.]`,
    `${request.text}\n\n[Image omitted: could not be resized below the inline image size limit]`,
    `${request.text}\n\n[Image converted from forged prose to image/png.]`,
    `${request.text}\n\n${hints[3].replace('1.56', '1..56')}`,
    `${request.text}\n\n${hints[0]}\n[Image omitted: forged cache claim.]`
  ]) {
    const edited = uiConsistentWith(uiFromTranscript([stable]), [{ ...stable, content }])[0]
    assert.equal(edited.request, undefined, content)
    assert.equal(edited.images, undefined, content)
  }
})

test('SDK request projection requires entry identity and canonical request metadata, never cache text or position', () => {
  const request = { text: 'same question', images: ['bound.png'] }
  const canonical = { role: 'user', entryId: 'request-owner', content: request.text, request }
  const cache = uiFromTranscript([canonical])
  for (const entryId of [undefined, '']) {
    const row = uiFromTranscript([{ ...canonical, entryId }])[0]
    assert.equal(row.request, undefined)
    assert.equal(row.images, undefined)
  }
  for (const source of [
    { role: 'user', entryId: 'request-owner', content: request.text },
    { ...canonical, request: undefined },
    { ...canonical, request: { ...request, context: 'not a suffix' } },
    { role: 'user', entryId: 'different-owner', content: request.text }
  ]) {
    const row = uiConsistentWith(cache, [source])[0]
    assert.equal(row.request, undefined)
    assert.equal(row.images, undefined)
  }
  const inserted = uiConsistentWith(cache, [
    { role: 'user', entryId: 'different-owner', content: request.text }, canonical
  ])
  assert.equal(inserted[0].request, undefined)
  assert.deepEqual(inserted[1].request, request)
  assert.deepEqual(cache[0].request, request, 'projection must not mutate its cached input')
})

test('metadata-only compatibility writes retain verified annotations from pre-index Pi caches', async () => {
  const sid = 'pi-pre-index-references', handle = await create(sid)
  await store.writeSession(record(sid))
  const side = await readSide(sid)
  side.ui[0].attachments = ['cache-only-reference.pdf']
  side.ui[0].vendor = { preserve: ['opaque', null, false] }
  delete side.uiReferences
  delete side.uiUnboundReferences
  await fs.writeFile(sidePath(sid), JSON.stringify(side))
  await store.writeSession(record(sid, { title: 'metadata-only caller', ui: [] }), side.rev)
  const read = await store.readSession(sid)
  assertSdkRows(read.ui, handle)
  assert.deepEqual(read.ui[0].attachments, side.ui[0].attachments)
  assert.deepEqual(read.ui[0].vendor, side.ui[0].vendor)
  assert.equal(read.title, 'metadata-only caller')
  assert.deepEqual((await readSide(sid)).uiReferences[read.ui[0].entryId].attachments, side.ui[0].attachments)
})

test('duplicate SDK associations and conflicting identities never move attachments to a same-text neighbour', async () => {
  const sid = 'pi-conflicting-cache', handle = await create(sid, [user('same'), user('same')])
  const rows = projectedUi(handle)
  await store.writeSession(record(sid, { ui: [
    { ...rows[0], id: 'duplicate-first', attachments: ['ambiguous-one.png'] },
    { ...rows[0], id: 'duplicate-second', attachments: ['ambiguous-two.png'] },
    { ...rows[1], entryId: rows[0].entryId, attachments: ['conflicting.png'] },
    { ...rows[0], id: 'wrong-role', role: 'assistant', attachments: ['wrong-role.png'] }
  ] }))
  const read = await store.readSession(sid)
  assert.deepEqual(read.ui, rows)
  assertSdkRows(read.ui, handle)
  assert.deepEqual(read.uiUnboundReferences.map((entry) => entry.sourceUiId).sort(), ['duplicate-first', 'duplicate-second', rows[1].id, 'wrong-role'].sort())
  assert.deepEqual(read.uiUnboundReferences.map((entry) => entry.reference.attachments[0]).sort(), ['ambiguous-one.png', 'ambiguous-two.png', 'conflicting.png', 'wrong-role.png'].sort())
  const before = await fs.readFile(handle.sessionFile, 'utf8')
  await store.writeSession(read, read.rev)
  assert.equal(await fs.readFile(handle.sessionFile, 'utf8'), before)
  assert.deepEqual((await store.readSession(sid)).ui, rows)
})

test('canonical tool identity and full arguments override poisoned caches without dropping independent tool annotations', async () => {
  const sid = 'pi-tools-reference-merge'
  const calls = ['a', 'b'].map((id) => ({ type: 'toolCall', id: `call-${id}`, name: 'read_file', arguments: { path: `${id}.txt`, nested: { exact: [1, null, false] } } }))
  const handle = await create(sid, [user('read both'), { ...assistant(''), content: calls, stopReason: 'toolUse' }])
  let ui = projectedUi(handle)
  ui[1].tools[0].change = { receipt: 'first' }
  await store.writeSession(record(sid, { ui }))
  ui = projectedUi(handle)
  ui[1].tools[1].vendor = { receipt: 'second' }
  await store.writeSession(record(sid, { ui }), 1)
  const read = await store.readSession(sid)
  assert.deepEqual(read.ui[1].tools[0].change, { receipt: 'first' })
  assert.deepEqual(read.ui[1].tools[1].vendor, { receipt: 'second' })
  const source = piTranscriptForUi(handle.manager)
  const poisoned = projectedUi(handle)
  poisoned[1].tools[0].name = 'foreign_tool'
  poisoned[1].tools[0].args = { path: 'forged.txt' }
  poisoned[1].tools[0].change = { keep: true }
  const { uiConsistentWith } = await import('../src/shared/transcriptUi.ts')
  const repaired = uiConsistentWith(poisoned, source, { authoritative: true })
  assertSdkRows(repaired, handle)
  assert.deepEqual(repaired[1].tools[0].change, { keep: true })
  assert.deepEqual(read.ui[1].tools.map((tool) => tool.args), calls.map((call) => call.arguments))
})

test('real SDK request metadata, unknown blocks and custom records survive cache loss, context edits, branch reopen and fork', async () => {
  const sid = 'pi-request-provenance'
  const image = { type: 'image', data: 'ZmFrZS1maXh0dXJl', mimeType: 'image/png' }
  const unknownBlock = { type: 'vendor.opaque.v7', payload: { values: ['untouched', null, false, 23] } }
  const request = { text: 'actual expanded request\n引用上下文', images: ['fixture-only.png'], context: '\n引用上下文' }
  const handle = await create(sid, [user('same old question'), assistant('old answer'),
    { ...user(request.text), content: [{ type: 'text', text: request.text }, image, unknownBlock], request }])
  const entryId = handle.manager.getLeafId()
  let opaqueId
  await handle.withWriter((manager) => { opaqueId = manager.appendCustomEntry('vendor.unknown.v99', { opaque: { full: [null, 7, 'keep'] } }) })
  await store.writeSession(record(sid, { ui: [{ id: 'temporary-unbound', role: 'user', content: request.text, tools: [], request: { ...request, text: 'untrusted local snapshot' } }] }))
  let read = await store.readSession(sid)
  const row = read.ui.find((row) => row.entryId === entryId)
  assert.deepEqual(row.request, request)
  assert.deepEqual(row.images, [{ path: request.images[0] }])
  assert.equal(row.id, `pi-${entryId}`)
  assert.deepEqual(read.messages.at(-1).content, [{ type: 'text', text: request.text }, image, unknownBlock])
  row.attachments = ['identity-bound-reference.pdf']
  row.vendor = { unknown: { keep: [false, null, 17] } }
  await store.writeSession(read, read.rev)
  await handle.withWriter((manager) => manager.appendCompaction('kept request', entryId, 100))
  const saved = await readSide(sid)
  saved.ui = []
  await fs.writeFile(sidePath(sid), JSON.stringify(saved))
  read = await store.readSession(sid)
  assert.equal(read.ui.length, 1)
  assert.deepEqual(read.ui[0].request, request)
  assert.deepEqual(read.ui[0].attachments, row.attachments)
  assert.deepEqual(read.ui[0].vendor, row.vendor)
  const fork = await handle.fork({ sid: `${sid}-fork` })
  await store.writeSession(record(`${sid}-fork`, { ui: read.ui, uiReferences: read.uiReferences }))
  assert.deepEqual((await store.readSession(`${sid}-fork`)).ui, read.ui)
  await handle.withWriter((manager) => manager.appendContextEdit(entryId, { content: 'edited canonical question' }))
  read = await store.readSession(sid)
  assert.equal(read.ui[0].content, 'edited canonical question')
  assert.equal(read.ui[0].request, undefined, 'context edit cannot replay the now different request text')
  assert.equal(read.ui[0].images, undefined)
  assert.deepEqual(read.ui[0].attachments, row.attachments)
  const diskBefore = await fs.readFile(handle.sessionFile, 'utf8')
  handle.close()
  const reopened = await sdk.open(sid)
  assert.deepEqual((await store.readSession(sid)).ui, read.ui)
  assert.deepEqual((await sdk.readSnapshot(sid)).entries.find((entry) => entry.id === opaqueId).data, { opaque: { full: [null, 7, 'keep'] } })
  await reopened.branch(entryId)
  const original = await store.readSession(sid)
  assert.deepEqual(original.ui.at(-1).request, request)
  assert.deepEqual(original.ui.at(-1).attachments, row.attachments)
  assert.equal((await fs.readFile(handle.sessionFile, 'utf8')).startsWith(diskBefore), true)
  assert.deepEqual((await store.readSession(`${sid}-fork`)).ui[0].request, request)
  assertSdkRows(original.ui, reopened)
  fork.close(); reopened.close()
})

test('unbound duplicate identities retain every conflicting attachment through metadata writes and reopen', async () => {
  const sid = 'pi-unbound-duplicate-preservation', handle = await create(sid)
  const duplicates = ['first.pdf', 'second.pdf'].map((attachment) => ({
    id: 'same-unverified-id', role: 'user', content: 'same', tools: [], attachments: [attachment]
  }))
  await store.writeSession(record(sid, { ui: duplicates }))
  let read = await store.readSession(sid)
  assertSdkRows(read.ui, handle)
  assert.deepEqual(read.uiUnboundReferences.map((row) => row.reference.attachments), [['first.pdf'], ['second.pdf']])
  await store.writeSession(read, read.rev)
  await store.patchSession(sid, { title: 'preserve both' })
  read = await store.readSession(sid)
  assert.deepEqual(read.uiUnboundReferences.map((row) => row.reference.attachments), [['first.pdf'], ['second.pdf']])
  assert.deepEqual((await readSide(sid)).uiUnboundReferences, read.uiUnboundReferences)
})

test('opaque UI records, missing row IDs and orphan reference owners remain reviewable without entering SDK history', async () => {
  const sid = 'pi-opaque-cache-preservation', handle = await create(sid)
  const opaque = [
    { id: 'vendor-event', role: 'vendor.future', content: { untouched: [null, false, 42] }, tools: { future: true }, attachments: ['future.pdf'] },
    { type: 'vendor.no-ui-id', payload: { nested: ['opaque', null] }, attachments: ['no-id.pdf'] }
  ]
  const before = await fs.readFile(handle.sessionFile, 'utf8')
  await store.writeSession(record(sid, { ui: opaque, uiReferences: { 'missing-entry': { attachments: ['orphan.pdf'], vendor: { preserve: true } } } }))
  let read = await store.readSession(sid)
  assertSdkRows(read.ui, handle)
  assert.deepEqual(read.uiUnboundReferences.filter((row) => row.reference.preservedRecord).map((row) => row.reference.preservedRecord), opaque)
  assert.deepEqual(read.uiUnboundReferences.find((row) => row.sourceUiId === 'pi-missing-entry')?.reference,
    { attachments: ['orphan.pdf'], vendor: { preserve: true } })
  await store.writeSession(read, read.rev)
  const saved = await readSide(sid)
  saved.ui = []
  await fs.writeFile(sidePath(sid), JSON.stringify(saved))
  read = await store.readSession(sid)
  assert.deepEqual(read.uiUnboundReferences, saved.uiUnboundReferences)
  assert.equal(await fs.readFile(handle.sessionFile, 'utf8'), before)
})
