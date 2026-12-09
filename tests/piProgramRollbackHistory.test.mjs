import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createPiSessionStore } from '../src/main/piSessionStore.ts'
import { verifyUpgradeHistory, verifyReturnedMetadata } from '../scripts/pi-program-rollback-history.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const encode = object => Buffer.from(JSON.stringify(object, null, 2) + '\n')
const user = text => ({ role: 'user', content: [{ type: 'text', text }], timestamp: 100 })
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-rollback-history-test-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }))
  const store = createPiSessionStore({ dataDir: root }), sid = 'rollback-history'
  const handle = await store.importLegacy({ sid, cwd: root, messages: [user('original question')] })
  await handle.withWriter(manager => manager.appendMessage(user('inactive branch history')))
  await handle.rewind({ userTurnIndex: 0 })
  await handle.withWriter(manager => manager.appendMessage(user('active branch history')))
  const files = store.paths(sid)
  const capture = async () => ({ session: await fs.readFile(files.sessionFile), manifest: await fs.readFile(files.manifestFile), original: await fs.readFile(files.originalFile) })
  const before = await capture(), snapshotBefore = await store.readSnapshot(sid)
  const startedAt = new Date().toISOString()
  await handle.withWriter(manager => manager.appendModelChange('custom', ''))
  const finishedAt = new Date().toISOString()
  const after = await capture(), snapshotAfter = await store.readSnapshot(sid)
  handle.close()
  return { before, after, times: { startedAt, finishedAt }, snapshotBefore, snapshotAfter, store, files, capture }
}

// Give each corrupted JSONL its own matching hash/size. Negative controls must
// catch semantic changes even when the attacker also supplies a consistent manifest.
function rewrite(after, changeRecords = records => records, changeManifest = () => {}) {
  const records = changeRecords(after.session.toString().trimEnd().split('\n').map(JSON.parse))
  const session = Buffer.from(records.map(record => JSON.stringify(record)).join('\n') + '\n')
  const manifest = JSON.parse(after.manifest)
  manifest.committedBytes = session.length
  manifest.committedFingerprint = sha(session)
  changeManifest(manifest)
  return { ...after, session, manifest: encode(manifest) }
}

test('rollback history accepts a real SDK initial model append and preserves active/inactive history exactly', async t => {
  const { before, after, times, snapshotBefore, snapshotAfter } = await fixture(t)
  const result = verifyUpgradeHistory(before, after, times)
  assert.equal(result.change, 'initial-model-setting-appended')
  assert.equal(result.historyBytesUnchanged, false)
  assert.equal(result.existingHistoryBytesPreserved, true)
  assert.equal(result.originalBytesPreserved, true)
  assert.equal(result.appendedEntries.length, 1)
  assert.deepEqual(result.before.snapshot, snapshotBefore.snapshot)
  assert.deepEqual(result.after.snapshot, snapshotAfter.snapshot)
  assert.deepEqual(snapshotAfter.entries, [...snapshotBefore.entries, ...result.appendedEntries])
  assert.deepEqual(snapshotAfter.messages, snapshotBefore.messages)
  assert.deepEqual(snapshotAfter.uiMessages, snapshotBefore.uiMessages)
  assert.equal(snapshotBefore.entries.filter(entry => entry.type === 'message').length, 3)
  assert.equal(snapshotBefore.messages.length, 1)
})

test('rollback history accepts an exact byte-identical startup without manufacturing an allowed change', async t => {
  const { before, times } = await fixture(t)
  const result = verifyUpgradeHistory(before, before, times)
  assert.equal(result.change, 'unchanged')
  assert.equal(result.historyBytesUnchanged, true)
  assert.deepEqual(result.appendedEntries, [])
})

