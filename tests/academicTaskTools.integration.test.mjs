import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { register, mock, srcPath } from './helpers/ts-loader.mjs'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'academic-integration-'))
const data = path.join(root, 'domain')
const workspace = path.join(root, 'workspace')
await fs.mkdir(workspace, { recursive: true })
process.env.XUESHU_DATA_DIR = data
register()
mock(srcPath('main', 'config.ts'), `
  import { promises as fs } from 'node:fs';
  export const dataDir = () => ${JSON.stringify(data)};
  export const ensureDataDir = () => fs.mkdir(dataDir(), {recursive:true});
  const forbidden = () => { throw new Error('Tests may not read real configuration or credentials') };
  export const loadConfig = forbidden; export const saveConfig = forbidden;
  export const llmFor = forbidden; export const resolveRef = forbidden;
`)
mock(srcPath('pi', 'stream.ts'), `
  const forbidden = () => { throw new Error('Tests may not invoke a real model') };
  export const openStream = forbidden; export const collectStream = forbidden;
`)
const { createAcademicTaskTools, academicRef, ACADEMIC_READONLY_TOOLS } = await import('../src/main/academicTaskTools.ts')
const { createAcademicStateStore, createAcademicWorkflow, runAcademicWorkflow } = await import('../src/main/academicWorkflow.ts')
const { newPaperDoc, savePaper, readPaper } = await import('../src/main/paper.ts')
const { saveDoc, readDoc } = await import('../src/main/translateDocs.ts')
const { listSnippets } = await import('../src/main/snippets.ts')
const { listLibs, saveLib } = await import('../src/main/glossaryLibs.ts')
const { importBooks } = await import('../src/main/library.ts')
after(async () => { await fs.rm(root, { force: true, recursive: true }) })
let callId = 0
const cfg = { model: 'fixed-model', apiKey: 'not-a-real-key', baseUrl: 'https://unused.invalid' }
function harness(name, overrides = {}) {
  const store = createAcademicStateStore(path.join(root, 'metadata', name))
  const hooks = []
  let tools
  const executeApproved = async (tool, args, signal) => {
    hooks.push(['before', tool, structuredClone(args)])
    const result = await tools.find((entry) => entry.name === tool).execute(`child-${++callId}`, args, signal)
    hooks.push(['after', tool, result.isError === true])
    return result
  }
  tools = createAcademicTaskTools({ cfg, workingDirectory: workspace, store,
    chooseExport: async ({ defaultPath }) => defaultPath, executeApproved, ...overrides })
  return { tools, store, hooks, executeApproved, call: (name, args, signal) => tools.find((entry) => entry.name === name).execute(`test-${++callId}`, args, signal) }
}
const good = (result) => { assert.notEqual(result.isError, true, result.content[0]?.text); return result.structuredContent }
const bad = (result, pattern) => { assert.equal(result.isError, true); if (pattern) assert.match(result.content[0].text, pattern); assert.equal(result.structuredContent?.refs?.length ?? 0, 0); return result }
const ref = (type, value) => academicRef(type, value)

test('D01 native domain tools save/reopen typed paper and translation with same ID, deduplicate and reject stale revisions', async () => {
  const h = harness('save')
  const paper = { ...newPaperDoc('原生工具论文'), id: 'same-academic-id', sections: [{ id: 'intro', title: '引言', level: 1, status: 'draft', content: '原稿' }] }
  const input = { requestKey: 'create-paper', ref: { type: 'paper', id: paper.id, rev: 0 }, value: paper }
  const first = good(await h.call('academic_save_document', input))
  assert.deepEqual(first.refs[0], ref('paper', await readPaper(paper.id)))
  assert.deepEqual(good(await h.call('academic_save_document', input)), first)
  const translation = good(await h.call('academic_save_document', { requestKey: 'create-doc', ref: { type: 'doc', id: paper.id, rev: 0 }, value: { name: '同ID译文', text: 'Source.', out: ['译文。'] } }))
  assert.equal(translation.refs[0].type, 'doc')
  assert.equal((await readDoc(paper.id)).out[0], '译文。')
  assert.equal(good(await h.call('academic_read', { ref: first.refs[0] })).value.title, paper.title)
  bad(await h.call('academic_save_document', { ...input, value: { ...paper, title: 'different' } }), /幂等键/)
  const original = await readPaper(paper.id)
  await savePaper({ ...original, title: '人工并发修订' })
  bad(await h.call('academic_save_document', { ...input, requestKey: 'stale-paper' }), /REV_CONFLICT/)
  assert.equal((await readPaper(paper.id)).title, '人工并发修订')
  const listing = good(await h.call('academic_list', { type: 'paper' }))
  assert.ok(listing.items.some((entry) => entry.ref.id === paper.id && entry.ref.type === 'paper'))
})

