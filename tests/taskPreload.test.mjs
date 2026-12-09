import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import ts from 'typescript'

async function bridge() {
  const source = await readFile(new URL('../src/preload/index.ts', import.meta.url), 'utf8')
  const calls = [], listeners = new Map(); let api
  const sandbox = {
    exports: {}, createTaskResourcesApi: () => ({}),
    contextBridge: { exposeInMainWorld: (_name, exposed) => { api = exposed } },
    ipcRenderer: {
      invoke: async (...args) => { calls.push(args); return { ok: true } },
      on: (channel, handler) => { listeners.set(channel, handler) },
      removeListener: (channel, handler) => { if (listeners.get(channel) === handler) listeners.delete(channel) }
    },
    webUtils: {}
  }
  vm.runInNewContext(ts.transpileModule(source.replace(/^import .*from .*$/gm, ''), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
  }).outputText, sandbox)
  return { api, calls, listeners }
}

test('B01 preload forwards explicit stable-request metadata with the original chat payload', async () => {
  const { api, calls } = await bridge()
  const request = { text: 'expanded prompt', images: ['X:/fixture.png'], context: '\\n\\nquoted context' }
  await api.send('expanded prompt', ['X:/fixture.png'], request)
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['chat:send', { text: 'expanded prompt', images: ['X:/fixture.png'], request }]])
})
test('preload keeps legacy two-argument send payloads and explicit empty request fields distinct', async () => {
  const { api, calls } = await bridge()
  await api.send('legacy')
  await api.send('empty context', [], { text: 'empty context', images: [], context: '' })
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['chat:send', { text: 'legacy' }],
    ['chat:send', { text: 'empty context', images: [], request: { text: 'empty context', images: [], context: '' } }]
  ])
})

test('preload maps main runId to renderer taskRunId for approval and close events without mutating payloads', async () => {
  const { api, listeners } = await bridge()
  const received = [], closed = []
  const offConfirm = api.onConfirmRequest((request) => received.push(request))
  const offClose = api.onConfirmClose((payload) => closed.push(payload))
  const request = { id: 'approval', sessionId: 'session', runId: 'run', name: 'write_file', args: { path: 'X:/fixture.txt' } }
  const close = { id: request.id, sessionId: request.sessionId, runId: request.runId }
  listeners.get('agent:confirm')(null, request)
  listeners.get('agent:confirm-close')(null, close)
  assert.deepEqual(JSON.parse(JSON.stringify(received)), [{ ...request, taskRunId: 'run' }])
  assert.deepEqual(JSON.parse(JSON.stringify(closed)), [{ ...close, taskRunId: 'run' }])
  assert.equal(Object.hasOwn(request, 'taskRunId'), false)
  assert.equal(Object.hasOwn(close, 'taskRunId'), false)
  const conflicting = { ...request, taskRunId: 'different-run' }
  listeners.get('agent:confirm')(null, conflicting)
  assert.equal(received.at(-1).taskRunId, 'different-run', 'retain conflicting ownership for renderer rejection')
  listeners.get('agent:confirm-close')(null, 'legacy-id')
  assert.equal(closed.at(-1), 'legacy-id')
  offConfirm(); offClose()
  assert.equal(listeners.has('agent:confirm'), false)
  assert.equal(listeners.has('agent:confirm-close'), false)
})

test('A-02 preload forwards the selected stable history target and UI prefix unchanged', async () => {
  const { api, calls } = await bridge()
  const prefix = [{ id: 'u1', role: 'user', content: 'first' }]
  const target = { userId: 'u2', userTurnIndex: 1 }
  await api.rewindToUsers(1, prefix, target)
  assert.equal(calls[0][0], 'chat:rewind')
  assert.equal(calls[0][1].ui, prefix)
  assert.equal(calls[0][1].target, target)
  assert.equal(calls[0][1].userCount, 1)
})

test('E-03 preload queries and cancels the selected document job and unsubscribes its event listener', async () => {
  const { api, calls, listeners } = await bridge()
  const ref = { type: 'paper', id: 'paper-stable' }
  await api.documentJobs(ref)
  await api.cancelDocumentJob('job-stable')
  const received = []
  const off = api.onDocumentJob((job) => received.push(job))
  const job = { id: 'job-stable', target: ref, status: 'running' }
  listeners.get('documentJobs:changed')(null, job)
  assert.equal(received[0], job)
  off()
  assert.equal(listeners.has('documentJobs:changed'), false)
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['documentJobs:list', ref], ['documentJobs:cancel', 'job-stable']
  ])
})

test('E-01/E-02/B-03 preload exposes queue withdrawal, task resume and session tree', async () => {
  const { api, calls } = await bridge()
  await api.removeQueued('q-stable')
  await api.resumeTask('run-existing')
  await api.sessionTree()
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['chat:removeQueued', 'q-stable'], ['tasks:resume', 'run-existing'], ['sessions:tree']
  ])
})
