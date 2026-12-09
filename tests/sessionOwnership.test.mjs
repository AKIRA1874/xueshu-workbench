import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import { register } from './helpers/ts-loader.mjs'
register()

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-session-owner-'))
process.env.XUESHU_DATA_ROOT = path.join(tmp, 'data')
process.env.XUESHU_DATA_DIR = path.join(tmp, 'data')
const store = await import('../src/main/store.ts')
const projection = await import('../src/shared/transcriptUi.ts')
const source = await fs.readFile(new URL('../src/main/index.ts', import.meta.url), 'utf8')
const parsed = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true)
const declarations = new Map(parsed.statements.filter(ts.isFunctionDeclaration).map((node) => [node.name.text, node.getText(parsed)]))
const compiled = ts.transpileModule(['sessionOwner', 'persistActive', 'persistTranscript', 'writeActive'].map((name) => declarations.get(name)).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
}).outputText

function record(id, text) {
  return { id, title: id, project: 'test-workspace', projectId: 'project-' + id, workspaceDir: 'workspace-' + id,
    model: null, pinned: false, archived: false, createdAt: 1, updatedAt: 1, lastMessageAt: 1, messageCount: 1,
    ui: [{ id: 'u-' + id, role: 'user', content: text, tools: [] }], messages: [{ role: 'user', content: text, timestamp: 1 }], rev: 0 }
}
function harness(a, b) {
  const state = { structuredClone, Date, Promise, Map, Object,
    activeId: a.id, session: { messages: a.messages, captureRuntimeState: () => ({ disabledTools: [] }) },
    activeTitle: a.title, activeWorkspaceDir: a.workspaceDir, activeProjectId: a.projectId,
    activePinned: false, activeCreatedAt: 1, activeLastMessageAt: 1, activeMessageCount: a.ui.length,
    activeModelRef: null, activeRev: 0, activeUi: a.ui,
    sessionOwners: new Map([[a.id, a], [b.id, b]]), persistChain: Promise.resolve(),
    uiConsistentWith: projection.uiConsistentWith, writeSession: store.writeSession, log() {}, loadConfig: async () => ({project: ''}) }
  vm.createContext(state); vm.runInContext(compiled, state)
  const activateB = () => { Object.assign(state, { activeId: b.id, activeTitle: b.title,
    activeUi: b.ui, activeWorkspaceDir: b.workspaceDir, activeProjectId: b.projectId, activeRev: b.rev,
    session: { messages: b.messages, captureRuntimeState: () => ({ disabledTools: [] }) } }) }
  return { state, activateB }
}

test('A-07 queued writes capture their session and messages before any delayed disk operation', async () => {
  const a = record('queue-A', 'A-only'), b = record('queue-B', 'B-only')
  const { state, activateB } = harness(a, b)
  let release; state.persistChain = new Promise((resolve) => { release = resolve })
  const messages = [...a.messages, { role: 'assistant', content: [{type: 'text', text: 'A-result'}], timestamp: 2 }]
  const writingA = state.persistTranscript(messages, a.id)
  messages.push({ role: 'user', content: 'MUTATED-AFTER-ENQUEUE', timestamp: 3 })
  activateB()
  const writingB = state.persistActive(b.ui, b.title)
  release(); await Promise.all([writingA, writingB])
  const diskA = await store.readSession(a.id), diskB = await store.readSession(b.id)
  assert.match(JSON.stringify(diskA.messages), /A-result/)
  assert.doesNotMatch(JSON.stringify(diskA.messages), /MUTATED-AFTER-ENQUEUE|B-only/)
  assert.doesNotMatch(JSON.stringify(diskB.messages), /A-only|A-result/)
  assert.equal(diskA.projectId, a.projectId)
  assert.equal(diskB.projectId, b.projectId)
  assert.equal(diskA.rev, 1); assert.equal(diskB.rev, 1)
  assert.equal(state.activeId, b.id)
  assert.equal(state.activeRev, diskB.rev)
})

test('A-07 completion after a page switch writes the original owner and never alters B metadata/revision', async () => {
  const a = record('late-A', 'late-A-only'), b = record('late-B', 'late-B-only')
  const { state, activateB } = harness(a, b)
  await state.persistActive(a.ui, a.title)
  activateB(); await state.persistActive(b.ui, b.title)
  const before = await fs.readFile(path.join(tmp, 'data', 'sessions', b.id + '.json'), 'utf8')
  await state.persistTranscript([...a.messages, { role: 'assistant', content: [{type:'text',text:'LATE-A-FINISHED'}], timestamp: 2 }], a.id)
  assert.match(JSON.stringify((await store.readSession(a.id)).messages), /LATE-A-FINISHED/)
  assert.equal(await fs.readFile(path.join(tmp, 'data', 'sessions', b.id + '.json'), 'utf8'), before)
  assert.equal(state.activeTitle, b.title)
  assert.equal(state.activeRev, 1)
})

test('A-07 actual buildSession transcript callback retains the original session id after switching', async () => {
  let callback
  const visit = (node) => { if (ts.isPropertyAssignment(node) && node.name.getText(parsed) === 'onTranscript') callback = node.initializer; ts.forEachChild(node, visit) }
  visit(parsed)
  assert.ok(callback)
  const calls = []
  const state = { sid: 'immutable-A', activeId: 'current-B', built: { captureRuntimeState: () => ({ disabledTools: [] }) }, persistTranscript: async (...args) => calls.push(args) }
  vm.createContext(state)
  const code = ts.transpileModule(`const transcriptCallback = ${callback.getText(parsed)}; transcriptCallback`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
  const onTranscript = vm.runInContext(code, state)
  await onTranscript([{ role: 'user', content: 'A-only' }])
  assert.equal(calls[0][1], 'immutable-A')
})

test('A-02 rejected revision is reported to the caller, with persisted history and visible UI intact', async () => {
  const a = record('conflict-A', 'original-history'), b = record('conflict-B', 'B')
  const { state } = harness(a, b)
  await store.writeSession(a)
  await assert.rejects(state.persistActive([], 'edited', []), /已被更新|版本|revision/i)
  assert.equal((await store.readSession(a.id)).messages[0].content, 'original-history')
  assert.equal(state.activeUi[0].content, 'original-history')
})
