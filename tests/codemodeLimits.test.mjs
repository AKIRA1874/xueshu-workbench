import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import vm from 'node:vm'
import ts from 'typescript'
import { register } from './helpers/ts-loader.mjs'
register()
const { createRunCodeTool } = await import('../src/pi/codemode.ts')

// Execute the actual transport module with deterministic process/timer substitutes, not a copied implementation.
const source = await readFile(new URL('../src/pi/codemodeUtility.ts', import.meta.url), 'utf8')
const ast = ts.createSourceFile('codemodeUtility.ts', source, ts.ScriptTarget.Latest, true)
const body = ast.statements.filter((n) => !ts.isImportDeclaration(n)).map((n) => n.getText(ast).replace(/^export /, '')).join('\n')
const compiled = ts.transpileModule(body, { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } }).outputText
function transport({ postError = false, exchangeError = false } = {}) {
  const timers = new Map(), children = [], instances = []
  class Child extends EventEmitter {
    messages = []; killed = 0
    postMessage(message) { if (postError) throw new Error('injected post failure'); this.messages.push(message) }
    kill() { this.killed++; this.emit('exit') }
  }
  const state = { app: { getAppPath: () => 'C:/isolated-app' }, path: { join: (...parts) => parts.join('/') }, randomUUID: () => String(children.length + timers.size),
    utilityProcess: { fork: () => { const child = new Child(); children.push(child); return child } },
    setTimeout: (callback, ms) => { const timer = { unref() {} }; timers.set(timer, { callback, ms }); return timer }, clearTimeout: (timer) => timers.delete(timer),
    RemoteCodemodeSandbox: class {
      constructor(options) { this.options = options; instances.push(this) }
      async close() {}
    }
  }
  vm.createContext(state); vm.runInContext(compiled, state)
  const sandbox = state.createUtilityCodemodeSandbox([], 20)
  const request = () => sandbox.options.remote().execute({}, async () => { if (exchangeError) throw new Error('injected exchange failure'); return { type: 'stop' } })
  return { sandbox, request, timers, children }
}

test('C04 utility completion clears timeout and sandbox close kills child; requests cap VM memory', async () => {
  const h = transport(), promise = h.request()
  assert.equal(h.sandbox.options.memoryLimitBytes, 32 * 1024 * 1024)
  assert.equal(h.timers.size, 1)
  const child = h.children[0], id = child.messages[0].id
  child.emit('message', { type: 'done', id })
  await promise
  assert.equal(h.timers.size, 0)
  await h.sandbox.close()
  assert.equal(child.killed, 1)
})

test('C04 utility timeout/post/exit/exchange failures settle and do not leave orphan processes or timers', async () => {
  for (const kind of ['timeout', 'post', 'exit', 'exchange']) {
    const h = transport({ postError: kind === 'post', exchangeError: kind === 'exchange' })
    const pending = h.request()
    const rejection = assert.rejects(pending)
    const child = h.children[0], id = child.messages[0]?.id
    if (kind === 'timeout') [...h.timers.values()][0].callback()
    if (kind === 'exit') child.emit('exit')
    if (kind === 'exchange') child.emit('message', { type: 'exchange', id, messages: [] })
    await rejection
    await h.sandbox.close()
    assert.equal(h.timers.size, 0, kind)
    if (kind !== 'exit') assert.equal(child.killed, 1, kind)
  }
})

test('C04 actual QuickJS infinite loop is interrupted, and over-limit allocations fail without committing store', async () => {
  let commits = 0
  const run = createRunCodeTool([], false, { commitStore: () => { commits++ } })
  const loop = await run.execute('loop', { code: 'store("x",1); for(;;) {}' })
  assert.equal(loop.isError, true)
  assert.match(loop.content[0].text, /timeout|超时|interrupt/i)
  assert.equal(commits, 0)
  const memory = await run.execute('memory', { code: 'store("x",2); const rows=[]; for (let i=0;i<100000;i++) rows.push("x".repeat(10000)); return rows.length' })
  assert.equal(memory.isError, true)
  assert.match(memory.content[0].text, /memory|内存|alloc|sandbox/i)
  assert.equal(commits, 0)
})
