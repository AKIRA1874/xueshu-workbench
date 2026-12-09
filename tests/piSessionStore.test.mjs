import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { getCurrentSystemMessage } from '@earendil-works/pi-ai'
import { createPiSessionStore, persistPiBranch, activePiMessageEntries } from '../src/main/piSessionStore.ts'

const system = (content = '', sections) => ({ role: 'system', content, ...(sections === undefined ? {} : { sections }), timestamp: 122 })
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }], timestamp: 123 })
const usage = { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0.1, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.2 } }
const assistant = (text) => ({ role: 'assistant', content: [{ type: 'text', text }], api: 'openai-completions', provider: 'fixture-provider', model: 'fixture-model', usage, stopReason: 'stop', timestamp: 124 })
const toolCall = () => ({ ...assistant(''), content: [{ type: 'toolCall', id: 'call-kept-001', name: 'write_file', arguments: { path: 'must-not-exist.txt', content: 'never execute' } }], stopReason: 'toolUse' })
const toolResult = () => ({ role: 'toolResult', toolCallId: 'call-kept-001', toolName: 'write_file', content: [{ type: 'text', text: 'fixture result' }], isError: false, timestamp: 125 })
const texts = (handle) => handle.readActiveMessages().flatMap((message) => Array.isArray(message.content) ? message.content.filter((item) => item.type === 'text').map((item) => item.text) : [message.content])
const errorCode = (code) => (error) => error?.code === code
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-pi-session-store-'))
  t.after(async () => { await fs.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 25 }) })
  const cwd = path.join(root, 'workspace')
  await fs.mkdir(cwd)
  return { root, cwd, store: createPiSessionStore({ dataDir: path.join(root, 'data') }) }
}
async function append(handle, ...messages) { return handle.withWriter((manager) => messages.map((message) => manager.appendMessage(message))) }

test('real SDK disk reopen retains message entries, model/thinking and one stable manager identity', async (t) => {
  const { store, cwd } = await fixture(t)
  const handle = await store.create('disk-reopen', cwd)
  const manager = handle.manager
  assert.equal(manager instanceof SessionManager, true)
  assert.equal(handle.sessionFile, store.paths('disk-reopen').sessionFile)
  assert.deepEqual(texts(handle), [])
  await handle.withWriter((writer) => {
    assert.equal(writer, manager)
    writer.appendModelChange('fixture-provider', 'fixture-model')
    writer.appendThinkingLevelChange('high')
    writer.appendCustomEntry('heimao.ui.fixture', { title: 'host-only title' })
    writer.appendMessage(user('one'))
    writer.appendMessage(assistant('answer one'))
  })
  assert.equal(handle.manager, manager)
  const direct = SessionManager.open(handle.sessionFile, path.dirname(handle.sessionFile))
  assert.deepEqual(direct.buildSessionContext(), manager.buildSessionContext())
  const reopened = await createPiSessionStore({ dataDir: path.dirname(store.root) }).open('disk-reopen')
  assert.deepEqual(texts(reopened), ['one', 'answer one'])
  assert.deepEqual(reopened.manager.buildSessionContext().model, { provider: 'fixture-provider', modelId: 'fixture-model' })
  assert.equal(reopened.manager.buildSessionContext().thinkingLevel, 'high')
  assert.equal(activePiMessageEntries(reopened.manager).length, 2)
  const manifest = JSON.parse(await fs.readFile(store.paths('disk-reopen').manifestFile, 'utf8'))
  assert.equal(manifest.backend, 'pi-session-manager')
  assert.equal('messages' in manifest, false)
  assert.equal('ui' in manifest, false)
  assert.equal(manifest.activeLeafId, direct.getLeafId())
})

test('SDK system content and section deltas survive commit, live snapshot, reopen and legacy import', async (t) => {
  const { store, cwd } = await fixture(t)
  const messages = [
    system('base instructions', { preamble: 'base', rules: 'old rules', obsolete: 'remove me' }),
    user('visible question'),
    system([{ type: 'text', text: 'added instructions', textSignature: 'fixture-signature' }], { rules: 'new rules', obsolete: null }),
    system('', {}),
    system([]),
    assistant('visible answer')
  ]
  const handle = await store.create('system-disk', cwd)
  await append(handle, ...messages)
  const lease = await handle.acquireWriter()
  const patch = system('', { rules: 'live rules', project_context: 'fixture project' })
  try {
    lease.manager.appendMessage(patch)
    const manifestBefore = await fs.readFile(store.paths('system-disk').manifestFile, 'utf8')
    const live = await store.readSnapshot('system-disk')
    assert.deepEqual(live.messages, [...messages, patch])
    assert.deepEqual(live.entries.filter((entry) => entry.type === 'message').map((entry) => entry.message), [...messages, patch])
    assert.equal(await fs.readFile(store.paths('system-disk').manifestFile, 'utf8'), manifestBefore)
    assert.deepEqual(getCurrentSystemMessage(live.messages), system('base instructions\n\nadded instructions', {
      preamble: 'base', rules: 'live rules', project_context: 'fixture project'
    }))
  } finally { await lease.release() }
  const disk = await fs.readFile(handle.sessionFile, 'utf8')
  const reopened = await createPiSessionStore({ dataDir: path.dirname(store.root) }).open('system-disk')
  assert.deepEqual(reopened.readActiveMessages(), [...messages, patch])
  assert.deepEqual(SessionManager.open(handle.sessionFile, path.dirname(handle.sessionFile)).buildSessionContext().messages, [...messages, patch])
  assert.equal(await fs.readFile(handle.sessionFile, 'utf8'), disk)
  const imported = await store.importLegacy({ sid: 'system-import', cwd, messages })
  assert.deepEqual(imported.readActiveMessages(), messages)
  assert.deepEqual((await store.open('system-import')).readActiveMessages(), messages)
  assert.equal(imported.manifest.import.status, 'complete')
})

