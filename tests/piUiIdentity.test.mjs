import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { register, mock, srcPath } from './helpers/ts-loader.mjs'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-pi-ui-identity-'))
process.env.XUESHU_DATA_ROOT = root
register()
mock(srcPath('main', 'config.ts'), 'export function dataDir() { return process.env.XUESHU_DATA_ROOT }')
const host = await import('../src/main/store.ts')
const { createPiSessionStore } = await import('../src/main/piSessionStore.ts')
const { uiFromTranscript, uiConsistentWith } = await import('../src/shared/transcriptUi.ts')
const sdk = createPiSessionStore({ dataDir: root })
after(async () => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
const user = (content) => ({ role: 'user', content, timestamp: 1 })
const assistant = (content) => ({ role: 'assistant', content: [{ type: 'text', text: content }], timestamp: 2, api: 'openai-completions', provider: 'fixture', model: 'fixture', stopReason: 'stop', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } } })
const record = (id, ui = []) => ({ id, backend: 'pi-session-manager', title: id, project: '', projectId: '', workspaceDir: root, pinned: false, archived: false, createdAt: 1, updatedAt: 1, lastMessageAt: 1, messageCount: ui.length, messages: [], ui })

test('Pi UI identity comes from entry identity, survives notice insertion and never inherits a same-text neighbour', () => {
  const messages = [{ ...user('same'), entryId: 'u-one' }, { ...assistant('same'), entryId: 'a-one' }, { ...user('same'), entryId: 'u-two' }]
  const projected = uiFromTranscript(messages)
  assert.equal(projected[0].id, 'pi-u-one')
  assert.equal(projected[2].id, 'pi-u-two')
  const ui = projected.map((row, index) => ({ ...row, attachments: [`only-${index}.png`] }))
  const changed = [{ role: 'custom', content: 'inserted notice', entryId: 'notice' }, messages[2], { ...assistant('same'), entryId: 'a-two' }]
  const result = uiConsistentWith(ui, changed)
  assert.deepEqual(result.map((row) => row.id), ['pi-u-two', 'pi-a-two'])
  assert.deepEqual(result[0].attachments, ['only-2.png'])
  assert.equal(result[1].attachments, undefined)
})

test('real SDK disk branch reopen, cache deletion, context edits, duplicate text and unknown customs preserve identity and references', async () => {
  const id = 'stable-disk'
  const handle = await sdk.create(id, root)
  let first, second, answer, unknown
  await handle.withWriter((manager) => {
    first = manager.appendMessage(user('same'))
    manager.appendCustomMessageEntry('notice', 'notice between equal questions', true, { opaque: { keep: ['all', 7] } })
    second = manager.appendMessage(user('same'))
    answer = manager.appendMessage(assistant('same'))
    unknown = manager.appendCustomEntry('vendor.unknown.v99', { opaque: { keep: ['all', 9] } })
  })
  await host.writeSession(record(id))
  let read = await host.readSession(id)
  assert.deepEqual(read.ui.map((row) => row.id), [`pi-${first}`, `pi-${second}`, `pi-${answer}`])
  read.ui[0].attachments = ['first-only.png']
  read.ui[1].attachments = ['second-only.png']
  read.ui[1].source = { id: 'paper-2', page: 3 }
  await host.writeSession(read, read.rev)
  const side = path.join(root, 'sessions', `${id}.json`)
  const disk = JSON.parse(await fs.readFile(side, 'utf8'))
  disk.ui = []
  await fs.writeFile(side, JSON.stringify(disk))
  await handle.withWriter((manager) => manager.appendContextEdit(second, { content: 'edited same question' }))
  read = await host.readSession(id)
  assert.equal(read.ui[1].id, `pi-${second}`)
  assert.equal(read.ui[1].content, 'edited same question')
  assert.deepEqual(read.ui[1].attachments, ['second-only.png'])
  await handle.branch(first)
  let replacement
  await handle.withWriter((manager) => { replacement = manager.appendMessage(user('same')) })
  handle.close()
  const reopened = await sdk.open(id)
  read = await host.readSession(id)
  assert.deepEqual(read.ui.map((row) => row.id), [`pi-${first}`, `pi-${replacement}`])
  assert.deepEqual(read.ui[0].attachments, ['first-only.png'])
  assert.equal(read.ui[1].attachments, undefined)
  const snapshot = await sdk.readSnapshot(id)
  assert.equal(snapshot.uiMessages[1].entryId, replacement)
  assert.deepEqual(snapshot.entries.find((entry) => entry.id === unknown).data, { opaque: { keep: ['all', 9] } })
  await reopened.branch(answer)
  read = await host.readSession(id)
  assert.deepEqual(read.ui[1].attachments, ['second-only.png'])
  assert.deepEqual(read.ui[1].source, { id: 'paper-2', page: 3 })
  assert.equal(read.ui[1].id, `pi-${second}`)
  reopened.close()
})

