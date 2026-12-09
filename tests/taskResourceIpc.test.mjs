import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import { createTaskResources } from '../src/main/taskResources.ts'
import { registerTaskResourceIpc } from '../src/main/taskResourceIpc.ts'
import { createTaskResourcesApi, TASK_RESOURCE_CHANNELS } from '../src/shared/taskResources.ts'

async function harness(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'task-resource-ipc-'))
  t.after(() => fs.rm(base, { recursive: true, force: true }))
  const workspace = path.join(base, 'workspace')
  const file = path.join(workspace, '.agents', 'skills', 'review', 'SKILL.md')
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, '---\nname: review\ndescription: Review work\n---\nREVIEW_BODY')
  const resources = await createTaskResources({ workspaceRoots: [workspace], userRoot: path.join(base, 'user'), internalRoot: path.join(base, 'internal') })
  const handlers = new Map()
  const ipc = { handle(channel, handler) { if (handlers.has(channel)) throw new Error('duplicate handler'); handlers.set(channel, handler) }, removeHandler(channel) { handlers.delete(channel) } }
  const event = { trusted: true }
  let changes = 0
  const dispose = registerTaskResourceIpc({ ipc, resources, authorizeSender: (e) => e.trusted === true, onChanged: () => { changes++ } })
  const api = createTaskResourcesApi((channel, payload) => handlers.get(channel)(event, payload))
  return { resources, api, handlers, dispose, changes: () => changes }
}

test('real service + IPC + preload-shaped bridge work end to end with sender checks and visible errors', async (t) => {
  const h = await harness(t)
  assert.equal(h.handlers.size, Object.keys(TASK_RESOURCE_CHANNELS).length)
  const list = await h.api.list()
  assert.equal(list.ok, true)
  assert.doesNotMatch(JSON.stringify(list), /REVIEW_BODY/)
  assert.equal(list.value.version, 1)
  assert.ok(list.value.catalogId && list.value.generation > 0)
  const loaded = await h.api.loadSkill('review')
  assert.equal(loaded.ok, true)
  assert.match(loaded.value.text, /REVIEW_BODY/)
  assert.deepEqual(loaded.value.source, {
    catalogId: list.value.catalogId, generation: list.value.generation,
    resourceId: list.value.resources[0].id, kind: 'skill', name: 'review', scope: 'workspace',
    path: list.value.resources[0].path,
    sha256: createHash('sha256').update(await fs.readFile(list.value.resources[0].path)).digest('hex')
  })
  const afterLoad = await h.api.list()
  assert.equal(afterLoad.value.loaded.length, 1)
  assert.deepEqual(Object.fromEntries(Object.entries(afterLoad.value.loaded[0]).filter(([key]) => key !== 'loadedAt')), loaded.value.source)
  assert.ok(afterLoad.value.loaded[0].loadedAt > 0)
  assert.doesNotMatch(JSON.stringify(afterLoad), /REVIEW_BODY/)
  assert.match((await h.api.expand('/skill:review inspect')).value.text, /inspect/)
  const id = list.value.resources[0].id
  assert.equal((await h.api.setEnabled(id, false)).ok, true)
  assert.equal((await h.api.loadSkill('review')).ok, false)
  assert.equal((await h.api.reload()).ok, true)
  assert.equal(h.changes(), 2)
  const denied = await h.handlers.get(TASK_RESOURCE_CHANNELS.enabled)({ trusted: false }, { id, enabled: true })
  assert.equal(denied.ok, false)
  assert.match(denied.error, /非受信/)
  assert.equal(h.resources.snapshot().resources[0].enabled, false)
  const bad = await h.handlers.get(TASK_RESOURCE_CHANNELS.enabled)({ trusted: true }, { id, enabled: 'true' })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /boolean/)
  assert.equal((await h.api.trust({ id, entry: 'relative', version: '1', sha256: 'bad' })).ok, false)
  h.dispose()
  assert.equal(h.handlers.size, 0)
})

test('management replies use the current catalog when workspace authority changes during host refresh', async (t) => {
  const first = await harness(t), second = await harness(t)
  const handlers = new Map()
  let current = first.resources
  const dispose = registerTaskResourceIpc({
    ipc: { handle: (name, handler) => handlers.set(name, handler), removeHandler: (name) => handlers.delete(name) },
    resources: () => current, authorizeSender: () => true,
    onChanged: () => { current = second.resources }
  })
  t.after(dispose)
  const reply = await handlers.get(TASK_RESOURCE_CHANNELS.enabled)({}, { id: first.resources.snapshot().resources[0].id, enabled: false })
  assert.equal(reply.ok, true)
  assert.equal(reply.value.catalogId, second.resources.snapshot().catalogId)
  assert.equal(reply.value.resources[0].enabled, true)
  assert.equal(first.resources.snapshot().resources[0].enabled, false)
})

