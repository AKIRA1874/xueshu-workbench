import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import ts from 'typescript'

// Execute the real IPC handlers with every imported capability injected in memory.
// No app configuration, storage, Electron or provider module is loaded.
const source = await readFile(new URL('../src/main/paperGenerationIpc.ts', import.meta.url), 'utf8')
const ast = ts.createSourceFile('paperGenerationIpc.ts', source, ts.ScriptTarget.Latest, true)
const code = ts.transpileModule(ast.statements.filter((n) => !ts.isImportDeclaration(n)).map((n) => n.getText(ast)).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText
const plain = (value) => JSON.parse(JSON.stringify(value))
function fixture(t, overrides = {}, deps = {}) {
  const handlers = new Map(), requests = [], events = []
  const config = { defaults: { paper: { providerId: 'isolated', modelId: 'stub' } }, runtime: { tokenBudget: 4000, maxTurns: 4 } }
  const write = t.mock.fn(async (_cfg, req, signal, delta, status) => {
    requests.push(plain(req)); signal.throwIfAborted(); status('isolated stage'); delta('新增正文。')
    return { ok: true, text: '新增正文。' }
  })
  const state = {
    exports: {}, AbortController, AbortSignal, setTimeout, clearTimeout,
    randomUUID: () => 'fixture-id',
    loadConfig: t.mock.fn(async () => config), llmFor: (_cfg, model) => model,
    taskStore: () => ({}), jobStart: () => () => {}, paperOutcome: () => ({}), paperTaskOutput: () => ({}),
    joinResume: (base, text) => base + text,
    writeSection: write, gatherFacts: t.mock.fn(async () => ({ ok: true, cards: [] })),
    suggestOutline: t.mock.fn(async () => ({ ok: true, items: [] })),
    runDocumentTask: async (input) => {
      const off = input.registerJob('isolated-task')
      const execution = { status: 'done', taskRunId: 'isolated-task' }
      try {
        try { execution.result = await input.work('isolated-task'); if (input.signal.aborted) execution.status = 'cancelled' }
        catch (error) { execution.status = input.signal.aborted ? 'cancelled' : 'failed'; execution.error = String(error) }
        await input.finalize(execution)
        return execution
      } finally { off() }
    },
    ...overrides
  }
  vm.runInNewContext(code, state)
  state.exports.registerPaperGenerationIpc({ ipc: { handle: (channel, fn) => handlers.set(channel, fn) }, send: (channel, payload) => events.push({ channel, payload: plain(payload) }), log() {}, ...deps })
  return { state, requests, events, write, call: (channel, req) => handlers.get(channel)(null, req) }
}
const request = (extra = {}) => ({ doc: { id: 'isolated-paper', title: '隔离论文', lang: 'zh', sections: [{ id: 'one', title: '方法', content: '原文。' }] }, sectionId: 'one', ...extra })

for (const workflow of [undefined, 'fixed', 'autonomous', 'unknown']) {
  for (const mode of [undefined, 'resume']) test(`章节IPC透传 workflow=${workflow ?? '缺省'} mode=${mode ?? '生成'}，缺省/无效值使用fixed`, async (t) => {
    const h = fixture(t)
    const model = { providerId: 'isolated', modelId: 'explicit-stub' }
    const res = await h.call('paper:write', request({ workflow, mode, instruction: '指令原样', words: 1234, model }))
    assert.equal(res.ok, true)
    const req = h.requests[0]
    assert.equal(req.workflow, workflow === 'autonomous' ? 'autonomous' : 'fixed')
    assert.equal(req.mode, mode)
    assert.equal(req.instruction, '指令原样')
    assert.equal(req.words, 1234)
    assert.equal(req.sectionId, 'one')
    assert.equal(h.write.mock.callCount(), 1)
    assert.deepEqual(plain(h.write.mock.calls[0].arguments[0]), model)
    assert.ok(h.events.some((e) => e.channel === 'paper:delta' && e.payload.text === '新增正文。'))
    assert.ok(h.events.some((e) => e.channel === 'paper:status' && e.payload.status === 'isolated stage'))
  })
}

test('自主章节IPC仍执行文稿后台占用边界，拒绝后不加载配置或调用写作', async (t) => {
  const h = fixture(t, {}, { documentJobs: { list: async () => [{ status: 'running' }] } })
  const res = await h.call('paper:write', request({ workflow: 'autonomous' }))
  assert.equal(res.ok, false)
  assert.match(res.error, /后台任务/)
  assert.equal(h.write.mock.callCount(), 0)
  assert.equal(h.state.loadConfig.mock.callCount(), 0)
})

test('不存在章节的自主请求被拒绝，不调用模型', async (t) => {
  const h = fixture(t)
  assert.equal((await h.call('paper:write', request({ sectionId: 'missing', workflow: 'autonomous' }))).ok, false)
  assert.equal(h.write.mock.callCount(), 0)
})

test('章节自主失败错误原样返回，不回退fixed发起另一请求', async (t) => {
  const write = t.mock.fn(async () => { throw new Error('isolated autonomous denied') })
  const h = fixture(t, { writeSection: write })
  const res = await h.call('paper:write', request({ workflow: 'autonomous' }))
  assert.equal(res.ok, false)
  assert.match(res.error, /isolated autonomous denied/)
  assert.equal(write.mock.callCount(), 1)
})

test('workflow仅传章节writeSection，不扩展独立取材或大纲接口', async (t) => {
  const h = fixture(t)
  await h.call('paper:facts', request({ workflow: 'autonomous' }))
  await h.call('paper:outline', request({ workflow: 'autonomous' }))
  assert.equal(h.state.gatherFacts.mock.calls[0].arguments.length, 4)
  assert.equal(h.state.suggestOutline.mock.calls[0].arguments.length, 3)
  assert.equal(h.write.mock.callCount(), 0)
})
