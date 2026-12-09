import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import React from 'react'
import ts from 'typescript'
import { register, srcUrl } from './helpers/ts-loader.mjs'
import { installBrowserGlobals } from './helpers/test-env.mjs'
register()
installBrowserGlobals()
const { default: TracePane } = await import(srcUrl('renderer', 'src', 'TracePane.tsx'))
const { createTaskResourcesApi } = await import(srcUrl('shared', 'taskResources.ts'))
const driver = await readFile(new URL('./rendererTaskControls.test.mjs', import.meta.url), 'utf8')
const ast = ts.createSourceFile('driver.mjs', driver, ts.ScriptTarget.Latest, true)
const declarations = ast.statements.filter((node) => ts.isFunctionDeclaration(node) && ['host', 'nodes'].includes(node.name?.text)).map((node) => node.getText(ast)).join('\n')
const { host, nodes } = vm.runInNewContext(`${declarations}\n({ host, nodes })`, { React })
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const text = (node) => node == null || typeof node === 'boolean' ? '' : Array.isArray(node) ? node.map(text).join('') : React.isValidElement(node) ? text(node.props.children) : String(node)
const button = (render, label) => { const matches = nodes(render(), (node) => node.type === 'button' && text(node) === label); assert.equal(matches.length, 1); return matches[0] }

function fixture() {
  const run = deferred(), stop = deferred(), calls = { batch: [], stop: [] }
  window.api = {
    batch: (...args) => { calls.batch.push(args); return run.promise },
    cancelBatch: (id) => { calls.stop.push(id); return stop.promise },
    metrics: async () => ({ turns: 1, tools: 0, errors: 0, input: 1, output: 1, cost: 0 })
  }
  const render = host(TracePane, { 0: [] })
  nodes(render(), (node) => node.type === 'textarea' && node.props.placeholder)[0].props.onChange({ target: { value: 'first\nsecond' } })
  return { render, run, stop, calls }
}

test('batch view owns a stable ID, rejects duplicate clicks and keeps stop reachable until settlement', async () => {
  const h = fixture(), execute = button(h.render, '顺序执行')
  const running = execute.props.onClick()
  await execute.props.onClick()
  assert.equal(h.calls.batch.length, 1)
  assert.deepEqual(h.calls.batch[0][0], ['first', 'second'])
  assert.match(h.calls.batch[0][2], /^[a-f0-9-]{36}$/)
  assert.equal(button(h.render, '顺序执行').props.disabled, true)
  const stopping = button(h.render, '停止批处理').props.onClick()
  assert.deepEqual(h.calls.stop, [h.calls.batch[0][2]])
  h.stop.resolve(true); await stopping
  assert.match(text(h.render()), /等待当前请求结算/)
  assert.equal(button(h.render, '顺序执行').props.disabled, true)
  h.run.resolve([{ prompt: 'first', text: 'kept' }, { prompt: 'second', text: '', error: '已取消' }]); await running
  assert.match(text(h.render()), /kept.*已取消/s)
  assert.equal(button(h.render, '顺序执行').props.disabled, false)
  assert.equal(nodes(h.render(), (node) => node.type === 'button' && text(node) === '停止批处理').length, 0)
})

test('batch view does not overwrite terminal output with a late cancellation acknowledgement and exposes rejection', async () => {
  const h = fixture(), running = button(h.render, '顺序执行').props.onClick()
  const stopping = button(h.render, '停止批处理').props.onClick()
  h.run.resolve([{ prompt: 'first', text: 'FINAL-RESULT' }]); await running
  h.stop.resolve(true); await stopping
  assert.match(text(h.render()), /FINAL-RESULT/)
  assert.doesNotMatch(text(h.render()), /正在停止/)
  const rejected = fixture(), pending = button(rejected.render, '顺序执行').props.onClick()
  rejected.run.reject(new Error('snapshot unavailable')); await pending
  assert.match(text(rejected.render()), /批处理失败：snapshot unavailable/)
  assert.equal(button(rejected.render, '顺序执行').props.disabled, false)
})

test('actual preload forwards caller batch identity and the matching cancellation payload', async () => {
  const source = await readFile(new URL('../src/preload/index.ts', import.meta.url), 'utf8')
  const parsed = ts.createSourceFile('preload.ts', source, ts.ScriptTarget.Latest, true)
  const code = ts.transpileModule(parsed.statements.filter((node) => !ts.isImportDeclaration(node)).map((node) => node.getText(parsed)).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
  let api
  const calls = []
  vm.runInNewContext(code, {
    createTaskResourcesApi,
    contextBridge: { exposeInMainWorld(name, value) { assert.equal(name, 'api'); api = value } },
    ipcRenderer: { invoke: (...args) => { calls.push(JSON.parse(JSON.stringify(args))); return Promise.resolve(true) } }
  })
  await api.batch(['one'], 'system', 'batch-owned')
  await api.cancelBatch('batch-owned')
  assert.deepEqual(calls, [['batch:run', { prompts: ['one'], systemPrompt: 'system', batchId: 'batch-owned' }], ['batch:cancel', { batchId: 'batch-owned' }]])
})