test('partial IPC registration failure removes only newly owned handlers', () => {
  const installed = new Map([[TASK_RESOURCE_CHANNELS.trust, () => 'existing']])
  const original = installed.get(TASK_RESOURCE_CHANNELS.trust)
  const ipc = { handle(channel, handler) { if (installed.has(channel)) throw new Error('already registered'); installed.set(channel, handler) }, removeHandler(channel) { installed.delete(channel) } }
  assert.throws(() => registerTaskResourceIpc({ ipc, resources: {}, authorizeSender: () => true }), /already registered/)
  assert.equal(installed.size, 1)
  assert.equal(installed.get(TASK_RESOURCE_CHANNELS.trust), original)
})

test('resource-owned TypeScript boundary type-checks independently of concurrent application edits', () => {
  const files = ['../src/main/taskResources.ts', '../src/main/piTaskResources.ts', '../src/main/taskResourceIpc.ts', '../src/shared/taskResources.ts', '../src/renderer/src/TaskResourcesPanel.tsx'].map((file) => new URL(file, import.meta.url))
  const program = ts.createProgram(files.map((file) => fileURLToPath(file)), {
    noEmit: true, strict: true, skipLibCheck: true, allowImportingTsExtensions: true,
    esModuleInterop: true, allowSyntheticDefaultImports: true,
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.ReactJSX,
    typeRoots: [fileURLToPath(new URL('../node_modules/@types', import.meta.url))], types: ['node']
  })
  const errors = ts.getPreEmitDiagnostics(program)
  assert.equal(errors.length, 0, ts.formatDiagnosticsWithColorAndContext(errors, { getCanonicalFileName: (file) => file, getCurrentDirectory: () => process.cwd(), getNewLine: () => '\n' }))
})

test('TaskResourcesPanel compiles and renders an accessible management and command preview surface', async () => {
  const source = await fs.readFile(new URL('../src/renderer/src/TaskResourcesPanel.tsx', import.meta.url), 'utf8')
  const output = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const localModule = { exports: {} }
  const require = createRequire(import.meta.url)
  new Function('require', 'module', 'exports', output)(require, localModule, localModule.exports)
  const markup = renderToStaticMarkup(createElement(localModule.exports.TaskResourcesPanel, { api: {} }))
  assert.match(markup, /aria-label="任务资源"/)
  assert.match(markup, /重新加载/)
  assert.match(markup, /展开预览（不执行）/)
  assert.match(markup, /自主任务权限不构成信任/)
  assert.match(markup, /task-resource-command/)
  assert.doesNotMatch(source, /window\.(?:api|confirm)|dangerouslySetInnerHTML/)
})

test('TaskResourcesPanel renders authoritative loaded source paths, hashes, generations and invalidation', async () => {
  const source = await fs.readFile(new URL('../src/renderer/src/TaskResourcesPanel.tsx', import.meta.url), 'utf8')
  const output = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const require = createRequire(import.meta.url)
  const loaded = { catalogId: 'isolated-catalog-731', generation: 7, resourceId: 'review-source', kind: 'skill',
    name: 'review', scope: 'workspace', path: path.join(os.tmpdir(), 'isolated-panel', 'SKILL.md'), sha256: 'a'.repeat(64), loadedAt: 123 }
  for (const enabled of [true, false]) {
    const snapshot = { version: 1, catalogId: loaded.catalogId, generation: enabled ? 7 : 8,
      resources: [{ id: loaded.resourceId, ...loaded, description: 'Source metadata', enabled, selected: enabled }], loaded: [loaded], issues: [] }
    const states = [snapshot, false, '', '', '<script>INERT_PREVIEW_BODY</script>', loaded]
    let stateIndex = 0
    const react = require('react')
    const localModule = { exports: {} }
    const isolatedRequire = (name) => name === 'react' ? { ...react, useState: () => [states[stateIndex++], () => {}] } : require(name)
    new Function('require', 'module', 'exports', output)(isolatedRequire, localModule, localModule.exports)
    const markup = renderToStaticMarkup(createElement(localModule.exports.TaskResourcesPanel, { api: {} }))
    assert.match(markup, /资源快照 v1/)
    assert.match(markup, /isolated-catalog-731/)
    assert.ok(markup.includes(loaded.path))
    assert.ok(markup.includes(loaded.sha256))
    assert.match(markup, /aria-label="已加载资源来源"/)
    assert.match(markup, /工作区/)
    assert.match(markup, /代次 7/)
    assert.match(markup, enabled ? /当前代次已加载/ : /已失效，请重新加载/)
    assert.match(markup, /&lt;script&gt;INERT_PREVIEW_BODY&lt;\/script&gt;/)
    assert.doesNotMatch(markup, /<script>/)
  }
})