const invalidSystemMessages = [
  { ...system('text'), role: 'developer' },
  { ...system('text'), role: 'system-extra' },
  { ...system('text'), role: 'tool' },
  { ...system('text'), role: null },
  { ...system('text'), content: null },
  { ...system('text'), content: 42 },
  { ...system('text'), content: undefined },
  system([null]),
  system(['raw block']),
  system([{ type: 'text' }]),
  system([{ type: 'text', text: 7 }]),
  system([{ type: 'text', text: 'valid', textSignature: {} }]),
  system([{ type: 'image', data: 'fixture', mimeType: 'image/png' }]),
  system([{ type: 'thinking', thinking: 'not instructions' }]),
  system([{ type: 'toolCall', id: 'call', name: 'write_file', arguments: {} }]),
  system([{ type: 'text', text: 'valid' }, { type: 'unknown', text: 'invalid' }]),
  system('', null),
  system('', []),
  system('', 'raw sections'),
  system('', { rules: 1 }),
  system('', { rules: false }),
  system('', { rules: {} }),
  system('', { rules: [] }),
  system('', { valid: 'allowed', invalid: { type: 'text', text: 'not a section string' } }),
  { ...system('text'), timestamp: undefined },
  { ...system('text'), timestamp: '122' },
  { ...system('text'), timestamp: Infinity }
]

test('invalid system messages and unknown roles fail import without publishing or modifying the source', async (t) => {
  const { root, store, cwd } = await fixture(t)
  for (const [index, message] of invalidSystemMessages.entries()) {
    const sid = `invalid-system-import-${index}`
    const sourcePath = path.join(root, `${sid}.json`)
    const original = JSON.stringify({ messages: [message] }) + '\n'
    await fs.writeFile(sourcePath, original)
    await assert.rejects(store.importLegacy({ sid, cwd, messages: [message], sourcePath }), errorCode('INVALID_MESSAGE'))
    assert.equal(await fs.readFile(sourcePath, 'utf8'), original)
    assert.equal(await store.readManifest(sid), null)
    assert.equal(await store.open(sid), null)
    await assert.rejects(fs.stat(store.paths(sid).directory), { code: 'ENOENT' })
  }
})

test('invalid system SDK suffixes fail checkpoint, snapshot and reopen without modifying committed history', async (t) => {
  const { store, cwd } = await fixture(t)
  for (const [index, message] of invalidSystemMessages.entries()) {
    const sid = `invalid-system-sdk-${index}`
    const handle = await store.create(sid, cwd)
    await append(handle, user('committed history'))
    const manifestBefore = await fs.readFile(store.paths(sid).manifestFile, 'utf8')
    const before = await fs.readFile(handle.sessionFile, 'utf8')
    await assert.rejects(append(handle, message), errorCode('INVALID_MESSAGE'))
    const invalid = await fs.readFile(handle.sessionFile, 'utf8')
    assert.ok(invalid.startsWith(before))
    await assert.rejects(store.readSnapshot(sid), errorCode('INVALID_MESSAGE'))
    await assert.rejects(store.open(sid), errorCode('INVALID_MESSAGE'))
    assert.equal(await fs.readFile(store.paths(sid).manifestFile, 'utf8'), manifestBefore)
    assert.equal(await fs.readFile(handle.sessionFile, 'utf8'), invalid)
    await assert.rejects(fs.stat(store.paths(sid).lockFile), { code: 'ENOENT' })
  }
})