test('D01 revision-zero creates cannot overwrite existing objects; returned stable digest permits a normal revision-checked edit', async () => {
  const h = harness('zero-revision')
  const paper = { ...newPaperDoc('初始零修订'), id: 'zero-revision-paper' }
  const args = { requestKey: 'zero-create', ref: { type: 'paper', id: paper.id, rev: 0 }, value: paper }
  const created = good(await h.call('academic_save_document', args))
  assert.equal(typeof created.refs[0].rev, 'string')
  good(await h.call('academic_read', { ref: created.refs[0] }))
  bad(await h.call('academic_save_document', { ...args, requestKey: 'zero-cannot-overwrite', value: { ...paper, title: '不许覆盖' } }), /REV_CONFLICT/)
  const saved = good(await h.call('academic_save_document', { requestKey: 'zero-edit', ref: created.refs[0], value: { ...paper, title: '用真实引用修订' } }))
  assert.equal(saved.refs[0].rev, 1)
  assert.equal((await readPaper(paper.id)).title, '用真实引用修订')
  bad(await h.call('academic_read', { ref: created.refs[0] }), /REV_CONFLICT/)
})

test('D01 real snippet/glossary/library services are invoked; content digests block stale non-revisioned writes', async () => {
  const h = harness('knowledge')
  const initial = good(await h.call('academic_save_snippet', { requestKey: 'snippet-new', ref: { type: 'snippet', id: 'evidence-one', rev: 0 }, value: { kind: 'quote', text: '证据：样本24户。', source: { docId: 'source-doc', page: '12' } } }))
  assert.equal((await listSnippets()).find((item) => item.id === 'evidence-one').text, '证据：样本24户。')
  const changed = good(await h.call('academic_save_snippet', { requestKey: 'snippet-update', ref: initial.refs[0], value: { text: '样本25户。' } }))
  assert.notEqual(initial.refs[0].rev, changed.refs[0].rev)
  bad(await h.call('academic_save_snippet', { requestKey: 'snippet-stale', ref: initial.refs[0], value: { text: '不能覆盖' } }), /REV_CONFLICT/)
  const glossary = good(await h.call('academic_save_glossary', { requestKey: 'glossary-new', ref: { type: 'glossary', id: 'terms-one', rev: 0 }, value: { name: '固定术语', enabled: true, category: 'test', entries: [{ src: 'sample', dst: '样本' }] } }))
  assert.equal((await listLibs()).find((lib) => lib.id === 'terms-one').entries[0].dst, '样本')
  good(await h.call('academic_read', { ref: glossary.refs[0] }))
  const source = path.join(workspace, 'library-source.txt')
  await fs.writeFile(source, 'Fixture evidence about reproducibility and academic verification.\n'.repeat(10))
  const imported = await importBooks([source])
  assert.equal(imported.ok, true)
  const books = good(await h.call('academic_list', { type: 'book' }))
  const book = books.items.find((entry) => entry.ref.id === imported.added[0].id)
  assert.ok(book)
  assert.match(good(await h.call('academic_read', { ref: book.ref })).chunk.text, /reproducibility/)
  assert.ok(good(await h.call('academic_library_search', { query: 'reproducibility' })).hits.length > 0)
})