test('canonical toolCallId retains tool annotations across cache deletion, compaction and a fresh process', async () => {
  const id = 'stable-tool-compaction', handle = await sdk.create(id, root)
  let kept, owner
  await handle.withWriter((manager) => {
    manager.appendMessage(user('discarded by compaction'))
    manager.appendMessage(assistant('discarded answer'))
    kept = manager.appendMessage(user('kept question'))
    owner = manager.appendMessage({ ...assistant(''), content: [{ type: 'toolCall', id: 'canonical-call', name: 'write_file', arguments: { path: 'reference.txt' } }], stopReason: 'toolUse' })
    manager.appendMessage({ role: 'toolResult', toolCallId: 'canonical-call', toolName: 'write_file', content: 'durable-result', isError: false, timestamp: 3 })
  })
  await host.writeSession(record(id))
  let read = await host.readSession(id)
  const toolRow = read.ui.find((row) => row.entryId === owner)
  toolRow.tools[0].change = { path: 'reference.txt', diff: 'annotation-only' }
  toolRow.vendor = { unknown: { untouched: true } }
  await host.writeSession(read, read.rev)
  await handle.withWriter((manager) => {
    manager.appendCompaction('summary', kept, 100)
    manager.appendContextEdit(owner, { content: [{ type: 'text', text: 'edited' }, { type: 'toolCall', id: 'canonical-call', name: 'write_file', arguments: { path: 'reference.txt' } }] })
  })
  handle.close()
  const side = path.join(root, 'sessions', `${id}.json`)
  const disk = JSON.parse(await fs.readFile(side, 'utf8'))
  assert.equal(Object.hasOwn(disk, 'messages'), false)
  assert.equal(Object.hasOwn(disk.uiReferences[owner], 'content'), false)
  assert.equal(Object.hasOwn(disk.uiReferences[owner].tools[0], 'args'), false)
  disk.ui = []
  await fs.writeFile(side, JSON.stringify(disk))
  read = await host.readSession(id)
  assert.deepEqual(read.ui.map((row) => row.id), [`pi-${kept}`, `pi-${owner}`])
  assert.equal(read.ui[1].content, 'edited')
  assert.equal(read.ui[1].tools[0].id, 'canonical-call')
  assert.equal(read.ui[1].tools[0].status, 'done')
  assert.deepEqual(read.ui[1].tools[0].change, toolRow.tools[0].change)
  assert.deepEqual(read.ui[1].vendor, toolRow.vendor)
  const child = `
    import assert from 'node:assert/strict';
    const { register, mock, srcPath } = await import(${JSON.stringify(new URL('./helpers/ts-loader.mjs', import.meta.url).href)});
    register(); mock(srcPath('main', 'config.ts'), 'export function dataDir() { return process.env.XUESHU_DATA_ROOT }');
    const { readSession } = await import(${JSON.stringify(new URL('../src/main/store.ts', import.meta.url).href)});
    const read = await readSession('stable-tool-compaction');
    assert.deepEqual(read.ui.map(row => row.id), ${JSON.stringify(read.ui.map((row) => row.id))});
    assert.equal(read.ui[1].tools[0].change.diff, 'annotation-only');
    assert.equal(read.ui[1].vendor.unknown.untouched, true);
  `
  execFileSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', child], { env: { ...process.env, XUESHU_DATA_ROOT: root }, stdio: 'pipe' })
})

test('legacy IDs stay compatible and old Pi annotations without provenance remain unbound instead of migrating by text', async () => {
  const messages = [user('same'), assistant('same')]
  const legacy = { ...record('explicit-legacy'), backend: 'legacy', messages, ui: uiFromTranscript(messages) }
  legacy.ui[0].id = 'legacy-renderer-id'
  legacy.ui[0].attachments = ['legacy-reference.png']
  await host.writeSession(legacy)
  assert.deepEqual((await host.readSession(legacy.id)).ui, JSON.parse(JSON.stringify(legacy.ui)))
  const handle = await sdk.create('unbound', root)
  await handle.withWriter((manager) => messages.forEach((message) => manager.appendMessage(message)))
  await host.writeSession(record('unbound', legacy.ui))
  const read = await host.readSession('unbound')
  assert.equal(read.ui[0].attachments, undefined)
  assert.deepEqual(read.uiUnboundReferences, [{ sourceUiId: 'legacy-renderer-id', reference: { attachments: ['legacy-reference.png'] } }])
  const disk = JSON.parse(await fs.readFile(path.join(root, 'sessions', 'unbound.json'), 'utf8'))
  assert.deepEqual(disk.uiUnboundReferences, read.uiUnboundReferences)
  const streaming = read.ui.map((row) => ({ ...row, streaming: false }))
  assert.equal(Object.hasOwn(uiConsistentWith(streaming, (await sdk.readSnapshot('unbound')).uiMessages)[0], 'streaming'), false)
  await handle.branch(null)
  assert.deepEqual((await host.readSession('unbound')).ui, [])
  handle.close()
})