test('legacy fixture import retains exact original and is idempotent across restarts', async (t) => {
  const { root, store, cwd } = await fixture(t)
  const originalFile = path.join(root, 'legacy.fixture.json')
  const messages = [user('import me'), assistant('old answer')]
  const bytes = JSON.stringify({ id: 'legacy', schemaVersion: 2, ui: [{ text: 'retained UI' }], runtimeState: { state: 'idle' }, messages }, null, 3) + '\n'
  await fs.writeFile(originalFile, bytes)
  const input = { sid: 'legacy', cwd, messages, sourcePath: originalFile, sourceFormatVersion: 2 }
  const first = await store.importLegacy(input)
  const firstBytes = await fs.readFile(first.sessionFile, 'utf8')
  assert.equal(await fs.readFile(originalFile, 'utf8'), bytes)
  assert.equal(await fs.readFile(store.paths('legacy').originalFile, 'utf8'), bytes)
  assert.equal(first.manifest.import.status, 'complete')
  assert.equal(first.manifest.previousBackend, 'legacy-messages')
  assert.equal(first.manifest.import.formatVersion, 1)
  await append(first, user('new SDK-only turn'))
  const afterAppend = await fs.readFile(first.sessionFile, 'utf8')
  assert.ok(afterAppend.startsWith(firstBytes))
  const importedAgain = await createPiSessionStore({ dataDir: path.dirname(store.root) }).importLegacy(input)
  assert.equal(await fs.readFile(importedAgain.sessionFile, 'utf8'), afterAppend)
  assert.equal(importedAgain.manifest.revision, first.manifest.revision)
  assert.deepEqual(texts(importedAgain), ['import me', 'old answer', 'new SDK-only turn'])
  await assert.rejects(store.importLegacy({ ...input, messages: [user('different snapshot')] }), errorCode('IMPORT_CONFLICT'))
  assert.equal(await fs.readFile(originalFile, 'utf8'), bytes)
})

test('C16 retained legacy fork boundary rejects missing or altered evidence', async (t) => {
  const { root, store, cwd } = await fixture(t)
  const parentMessages = [user('parent question'), assistant('parent answer')]
  const parentFile = path.join(root, 'data', 'sessions', 'legacy-parent.json')
  const parentBytes = Buffer.from(JSON.stringify({ id: 'legacy-parent', messages: parentMessages,
    ui: [{ id: 'parent-user', role: 'user' }, { id: 'parent-answer', role: 'assistant' }] }) + '\n')
  await fs.mkdir(path.dirname(parentFile), { recursive: true }); await fs.writeFile(parentFile, parentBytes)
  const sourcePath = path.join(root, 'legacy-child.json')
  const source = { id: 'legacy-child', parentId: 'legacy-parent', branchAt: { userCount: 1, userTurnIndex: 0, parentMessageId: 'parent-answer' }, messages: parentMessages }
  const sourceBytes = Buffer.from(JSON.stringify(source) + '\n')
  await fs.writeFile(sourcePath, sourceBytes)
  const handle = await store.importLegacy({ sid: source.id, cwd, messages: source.messages, sourcePath })
  const paths = store.paths(source.id), manifestBytes = await fs.readFile(paths.manifestFile), transcript = await fs.readFile(paths.sessionFile)
  const inherited = handle.manifest.import.inheritedUsage
  assert.equal(inherited.messageCount, 2); assert.equal(inherited.throughEntryId, handle.manager.getEntries()[1].id)
  const parentCopy = path.join(paths.directory, inherited.parentOriginalFile)
  assert.deepEqual(await fs.readFile(parentCopy), parentBytes)
  // The current parent may later change or disappear. Reopen checks the retained proof, not today's parent history.
  await fs.unlink(parentFile)
  assert.deepEqual((await store.open(source.id)).readActiveMessages(), parentMessages)
  for (const damage of ['missing-boundary', 'wrong-anchor', 'wrong-count', 'parent-bytes', 'missing-parent-copy']) {
    const manifest = JSON.parse(manifestBytes)
    if (damage === 'missing-boundary') delete manifest.import.inheritedUsage
    if (damage === 'wrong-anchor') manifest.import.inheritedUsage.throughEntryId = handle.manager.getEntries()[0].id
    if (damage === 'wrong-count') manifest.import.inheritedUsage.messageCount = 1
    if (damage === 'parent-bytes') await fs.writeFile(parentCopy, 'changed parent original')
    if (damage === 'missing-parent-copy') await fs.unlink(parentCopy)
    await fs.writeFile(paths.manifestFile, JSON.stringify(manifest))
    const altered = await fs.readFile(paths.manifestFile)
    await assert.rejects(store.open(source.id))
    await assert.rejects(store.readSnapshot(source.id))
    assert.deepEqual(await fs.readFile(paths.sessionFile), transcript)
    assert.deepEqual(await fs.readFile(paths.originalFile), sourceBytes)
    assert.deepEqual(await fs.readFile(paths.manifestFile), altered, 'failed validation does not repair evidence')
    await fs.writeFile(paths.manifestFile, manifestBytes); await fs.writeFile(parentCopy, parentBytes)
  }
  assert.deepEqual((await store.readSnapshot(source.id)).messages, parentMessages)
  await fs.writeFile(parentFile, parentBytes)
  for (const count of [0, 1]) {
    const sid = `legacy-user-boundary-${count}`
    const messages = [...(count ? [parentMessages[0]] : []), user('child-only question'), assistant('child-only answer')]
    const originalFile = path.join(root, `${sid}.json`)
    await fs.writeFile(originalFile, JSON.stringify({ id: sid, parentId: 'legacy-parent',
      branchAt: { userCount: count, userTurnIndex: count - 1, ...(count ? { parentMessageId: 'parent-user' } : {}) }, messages }))
    const imported = await store.importLegacy({ sid, cwd, messages, sourcePath: originalFile })
    assert.equal(imported.manifest.import.inheritedUsage.messageCount, count)
    assert.equal(imported.manifest.import.inheritedUsage.throughEntryId, count ? imported.manager.getEntries()[0].id : null)
    assert.deepEqual((await store.open(sid)).readActiveMessages(), messages)
  }
  await assert.rejects(fs.stat(path.join(root, 'data', 'pi', 'costs.jsonl')), { code: 'ENOENT' })
})