test('D01 model injection uses real domain commits, rejects partial generation and supports cancellation before save', async () => {
  const termsId = 'academic-model-injection-terms'
  await saveLib({ id: termsId, name: 'Offline model fixture', category: 'test', enabled: true, entries: [{ src: 'sample', dst: '样本' }], source: 'imported', updatedAt: Date.now() })
  const paper = await savePaper({ ...newPaperDoc('写作测试'), id: 'native-writing', sections: [{ id: 'one', title: '正文', content: '已有段落。', level: 1, status: 'draft' }] })
  const doc = await saveDoc({ id: 'native-translation', name: '翻译测试', text: 'First source.\n\nSecond source.', out: [], glossaryUse: { mode: 'selected', libIds: [termsId] } })
  let models = 0
  const h = harness('models', { services: {
    writeSection: async (_cfg, req, signal) => { models++; assert.equal(req.doc.id, paper.id); signal.throwIfAborted(); return { ok: true, text: '固定生成的新增正文。' } },
    translateSegments: async (_cfg, req, signal) => { models++; signal.throwIfAborted(); assert.deepEqual(req.glossary, [{ src: 'sample', dst: '样本' }]); return req.segments.map((_, i) => `固定译文${i + 1}。`) }
  } })
  const saved = good(await h.call('academic_write_section', { requestKey: 'write-model', ref: ref('paper', paper), sectionId: 'one', instruction: '继续正文', words: 100, mode: 'resume' }))
  assert.match((await readPaper(paper.id)).sections[0].content, /已有段落/)
  assert.match((await readPaper(paper.id)).sections[0].content, /新增正文/)
  assert.deepEqual(saved.refs[0], ref('paper', await readPaper(paper.id)))
  const translated = good(await h.call('academic_translate', { requestKey: 'translate-model', ref: ref('doc', doc), target: '中文' }))
  assert.deepEqual((await readDoc(doc.id)).out, ['固定译文1。', '固定译文2。'])
  assert.equal(translated.refs[0].type, 'doc')
  assert.equal(models, 2)
  const partial = harness('partial', { services: { translateSegments: async () => ['仅第一段', ''] } })
  const current = await readDoc(doc.id)
  bad(await partial.call('academic_translate', { requestKey: 'partial-translation', ref: ref('doc', current), target: '中文' }), /部分译文失败/)
  assert.deepEqual((await readDoc(doc.id)).out, current.out)
  assert.equal((await readDoc(doc.id)).rev, current.rev)
  const controller = new AbortController()
  const cancel = harness('cancel', { services: { translateSegments: async () => { controller.abort('user'); return ['不能保存', '不能保存'] } } })
  bad(await cancel.call('academic_translate', { requestKey: 'cancel-translation', ref: ref('doc', current), target: '中文' }, controller.signal))
  assert.deepEqual((await readDoc(doc.id)).out, current.out)
  assert.equal((await readDoc(doc.id)).rev, current.rev)
})

test('D01 write contracts are sequential/never, approval snapshots resist mutation, pending receipts never replay', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let approvalStarted
  const started = new Promise((resolve) => { approvalStarted = resolve })
  const h = harness('approval', { approveWrite: async ({ args }) => { assert.equal(args.value.text, '批准的正文'); approvalStarted(); await gate; return true } })
  for (const tool of h.tools) {
    assert.equal(tool.replay, ACADEMIC_READONLY_TOOLS.has(tool.name) ? 'safe' : 'never')
    if (!ACADEMIC_READONLY_TOOLS.has(tool.name)) assert.equal(tool.executionMode, 'sequential')
  }
  const args = { requestKey: 'snapshot', ref: { type: 'snippet', id: 'approved-snapshot', rev: 0 }, value: { text: '批准的正文' } }
  const pending = h.call('academic_save_snippet', args)
  await started
  args.value.text = '偷偷换掉正文'
  release()
  good(await pending)
  assert.equal((await listSnippets()).find((item) => item.id === 'approved-snapshot').text, '批准的正文')
  const denied = harness('denied', { approveWrite: async () => false })
  bad(await denied.call('academic_save_snippet', { requestKey: 'denied', ref: { type: 'snippet', id: 'denied', rev: 0 }, value: { text: 'no' } }), /未获批准/)
  assert.equal((await listSnippets()).some((item) => item.id === 'denied'), false)
  const crashing = harness('uncertain', { services: { saveDoc: async (value) => { await saveDoc(value); throw new Error('simulated crash after domain commit') } } })
  const create = { requestKey: 'uncertain', ref: { type: 'doc', id: 'uncertain-doc', rev: 0 }, value: { text: 'Source.', out: ['译文'], name: '不确定提交' } }
  bad(await crashing.call('academic_save_document', create), /simulated crash/)
  const rebuilt = harness('uncertain')
  bad(await rebuilt.call('academic_save_document', create), /未确认提交/)
  assert.equal((await readDoc('uncertain-doc')).out[0], '译文')
})