test('returned metadata verifies a real no-op SDK writer commit and rejects a corrupted on-disk manifest with matching hash', async t => {
  const { store, files, capture } = await fixture(t), sid = 'rollback-history'
  const host = JSON.stringify({ id: sid, backend: 'pi-session-manager', rev: 11, updatedAt: 1000 })
  const captureState = async () => {
    const bytes = await capture(), metadata = { sid, host: Buffer.from(host).toString('base64'), backup: Buffer.from(host).toString('base64') }
    const sessions = ['json', 'json.bak'].map(suffix => ({ path: `${sid}.${suffix}`, size: Buffer.byteLength(host), sha256: sha(host), mtimeMs: 1000 }))
    const sdkFiles = []
    for (const [name, source] of Object.entries({ session: files.sessionFile, manifest: files.manifestFile, original: files.originalFile })) {
      metadata[name] = bytes[name].toString('base64')
      const stat = await fs.stat(source)
      sdkFiles.push({ path: path.join(sid, path.basename(source)), size: stat.size, sha256: sha(bytes[name]), mtimeMs: stat.mtimeMs })
    }
    return { sessions, sdkFiles, metadata }
  }
  const before = await captureState(), handle = await store.open(sid)
  const startedAt = new Date().toISOString()
  await handle.withWriter(() => {})
  handle.close()
  const after = await captureState()
  const startup = { startedAt, finishedAt: new Date().toISOString() }
  const result = verifyReturnedMetadata(before, after, startup)
  assert.equal(result.result.host, 'unchanged')
  assert.equal(result.result.sdk.change, 'single-revision-time-commit')
  assert.equal(result.result.sdk.historyBytesAndMtimesUnchanged, true)
  const damaged = JSON.parse(Buffer.from(after.metadata.manifest, 'base64'))
  damaged.activeLeafId = 'badc0ffe'
  await fs.writeFile(files.manifestFile, encode(damaged))
  const corrupted = await captureState()
  assert.throws(() => verifyReturnedMetadata(before, corrupted, startup), /manifest changes exceed/)
})

const corruptions = [
  ['rewritten inactive branch message', records => { records[2].message.content[0].text = 'silently replaced'; return records }],
  ['removed inactive branch entry', records => records.filter((_, index) => index !== 2)],
  ['rewritten branch parent', records => { records[3].parentId = records[1].id; return records }],
  ['a new user request', records => { records.at(-1).type = 'message'; records.at(-1).message = user('unexpected request'); return records }],
  ['a tool execution record', records => { records.at(-1).type = 'message'; records.at(-1).message = { role: 'toolResult', content: [] }; return records }],
  ['an arbitrary metadata entry', records => { records.at(-1).type = 'thinking_level_change'; return records }],
  ['a second appended entry', records => [...records, { ...records.at(-1), id: 'abcdef12' }]],
  ['a different model provider', records => { records.at(-1).provider = 'real-provider'; return records }],
  ['a nonempty model identity', records => { records.at(-1).modelId = 'real-model'; return records }],
  ['a hidden extra field', records => { records.at(-1).extra = 'not allowed'; return records }],
  ['an entry attached to the inactive branch', records => { records.at(-1).parentId = records[2].id; return records }],
  ['a duplicate historical entry ID', records => { records.at(-1).id = records[2].id; return records }],
  ['a timestamp outside the candidate process', records => { records.at(-1).timestamp = '2000-01-01T00:00:00.000Z'; return records }]
]
for (const [name, changeRecords] of corruptions) test(`rollback history rejects ${name} even with a matching new fingerprint`, async t => {
  const { before, after, times } = await fixture(t)
  assert.throws(() => verifyUpgradeHistory(before, rewrite(after, changeRecords), times))
})

for (const [name, changeManifest] of [
  ['revision jump', manifest => { manifest.revision++ }],
  ['different active leaf', manifest => { manifest.activeLeafId = 'abcdef12' }],
  ['altered retained-import metadata', manifest => { manifest.import.sourcePath = 'different-source.json' }],
  ['changed session identity', manifest => { manifest.sdkSessionId = 'different-session' }]
]) test(`rollback history rejects ${name} instead of ignoring manifest changes`, async t => {
  const { before, after, times } = await fixture(t)
  assert.throws(() => verifyUpgradeHistory(before, rewrite(after, undefined, changeManifest), times))
})

test('rollback history rejects manifest-only revision repair, changed original bytes, truncation and an incomplete suffix', async t => {
  const { before, after, times } = await fixture(t)
  const manifest = JSON.parse(before.manifest)
  manifest.revision++
  assert.throws(() => verifyUpgradeHistory(before, { ...before, manifest: encode(manifest) }, times), /manifest-only/)
  assert.throws(() => verifyUpgradeHistory(before, { ...after, original: Buffer.from('changed original') }, times), /original bytes changed/)
  assert.throws(() => verifyUpgradeHistory(before, { ...after, session: before.session.subarray(0, 30) }, times))
  const incomplete = { ...after, session: after.session.subarray(0, -1) }
  const next = JSON.parse(after.manifest)
  next.committedBytes = incomplete.session.length
  next.committedFingerprint = sha(incomplete.session)
  incomplete.manifest = encode(next)
  assert.throws(() => verifyUpgradeHistory(before, incomplete, times), /complete startup metadata/)
})