test('dangling imported tool calls are retained, marked uncertain and never executed', async (t) => {
  const { store, cwd } = await fixture(t)
  const messages = [user('old tool request'), toolCall()]
  const handle = await store.importLegacy({ sid: 'dangling', cwd, messages, sourceFormatVersion: 1 })
  assert.equal(handle.manifest.import.status, 'uncertain-tool-calls')
  assert.deepEqual(handle.manifest.import.danglingToolCallIds, ['call-kept-001'])
  assert.deepEqual(handle.readActiveMessages(), messages)
  await assert.rejects(fs.stat(path.join(cwd, 'must-not-exist.txt')), { code: 'ENOENT' })
  const completed = await store.importLegacy({ sid: 'resolved', cwd, messages: [...messages, toolResult()] })
  assert.equal(completed.manifest.import.status, 'complete')
  assert.deepEqual(completed.manifest.import.danglingToolCallIds, [])
})

test('bad message/source formats and unsafe SID fail without committing a backend switch', async (t) => {
  const { root, store, cwd } = await fixture(t)
  await assert.rejects(store.create('../escape', cwd), errorCode('INVALID_SID'))
  await assert.rejects(store.create('bad-id-collision.', cwd), errorCode('INVALID_SID'))
  await assert.rejects(store.importLegacy({ sid: 'bad-version', cwd, messages: [], sourceFormatVersion: 400 }), errorCode('INVALID_FORMAT'))
  await assert.rejects(store.importLegacy({ sid: 'bad-message', cwd, messages: [{ role: 'developer', content: 'unsupported' }] }), errorCode('INVALID_MESSAGE'))
  await assert.rejects(store.importLegacy({ sid: 'bad-tool', cwd, messages: [{ ...toolCall(), content: [{ type: 'toolCall', name: 'write_file' }] }] }), errorCode('INVALID_MESSAGE'))
  const sourcePath = path.join(root, 'invalid.fixture.json')
  await fs.writeFile(sourcePath, '{ invalid JSON and must survive')
  await assert.rejects(store.importLegacy({ sid: 'bad-source', cwd, messages: [], sourcePath }), errorCode('INVALID_FORMAT'))
  assert.equal(await fs.readFile(sourcePath, 'utf8'), '{ invalid JSON and must survive')
  assert.equal(await store.open('bad-message'), null)
  assert.equal(await store.open('bad-source'), null)
  assert.equal(await store.readManifest('bad-version'), null)
})

test('invalid manifest, truncated JSONL and broken parents are rejected without modifying originals', async (t) => {
  const { store, cwd } = await fixture(t)
  const handle = await store.create('corrupt', cwd)
  await append(handle, user('keep original'))
  const paths = store.paths('corrupt')
  const manifest = await fs.readFile(paths.manifestFile, 'utf8')
  const transcript = await fs.readFile(paths.sessionFile, 'utf8')
  for (const invalid of ['{bad-json', JSON.stringify({ ...JSON.parse(manifest), formatVersion: 100 }), JSON.stringify({ ...JSON.parse(manifest), sessionFile: '../somewhere.jsonl' }), JSON.stringify({ ...JSON.parse(manifest), revision: -1 })]) {
    await fs.writeFile(paths.manifestFile, invalid)
    await assert.rejects(store.open('corrupt'))
    assert.equal(await fs.readFile(paths.manifestFile, 'utf8'), invalid)
    assert.equal(await fs.readFile(paths.sessionFile, 'utf8'), transcript)
  }
  await fs.writeFile(paths.manifestFile, manifest)
  const badTranscripts = [transcript + '{truncated', transcript + '{bad JSON}\n', transcript + JSON.stringify({ type: 'custom', id: 'orphan', parentId: 'missing', timestamp: new Date().toISOString(), customType: 'fixture' }) + '\n']
  for (const invalid of badTranscripts) {
    await fs.writeFile(paths.sessionFile, invalid)
    await assert.rejects(store.open('corrupt'))
    assert.equal(await fs.readFile(paths.sessionFile, 'utf8'), invalid)
  }
  await fs.writeFile(paths.sessionFile, transcript)
  assert.deepEqual(texts(await store.open('corrupt')), ['keep original'])
})