test('D02 workflow checkpoints/restarts invoke only approved execution and bind committed typed refs across steps', async () => {
  const h = harness('workflow', { services: { translateSegments: async (_cfg, req) => req.segments.map(() => '工作流固定译文。') } })
  const plan = { requestKey: 'workflow-one', title: '创建、翻译与交付', steps: [
    { id: 'create', tool: 'academic_save_document', args: { ref: { type: 'doc', id: 'workflow-doc', rev: 0 }, value: { name: '流程译文', text: 'Workflow source.', out: [] } } },
    { id: 'translate', tool: 'academic_translate', refFrom: 'create', args: { target: '中文' } },
    { id: 'export', tool: 'academic_export', refFrom: 'translate', args: { format: 'docx', mode: 'dual', expected: { includes: ['Workflow source.', '工作流固定译文。'] } } }
  ] }
  const created = good(await h.call('academic_workflow_create', plan)).workflow
  assert.equal(created.status, 'paused')
  const paused = good(await h.call('academic_workflow_resume', { id: created.id, revision: created.revision, maxSteps: 1 })).workflow
  assert.equal(paused.status, 'paused')
  assert.equal(paused.steps[0].status, 'done')
  assert.equal(paused.steps[1].status, 'pending')
  assert.equal(h.hooks.filter(([kind]) => kind === 'before').length, 1)
  bad(await h.call('academic_workflow_resume', { id: paused.id, revision: created.revision }), /REV_CONFLICT/)
  const rebuilt = harness('workflow', { services: { translateSegments: async (_cfg, req) => req.segments.map(() => '工作流固定译文。') } })
  const done = good(await rebuilt.call('academic_workflow_resume', { id: paused.id, revision: paused.revision })).workflow
  assert.equal(done.status, 'done')
  assert.ok(done.steps.every((step) => step.status === 'done'))
  assert.equal(done.refs.filter((entry) => entry.type === 'artifact').length, 1)
  assert.deepEqual(rebuilt.hooks.filter(([kind]) => kind === 'before').map(([, tool]) => tool), ['academic_translate', 'academic_export'])
  const finalRead = good(await rebuilt.call('academic_workflow_read', { id: done.id })).workflow
  assert.deepEqual(finalRead, done)
  assert.deepEqual(good(await rebuilt.call('academic_workflow_resume', { id: done.id, revision: done.revision })).workflow, done)
})

test('D02 failures, cancellation, missing approved adapter and interrupted steps never claim whole-workflow success', async () => {
  const h = harness('workflow-fail', { services: { translateSegments: async () => [''] } })
  const allowedTools = new Set(h.tools.map((tool) => tool.name))
  const deps = { store: h.store, allowedTools, executeApproved: h.executeApproved }
  const run = await createAcademicWorkflow({ requestKey: 'workflow-failure', title: '失败不冒充成功', steps: [
    { id: 'create', tool: 'academic_save_document', args: { ref: { type: 'doc', id: 'workflow-partial', rev: 0 }, value: { text: 'Source.', name: 'partial' } } },
    { id: 'fail', tool: 'academic_translate', refFrom: 'create', args: { target: '中文' } },
    { id: 'not-run', tool: 'academic_list', args: { type: 'paper' } }
  ] }, deps)
  const failed = await runAcademicWorkflow({ id: run.id, revision: run.revision }, deps)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.steps[2].status, 'pending')
  assert.equal(failed.refs.length, 1)
  assert.equal(failed.refs[0].type, 'doc')
  const interrupted = await createAcademicWorkflow({ requestKey: 'workflow-interrupted', title: '中断核对', steps: [{ id: 'step', tool: 'academic_list', args: { type: 'paper' } }] }, deps)
  interrupted.steps[0].status = 'running'
  await h.store.saveWorkflow(interrupted)
  const recovered = await runAcademicWorkflow({ id: interrupted.id, revision: interrupted.revision }, deps)
  assert.equal(recovered.status, 'paused')
  assert.match(recovered.error, /不自动重放/)
  const cancelled = await createAcademicWorkflow({ requestKey: 'workflow-cancelled', title: '取消检查点', steps: [{ id: 'step', tool: 'academic_list', args: { type: 'paper' } }] }, deps)
  const controller = new AbortController(); controller.abort()
  const stopped = await runAcademicWorkflow({ id: cancelled.id, revision: cancelled.revision, signal: controller.signal }, deps)
  assert.equal(stopped.status, 'cancelled')
  assert.equal(stopped.steps[0].status, 'pending')
  const bare = harness('no-approved', { executeApproved: undefined })
  bad(await bare.call('academic_workflow_resume', { id: 'anything', revision: 1 }), /拒绝绕过审批/)
})

test('D03 real export file exists but mismatched content fails and produces no artifact reference', async () => {
  const h = harness('export-mismatch')
  const doc = await saveDoc({ id: 'export-mismatch-doc', text: 'Source.', out: ['实际译文。'], name: 'mismatch' })
  const args = { requestKey: 'export-bad', ref: ref('doc', doc), format: 'docx', expected: { includes: ['不存在的内容'] } }
  bad(await h.call('academic_export', args), /不匹配/)
  assert.ok((await fs.stat(path.join(workspace, 'academic-doc-export-mismatch-doc.docx'))).size > 0)
  const cancelled = harness('export-cancelled', { chooseExport: async () => null })
  bad(await cancelled.call('academic_export', { ...args, requestKey: 'export-cancelled' }), /取消/)
})