test('two durable SDK branches and pure leaf changes survive disk reopen', async (t) => {
  const { store, cwd } = await fixture(t)
  let handle = await store.create('tree', cwd)
  const [firstUser, firstAnswer, secondUser, oldAnswer] = await append(handle, user('first'), assistant('first answer'), user('second'), assistant('old branch'))
  const turn = handle.locateTurn({ entryId: oldAnswer })
  assert.equal(turn.userEntryId, secondUser)
  assert.equal(turn.parentEntryId, firstAnswer)
  assert.equal(turn.userTurnIndex, 1)
  assert.equal(turn.endEntryId, oldAnswer)
  const beforeBranchBytes = await fs.readFile(handle.sessionFile, 'utf8')
  await handle.branch(firstAnswer)
  handle = await store.open('tree')
  assert.deepEqual(texts(handle), ['first', 'first answer'])
  assert.ok((await fs.readFile(handle.sessionFile, 'utf8')).startsWith(beforeBranchBytes))
  const [, newAnswer] = await append(handle, user('alternative second'), assistant('new branch'))
  handle = await store.open('tree')
  assert.deepEqual(texts(handle), ['first', 'first answer', 'alternative second', 'new branch'])
  assert.ok(handle.manager.getEntry(oldAnswer))
  assert.ok(handle.manager.getEntry(newAnswer))
  assert.equal(handle.manager.getChildren(firstAnswer).length, 2)
  await handle.withWriter((manager) => { persistPiBranch(manager, oldAnswer) })
  handle = await store.open('tree')
  assert.deepEqual(texts(handle), ['first', 'first answer', 'second', 'old branch'])
  assert.equal(handle.locateTurn({ entryId: firstUser }).userTurnIndex, 0)
  await assert.rejects(handle.branch('unknown-entry'), errorCode('ENTRY_NOT_FOUND'))
})

test('rewind targets stable user entry identity and preserves abandoned history', async (t) => {
  const { store, cwd } = await fixture(t)
  let handle = await store.create('rewind', cwd)
  const [firstUser, , secondUser, secondAnswer] = await append(handle, user('one'), assistant('one answer'), user('two'), assistant('two answer'))
  const target = await handle.rewind({ entryId: secondUser })
  assert.equal(target.userTurnIndex, 1)
  handle = await store.open('rewind')
  assert.deepEqual(texts(handle), ['one', 'one answer'])
  assert.ok(handle.manager.getEntry(secondAnswer))
  await handle.rewind({ userTurnIndex: 0 })
  handle = await store.open('rewind')
  assert.deepEqual(texts(handle), [])
  assert.ok(handle.manager.getEntry(firstUser))
  assert.throws(() => handle.locateTurn({ userTurnIndex: 0 }), errorCode('TURN_NOT_FOUND'))
})

test('independent fork copies the selected path with model/thinking and never overwrites the source', async (t) => {
  const { root, store, cwd } = await fixture(t)
  const source = await store.create('source', cwd)
  let base
  await source.withWriter((manager) => {
    manager.appendModelChange('fixture-provider', 'fixture-model')
    manager.appendThinkingLevelChange('medium')
    manager.appendMessage(user('fork base'))
    base = manager.appendMessage(assistant('base answer'))
    manager.appendMessage(user('abandoned suffix'))
  })
  const original = await fs.readFile(source.sessionFile, 'utf8')
  const fork = await source.fork({ sid: 'fork', entryId: base })
  assert.notEqual(fork.sessionFile, source.sessionFile)
  assert.notEqual(fork.manager.getSessionId(), source.manager.getSessionId())
  assert.deepEqual(texts(fork), ['fork base', 'base answer'])
  assert.equal(fork.manager.buildSessionContext().thinkingLevel, 'medium')
  assert.deepEqual(fork.manager.buildSessionContext().model, { provider: 'fixture-provider', modelId: 'fixture-model' })
  assert.equal(fork.manifest.forkedFrom.entryId, base)
  assert.equal(fork.manifest.import, undefined)
  assert.equal(fork.manager.getEntry(base).id, base)
  await append(fork, user('fork-only turn'))
  assert.equal(await fs.readFile(source.sessionFile, 'utf8'), original)
  assert.deepEqual(texts(await store.open('source')), ['fork base', 'base answer', 'abandoned suffix'])
  assert.deepEqual(texts(await store.open('fork')), ['fork base', 'base answer', 'fork-only turn'])
  const empty = await source.fork({ sid: 'empty-fork', entryId: null })
  assert.deepEqual(texts(empty), [])
  await assert.rejects(fs.stat(path.join(root, 'data', 'usage')), { code: 'ENOENT' })
})

test('exclusive writer lease, stale snapshots and closed generations protect SDK writes', async (t) => {
  const { store, cwd } = await fixture(t)
  const handle = await store.create('concurrent', cwd)
  const stale = await store.open('concurrent')
  const manager = handle.manager
  const snapshot = handle.snapshot
  assert.throws(() => manager.appendMessage(user('unleased')), errorCode('WRITER_LEASE_REQUIRED'))
  const lease = await handle.acquireWriter()
  assert.equal(lease.manager, manager)
  manager.appendMessage(user('writer one'))
  await assert.rejects(stale.acquireWriter(), errorCode('WRITER_BUSY'))
  await assert.rejects(store.open('concurrent'), errorCode('WRITER_BUSY'))
  assert.throws(() => handle.close(), errorCode('WRITER_BUSY'))
  await lease.release()
  await lease.release()
  assert.equal(handle.manager, manager)
  await assert.rejects(stale.withWriter((writer) => writer.appendMessage(user('stale overwrite'))), errorCode('STALE_SNAPSHOT'))
  await assert.rejects(handle.withWriter(() => undefined, snapshot), errorCode('STALE_SNAPSHOT'))
  handle.close()
  assert.equal(handle.isClosed, true)
  assert.throws(() => manager.appendMessage(user('late old callback')), errorCode('SESSION_CLOSED'))
  await assert.rejects(handle.acquireWriter(), errorCode('SESSION_CLOSED'))
  const fresh = await store.open('concurrent')
  assert.notEqual(fresh.generation, handle.generation)
  await append(fresh, user('new generation'))
  assert.deepEqual(texts(await store.open('concurrent')), ['writer one', 'new generation'])
})

test('failed SDK run checkpoints its durable prefix without destroying existing history', async (t) => {
  const { store, cwd } = await fixture(t)
  const handle = await store.create('run-failure', cwd)
  await append(handle, user('before'))
  const original = await fs.readFile(handle.sessionFile, 'utf8')
  await assert.rejects(handle.withWriter((manager) => {
    manager.appendMessage(assistant('durable partial run'))
    throw new Error('fixture run failure')
  }), /fixture run failure/)
  const disk = await fs.readFile(handle.sessionFile, 'utf8')
  assert.ok(disk.startsWith(original))
  assert.deepEqual(texts(await store.open('run-failure')), ['before', 'durable partial run'])
})

test('failure before backend publication preserves source, leaves no committed manifest and can retry', async (t) => {
  const { root, store, cwd } = await fixture(t)
  const sourcePath = path.join(root, 'publish-failure.fixture.json')
  const messages = [user('original source')]
  const original = JSON.stringify({ messages, ui: [], schemaVersion: 2 })
  await fs.writeFile(sourcePath, original)
  const rename = fs.rename
  fs.rename = async (from, to) => {
    if (path.resolve(to) === path.resolve(store.paths('publish-failure').directory)) throw Object.assign(new Error('fixture publication failure'), { code: 'EIO' })
    return rename(from, to)
  }
  try { await assert.rejects(store.importLegacy({ sid: 'publish-failure', cwd, messages, sourcePath }), /fixture publication failure/) }
  finally { fs.rename = rename }
  assert.equal(await fs.readFile(sourcePath, 'utf8'), original)
  assert.equal(await store.readManifest('publish-failure'), null)
  assert.equal(await store.open('publish-failure'), null)
  assert.equal((await fs.readdir(store.root)).some((name) => name.startsWith('.stage-')), false)
  const handle = await store.importLegacy({ sid: 'publish-failure', cwd, messages, sourcePath })
  assert.deepEqual(texts(handle), ['original source'])
})

test('SDK suffix survives interrupted manifest commit and is reconciled without transcript duplication', async (t) => {
  const { store, cwd } = await fixture(t)
  const handle = await store.create('commit-failure', cwd)
  await append(handle, user('committed old head'))
  const oldManifestBytes = await fs.readFile(store.paths('commit-failure').manifestFile, 'utf8')
  const rename = fs.rename
  fs.rename = async (from, to) => {
    if (path.resolve(to) === path.resolve(store.paths('commit-failure').manifestFile)) throw new Error('fixture manifest rename failure')
    return rename(from, to)
  }
  try { await assert.rejects(append(handle, assistant('SDK durable suffix')), /fixture manifest rename failure/) }
  finally { fs.rename = rename }
  assert.equal(await fs.readFile(store.paths('commit-failure').manifestFile, 'utf8'), oldManifestBytes)
  const recovered = await store.open('commit-failure')
  assert.deepEqual(texts(recovered), ['committed old head', 'SDK durable suffix'])
  await assert.rejects(handle.withWriter(() => undefined), errorCode('STALE_SNAPSHOT'))
  await recovered.withWriter(() => undefined)
  assert.equal(recovered.manifest.activeLeafId, recovered.manager.getLeafId())
  assert.equal(recovered.manifest.committedBytes, (await fs.readFile(recovered.sessionFile)).length)
  assert.equal((await fs.readdir(path.dirname(recovered.sessionFile))).some((name) => name.endsWith('.tmp')), false)
})

test('retained original tampering is rejected without repairing or overwriting it', async (t) => {
  const { store, cwd } = await fixture(t)
  await store.importLegacy({ sid: 'original-integrity', cwd, messages: [user('source')] })
  const originalFile = store.paths('original-integrity').originalFile
  await fs.writeFile(originalFile, 'tampered original')
  await assert.rejects(store.open('original-integrity'), errorCode('INVALID_IMPORT'))
  assert.equal(await fs.readFile(originalFile, 'utf8'), 'tampered original')
})

async function deadPid() {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
  await once(child, 'exit')
  assert.ok(Number.isSafeInteger(child.pid) && child.pid > 0)
  assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' })
  return child.pid
}
const lockRecord = (pid, token = randomUUID()) => JSON.stringify({ formatVersion: 1, pid, token, at: new Date().toISOString() })

test('dead-PID writer recovery retains exact evidence, serializes recovery and is idempotent', async (t) => {
  const { store, cwd } = await fixture(t)
  const handle = await store.create('dead-owner', cwd)
  await append(handle, user('retained history'))
  const files = store.paths('dead-owner')
  const original = lockRecord(await deadPid())
  await fs.writeFile(files.lockFile, original, { flag: 'wx' })
  const before = await fs.readFile(handle.sessionFile, 'utf8')
  const results = await Promise.all([store.recoverAbandonedWriter('dead-owner'), store.recoverAbandonedWriter('dead-owner')])
  assert.equal(results.filter(Boolean).length, 1)
  assert.equal(await store.recoverAbandonedWriter('dead-owner'), false)
  await assert.rejects(fs.stat(files.lockFile), { code: 'ENOENT' })
  await assert.rejects(fs.stat(files.recoveryGuardFile), { code: 'ENOENT' })
  const receipts = await fs.readdir(files.recoveryDirectory)
  assert.equal(receipts.length, 1)
  const evidence = JSON.parse(await fs.readFile(path.join(files.recoveryDirectory, receipts[0]), 'utf8'))
  assert.equal(evidence.status, 'recovered')
  assert.equal(evidence.sid, 'dead-owner')
  assert.equal(evidence.owner.token, JSON.parse(original).token)
  assert.equal(Buffer.from(evidence.originalBytesBase64, 'base64').toString(), original)
  assert.equal(typeof evidence.originalIdentity.ino, 'number')
  assert.equal(await fs.readFile(handle.sessionFile, 'utf8'), before)
  assert.deepEqual(texts(await store.open('dead-owner')), ['retained history'])
})

test('open automatically recovers only a proven dead writer and preserves source SDK entries', async (t) => {
  const { store, cwd } = await fixture(t)
  const handle = await store.create('auto-recover', cwd)
  await append(handle, user('durable before crash'))
  const files = store.paths('auto-recover')
  await fs.writeFile(files.lockFile, lockRecord(await deadPid()), { flag: 'wx' })
  const reopened = await store.open('auto-recover')
  assert.deepEqual(texts(reopened), ['durable before crash'])
  assert.equal((await fs.readdir(files.recoveryDirectory)).length, 1)
  await append(reopened, assistant('after recovery'))
  assert.deepEqual(texts(await store.open('auto-recover')), ['durable before crash', 'after recovery'])
})

test('live, EPERM and malformed locks are never stolen regardless of age', async (t) => {
  const { store, cwd } = await fixture(t)
  await store.create('live-owner', cwd)
  const files = store.paths('live-owner')
  const live = JSON.stringify({ formatVersion: 1, pid: process.pid, token: randomUUID(), at: '2000-01-01T00:00:00.000Z' })
  await fs.writeFile(files.lockFile, live)
  assert.equal(await store.recoverAbandonedWriter('live-owner'), false)
  await assert.rejects(store.open('live-owner'), errorCode('WRITER_BUSY'))
  assert.equal(await fs.readFile(files.lockFile, 'utf8'), live)
  const kill = process.kill
  process.kill = () => { throw Object.assign(new Error('fixture EPERM'), { code: 'EPERM' }) }
  try { assert.equal(await store.recoverAbandonedWriter('live-owner'), false) }
  finally { process.kill = kill }
  assert.equal(await fs.readFile(files.lockFile, 'utf8'), live)
  for (const malformed of ['{broken', '{}', JSON.stringify({ formatVersion: 99, pid: 1, token: randomUUID(), at: new Date().toISOString() }), JSON.stringify({ formatVersion: 1, pid: -1, token: randomUUID(), at: new Date().toISOString() }), JSON.stringify({ formatVersion: 1, pid: 12345, token: 'not-a-token', at: new Date().toISOString() })]) {
    await fs.writeFile(files.lockFile, malformed)
    assert.equal(await store.recoverAbandonedWriter('live-owner'), false)
    await assert.rejects(store.open('live-owner'), errorCode('WRITER_BUSY'))
    assert.equal(await fs.readFile(files.lockFile, 'utf8'), malformed)
  }
})

test('recovery rechecks lock bytes and identity before removal and retains aborted evidence', async (t) => {
  const { store, cwd } = await fixture(t)
  await store.create('recovery-race', cwd)
  const files = store.paths('recovery-race')
  const original = lockRecord(await deadPid())
  const replacement = lockRecord(process.pid)
  await fs.writeFile(files.lockFile, original)
  const rename = fs.rename
  let replaced = false
  fs.rename = async (from, to) => {
    const result = await rename(from, to)
    if (!replaced && path.dirname(to) === files.recoveryDirectory) {
      replaced = true
      await fs.unlink(files.lockFile)
      await fs.writeFile(files.lockFile, replacement, { flag: 'wx' })
    }
    return result
  }
  try { assert.equal(await store.recoverAbandonedWriter('recovery-race'), false) }
  finally { fs.rename = rename }
  assert.equal(await fs.readFile(files.lockFile, 'utf8'), replacement)
  const receipts = await fs.readdir(files.recoveryDirectory)
  assert.equal(receipts.length, 1)
  const receipt = JSON.parse(await fs.readFile(path.join(files.recoveryDirectory, receipts[0]), 'utf8'))
  assert.equal(receipt.status, 'aborted-owner-changed')
  assert.equal(Buffer.from(receipt.originalBytesBase64, 'base64').toString(), original)
})

test('read-only snapshot works inside an active SDK lease and does not checkpoint or acquire a lock', async (t) => {
  const { store, cwd } = await fixture(t)
  assert.equal(await store.readSnapshot('never-created'), null)
  const handle = await store.create('readonly', cwd)
  await append(handle, user('committed user'))
  const lease = await handle.acquireWriter()
  try {
    const manifestBefore = await fs.readFile(store.paths('readonly').manifestFile, 'utf8')
    const lockBefore = await fs.readFile(store.paths('readonly').lockFile, 'utf8')
    lease.manager.appendMessage(assistant('live durable SDK suffix'))
    const snapshot = await store.readSnapshot('readonly')
    assert.deepEqual(snapshot.messages, handle.readActiveMessages())
    assert.equal(snapshot.leafId, lease.manager.getLeafId())
    assert.equal(snapshot.entries.length, lease.manager.getEntryCount())
    assert.equal(snapshot.manifest.revision, JSON.parse(manifestBefore).revision)
    assert.notEqual(snapshot.snapshot.fingerprint, handle.snapshot.fingerprint)
    assert.equal(await fs.readFile(store.paths('readonly').manifestFile, 'utf8'), manifestBefore)
    assert.equal(await fs.readFile(store.paths('readonly').lockFile, 'utf8'), lockBefore)
    await assert.rejects(store.open('readonly'), errorCode('WRITER_BUSY'))
    assert.equal((await fs.readdir(store.root)).some((name) => name.includes('recovery')), false)
  } finally { await lease.release() }
  const snapshot = await store.readSnapshot('readonly')
  assert.equal(snapshot.leafId, snapshot.manifest.activeLeafId)
})

test('read-only snapshot retries an append race and refuses malformed durable SDK data', async (t) => {
  const { store, cwd } = await fixture(t)
  const handle = await store.create('readonly-race', cwd)
  await append(handle, user('before race'))
  const lease = await handle.acquireWriter()
  const stat = fs.stat
  let appended = false
  fs.stat = async (file, ...options) => {
    if (!appended && path.resolve(String(file)) === path.resolve(handle.sessionFile)) {
      appended = true
      lease.manager.appendMessage(assistant('append during snapshot'))
    }
    return stat(file, ...options)
  }
  try {
    const snapshot = await store.readSnapshot('readonly-race')
    assert.equal(appended, true)
    assert.deepEqual(snapshot.messages, handle.readActiveMessages())
  } finally { fs.stat = stat; await lease.release() }
  const original = await fs.readFile(handle.sessionFile, 'utf8')
  await fs.appendFile(handle.sessionFile, '{bad JSONL}\n')
  await assert.rejects(store.readSnapshot('readonly-race'))
  assert.equal(await fs.readFile(handle.sessionFile, 'utf8'), original + '{bad JSONL}\n')
})

