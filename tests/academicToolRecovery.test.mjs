import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { register, mock, srcPath } from './helpers/ts-loader.mjs'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-academic-recovery-'))
const data = path.join(root, 'data'), workspace = path.join(root, 'workspace')
await fs.mkdir(workspace, { recursive: true })
process.env.XUESHU_DATA_ROOT = data
process.env.XUESHU_DATA_DIR = data
register()
mock(srcPath('main', 'config.ts'), `
  import { promises as fs } from 'node:fs';
  export const dataDir = () => ${JSON.stringify(data)};
  export const ensureDataDir = () => fs.mkdir(dataDir(), { recursive: true });
  const forbidden = () => { throw new Error('Academic tests cannot load model credentials') };
  export const loadConfig = forbidden; export const saveConfig = forbidden;
  export const llmFor = forbidden; export const resolveRef = forbidden;
`)
mock(srcPath('pi', 'stream.ts'), `
  const forbidden = () => { throw new Error('Academic tests cannot call real providers') };
  export const openStream = forbidden; export const collectStream = forbidden;
`)
const { createAcademicTaskTools, academicRef } = await import('../src/main/academicTaskTools.ts')
const { createAcademicStateStore, createAcademicWorkflow, runAcademicWorkflow } = await import('../src/main/academicWorkflow.ts')
const { saveDoc, readDoc } = await import('../src/main/translateDocs.ts')
const { newPaperDoc, savePaper, readPaper, paperSources } = await import('../src/main/paper.ts')
const { listSnippets } = await import('../src/main/snippets.ts')
const { listLibs } = await import('../src/main/glossaryLibs.ts')
after(() => fs.rm(root, { recursive: true, force: true }))
const text = (result) => result.content.map((block) => block.text ?? '').join('\n')
const stateRoot = (name) => path.join(root, `state-${name}`)
const factory = (name, overrides = {}) => {
  const tools = createAcademicTaskTools({ cfg: {}, workingDirectory: workspace, store: createAcademicStateStore(stateRoot(name)),
    chooseExport: async ({ format }) => path.join(workspace, `${name}.${format}`), ...overrides })
  return { tools, execute: (name, args, signal) => tools.find((tool) => tool.name === name).execute('test', args, signal) }
}
const ref = (type, value) => academicRef(type, value)
const good = (result) => { assert.notEqual(result.isError, true, text(result)); return result.structuredContent }

test('D01 rev=0 is create-only even when an existing document has initial revision zero', async () => {
  const legacy = await saveDoc({ id: 'zero-rev', text: 'legacy source', out: [] })
  assert.equal(legacy.rev, 0)
  const h = factory('zero')
  const collision = await h.execute('academic_save_document', { requestKey: 'must-create-only', ref: { type: 'doc', id: legacy.id, rev: 0 }, value: { text: 'must not overwrite' } })
  assert.equal(collision.isError, true, 'rev=0 cannot overwrite an existing initial revision')
  assert.equal((await readDoc(legacy.id)).text, 'legacy source')
  const readRef = ref('doc', legacy)
  const saved = good(await h.execute('academic_save_document', { requestKey: 'intentional-update', ref: readRef, value: { ...legacy, name: 'Explicit existing document update' } }))
  assert.equal((await readDoc(legacy.id)).name, 'Explicit existing document update')
  assert.deepEqual(saved.refs[0], ref('doc', await readDoc(legacy.id)))
})

for (const type of ['doc', 'paper']) {
  const save = type === 'paper' ? savePaper : saveDoc
  const read = type === 'paper' ? readPaper : readDoc
  const draft = (id, label) => type === 'paper'
    ? { ...newPaperDoc(label), id, sections: [{ id: 's', title: '正文', level: 1, status: 'draft', content: label }] }
    : { id, name: label, text: label, out: [] }

  test(`D01 ${type} concurrent GUI create between tool lookup and domain save cannot be overwritten by create-only request`, async () => {
    const id = `create-race-${type}`
    const h = factory(id, { services: { [type === 'paper' ? 'savePaper' : 'saveDoc']: async (value, options) => {
      assert.equal(options?.createOnly, true, 'the tool must forward create-only intent to the domain lock')
      await save(draft(value.id, 'concurrent original'))
      return save(value, options)
    } } })
    const result = await h.execute('academic_save_document', { requestKey: id, ref: { type, id, rev: 0 }, value: draft(id, 'must not overwrite') })
    assert.equal(result.isError, true)
    assert.match(text(result), /REV_CONFLICT/)
    assert.deepEqual(result.structuredContent.refs, [])
    const stored = await read(id)
    assert.equal(type === 'paper' ? stored.sections[0].content : stored.text, 'concurrent original')
    assert.equal(stored.rev, 0)
  })

  test(`D01 ${type} domain createOnly is locked, rejects existing no-op saves and preserves legacy update options`, async () => {
    const id = `locked-create-${type}`
    const results = await Promise.allSettled([
      save(draft(id, 'first contender'), { createOnly: true }),
      save(draft(id, 'second contender'), { createOnly: true })
    ])
    const winners = results.filter((result) => result.status === 'fulfilled')
    const losers = results.filter((result) => result.status === 'rejected')
    assert.equal(winners.length, 1)
    assert.equal(losers.length, 1)
    assert.equal(losers[0].reason.code, 'REV_CONFLICT')
    const saved = winners[0].value
    assert.equal(saved.rev, 0)
    const file = path.join(data, type === 'paper' ? 'papers' : 'translate', `${id}.json`)
    const before = await fs.readFile(file, 'utf8')
    await assert.rejects(save(saved, { createOnly: true }), { code: 'REV_CONFLICT' })
    await assert.rejects(save(saved, { createOnly: true, keepMeta: false }), { code: 'REV_CONFLICT' })
    assert.equal(await fs.readFile(file, 'utf8'), before, 'rejection must leave disk content unchanged')
    const updated = await save({ ...saved, ...(type === 'paper' ? { title: 'legacy update' } : { name: 'legacy update' }) })
    assert.equal(updated.rev, 1, 'existing callers without options retain normal revision-checked updates')
    const patched = await save({ ...updated, projectId: 'legacy-project' }, { keepMeta: false })
    assert.equal(patched.projectId, 'legacy-project')
    assert.equal(patched.rev, updated.rev, 'metadata patches retain their existing revision behavior')
  })
}

test('D01 concurrent GUI edit during model generation rejects commit and preserves newer disk content', async () => {
  const doc = await saveDoc({ id: 'concurrent-doc', text: 'First.\n\nSecond.', out: ['old first', 'old second'] })
  const h = factory('concurrent', { services: { translateSegments: async () => {
    await saveDoc({ ...await readDoc(doc.id), name: 'GUI edit during generation' }); return ['translated first', 'translated second']
  } } })
  const result = await h.execute('academic_translate', { requestKey: 'concurrent', ref: ref('doc', doc), target: 'zh' })
  assert.equal(result.isError, true)
  assert.match(text(result), /REV_CONFLICT/)
  assert.equal((await readDoc(doc.id)).name, 'GUI edit during generation')
  assert.deepEqual((await readDoc(doc.id)).out, doc.out)
})

test('D01 a committed domain write followed by receipt disk failure never replays after factory recreation', async () => {
  const doc = await saveDoc({ id: 'receipt-doc', text: 'Source.', out: [] })
  const store = createAcademicStateStore(stateRoot('uncertain'))
  let writes = 0
  const countSave = async (value) => { writes++; return saveDoc(value) }
  const broken = factory('uncertain', { store: { ...store, saveReceipt: async (key, receipt) => {
    if (receipt.status === 'done') throw new Error('injected receipt disk failure')
    return store.saveReceipt(key, receipt)
  } }, services: { saveDoc: countSave } })
  const args = { requestKey: 'uncertain-commit', ref: ref('doc', doc), value: { ...doc, name: 'Saved but receipt uncertain' } }
  const failed = await broken.execute('academic_save_document', args)
  assert.equal(failed.isError, true)
  assert.deepEqual(failed.structuredContent.refs, [])
  assert.equal((await readDoc(doc.id)).name, 'Saved but receipt uncertain')
  const recovered = factory('uncertain', { services: { saveDoc: countSave } })
  const replay = await recovered.execute('academic_save_document', args)
  assert.equal(replay.isError, true)
  assert.match(text(replay), /不自动重放|未确认/)
  assert.equal(writes, 1)
})

test('D02 workflow rejects invalid step argument contracts before writing a resumable checkpoint', async () => {
  const store = createAcademicStateStore(stateRoot('bad-plan'))
  let checkpoints = 0
  const h = factory('bad-plan', { store: { ...store, saveWorkflow: async (run) => { checkpoints++; await store.saveWorkflow(run) } } })
  for (const args of [null, 'not-an-object', [], 42, true, false]) {
    const result = await h.execute('academic_workflow_create', { requestKey: `bad-${JSON.stringify(args)}`, title: 'Invalid input contract', steps: [{ id: 'bad', tool: 'academic_read', args }] })
    assert.equal(result.isError, true, `invalid step args ${JSON.stringify(args)} must fail creation`)
    assert.match(text(result), /args 必须是对象/)
  }
  assert.equal(checkpoints, 0, 'invalid argument shapes must never create a resumable workflow')
})

test('D02 workflow checks actual tool schemas, including non-ref fields of refFrom steps, before any checkpoint', async () => {
  const store = createAcademicStateStore(stateRoot('bad-schema'))
  let checkpoints = 0
  const h = factory('bad-schema', { store: { ...store, saveWorkflow: async (run) => { checkpoints++; await store.saveWorkflow(run) } } })
  const source = { id: 'source', tool: 'academic_list', args: { type: 'doc' } }
  const cases = [
    { tool: 'academic_read', args: {} },
    { tool: 'academic_read', args: { ref: { type: 'not-a-type', id: 'fixture', rev: 1 } } },
    { tool: 'academic_library_search', args: { query: 'fixture', limit: 0 } },
    { tool: 'academic_translate', args: { ref: null, target: 'zh', style: 'invalid' } },
    { tool: 'academic_write_section', args: { sectionId: 's', instruction: 'fixture', words: 49 }, refFrom: 'source' },
    { tool: 'academic_translate', args: { ref: 'deferred' }, refFrom: 'source' },
    { tool: 'academic_export', args: { format: 'pdf', expected: {} }, refFrom: 'source' },
    { tool: 'academic_export', args: { format: 'docx', expected: { includes: [{}] } }, refFrom: 'source' }
  ]
  for (const [index, step] of cases.entries()) {
    const result = await h.execute('academic_workflow_create', { requestKey: `bad-schema-${index}`, title: 'Invalid tool schema', steps: [source, { id: 'bad', ...step }] })
    assert.equal(result.isError, true, `${step.tool} invalid arguments must fail creation`)
    assert.match(text(result), /Validation failed/)
  }
  assert.equal(checkpoints, 0, 'a later invalid step must not leave even an initial workflow checkpoint')
  await assert.rejects(fs.readdir(path.join(stateRoot('bad-schema'), 'workflows')), { code: 'ENOENT' })
})

test('D02 refFrom accepts missing or placeholder refs without mutating tool schemas and binds committed refs on resume', async () => {
  const calls = []
  let runner
  runner = factory('deferred-refs', { executeApproved: async (name, args, signal) => {
    calls.push({ name, args: structuredClone(args) })
    return runner.execute(name, args, signal)
  }, services: { translateSegments: async () => ['固定译文。'] } })
  const schemas = runner.tools.map((tool) => structuredClone(tool.parameters))
  for (const [index, placeholder] of [undefined, null, 'previous-result', [], { pending: true }].entries()) {
    const id = `deferred-ref-${index}`
    const args = placeholder === undefined ? {} : { ref: placeholder }
    const plan = { requestKey: id, title: 'Deferred committed ref', steps: [
      { id: 'create', tool: 'academic_save_document', args: { ref: { type: 'doc', id, rev: 0 }, value: { text: 'Source.' } } },
      { id: 'translate', tool: 'academic_translate', refFrom: 'create', args: { ...args, target: 'zh' } },
      { id: 'read', tool: 'academic_read', refFrom: 'translate', args }
    ] }
    const original = structuredClone(plan)
    const created = good(await runner.execute('academic_workflow_create', plan)).workflow
    assert.deepEqual(plan, original, 'validation must not rewrite the caller plan')
    assert.deepEqual(created.steps[1].args, original.steps[1].args, 'checkpoint keeps the declared deferred arguments')
    assert.deepEqual(runner.tools.map((tool) => tool.parameters), schemas, 'deferred validation must not weaken registered schemas')
    const done = good(await runner.execute('academic_workflow_resume', { id: created.id, revision: created.revision })).workflow
    assert.equal(done.status, 'done')
    const [create, translate, read] = calls.slice(-3)
    assert.equal(create.args.requestKey, `${created.id}:create`)
    assert.equal(translate.args.requestKey, `${created.id}:translate`)
    assert.deepEqual(translate.args.ref, done.steps[0].result.structuredContent.refs[0])
    assert.deepEqual(read.args.ref, ref('doc', await readDoc(id)))
    assert.equal(Object.hasOwn(read.args, 'requestKey'), false, 'read-only steps must not receive a write key')
  }
})

test('D02 fixed fixture translates, persists terminology/evidence, writes a chapter and delivers real DOCX across restart', async () => {
  const doc = await saveDoc({ id: 'flow-doc', name: 'Fixture', text: 'The sample has 24 households.', out: [] })
  const paper = await savePaper({ ...newPaperDoc('Evidence-backed chapter'), id: 'flow-paper', sections: [{ id: 's', title: 'Findings', level: 1, status: 'todo', content: '' }] })
  const approved = [], modelCalls = { translate: 0, write: 0 }
  const create = () => {
    let current
    current = factory('flow', { executeApproved: async (name, args, signal) => { approved.push(name); return current.execute(name, args, signal) },
      services: { translateSegments: async () => { modelCalls.translate++; return ['样本包含24户。'] },
        writeSection: async (_cfg, request) => {
          modelCalls.write++
          const sources = await paperSources(request.doc.projectId, request.doc.sections[0].sources)
          assert.equal(sources.length, 2, 'native source lookup resolves the saved translation and snippet')
          assert.ok(sources.every((source) => source.text.includes('样本包含24户。')))
          return { ok: true, text: '资料显示样本包含24户。[fixture-source] 因果关系待核实。' }
        } } })
    return current
  }
  let runner = create()
  let workflow = good(await runner.execute('academic_workflow_create', { requestKey: 'fixed-plan', title: 'Fixed academic delivery', steps: [
    { id: 'translate', tool: 'academic_translate', args: { ref: ref('doc', doc), target: 'zh' } },
    { id: 'term', tool: 'academic_save_glossary', args: { ref: { type: 'glossary', id: 'flow-terms', rev: 0 }, value: { name: 'Fixture terms', entries: [{ src: 'households', dst: '户' }] } } },
    { id: 'evidence', tool: 'academic_save_snippet', args: { ref: { type: 'snippet', id: 'flow-evidence', rev: 0 }, value: { text: '样本包含24户。', original: doc.text, source: { docId: doc.id, url: 'fixture-source' } } } },
    { id: 'attach', tool: 'academic_save_document', args: { ref: ref('paper', paper), value: { ...paper, sections: [{ ...paper.sections[0], sources: [{ docId: doc.id, segIndex: 0 }, { snippetId: 'flow-evidence' }] }] } } },
    { id: 'write', tool: 'academic_write_section', refFrom: 'attach', args: { sectionId: 's', instruction: '引用fixture-source，未知因果关系标待核实', words: 100 } },
    { id: 'export', tool: 'academic_export', refFrom: 'write', args: { format: 'docx', expected: { includes: ['24户', 'fixture-source', '待核实'] } } }
  ] })).workflow
  workflow = good(await runner.execute('academic_workflow_resume', { id: workflow.id, revision: workflow.revision, maxSteps: 2 })).workflow
  assert.equal(workflow.status, 'paused')
  assert.deepEqual(workflow.steps.map((step) => step.status), ['done', 'done', 'pending', 'pending', 'pending', 'pending'])
  runner = create()
  workflow = good(await runner.execute('academic_workflow_resume', { id: workflow.id, revision: workflow.revision })).workflow
  assert.equal(workflow.status, 'done')
  assert.deepEqual(modelCalls, { translate: 1, write: 1 })
  assert.equal(approved.length, 6)
  assert.equal((await readDoc(doc.id)).out[0], '样本包含24户。')
  assert.equal((await listLibs()).find((lib) => lib.id === 'flow-terms').entries[0].dst, '户')
  assert.equal((await listSnippets()).find((snippet) => snippet.id === 'flow-evidence').source.docId, doc.id)
  assert.match((await readPaper(paper.id)).sections[0].content, /fixture-source/)
  const artifact = workflow.refs.find((entry) => entry.type === 'artifact')
  assert.ok(artifact)
  assert.ok((await fs.stat(artifact.id)).size > 100)
  const verified = good(await runner.execute('academic_verify_artifact', { path: artifact.id, expected: { includes: ['样本包含24户', 'fixture-source'] } }))
  assert.equal(verified.refs[0].rev, artifact.rev)
  assert.equal(good(await runner.execute('academic_workflow_resume', { id: workflow.id, revision: workflow.revision })).workflow.status, 'done')
  assert.equal(approved.length, 6)
})

test('C02/F02/B01 receipt provenance is a frozen host snapshot; retries and pending recovery retain first ownership', async () => {
  const context = { toolCallId: 'not-the-executor-id', parentToolCallId: 'parent-call', taskRunId: 'host-run',
    sessionId: 'host-session', requestId: 'host-request', sdkEntryId: 'host-sdk-entry', ignored: 'not-provenance' }
  const expected = { ...context, toolCallId: 'test' }
  delete expected.ignored
  const store = createAcademicStateStore(stateRoot('provenance-receipt'))
  const markers = []
  let writes = 0
  const args = { requestKey: 'provenance-receipt', ref: { type: 'doc', id: 'provenance-receipt-doc', rev: 0 },
    value: { text: 'One domain commit.', executionContext: { taskRunId: 'model-forged' } }, taskRunId: 'model-forged' }
  const first = factory('provenance-receipt', { store: { ...store, saveReceipt: async (key, receipt) => {
    markers.push(structuredClone(receipt)); await store.saveReceipt(key, receipt)
  } }, getExecutionContext: () => context,
  approveWrite: async () => { context.taskRunId = 'changed-during-approval'; return true },
  services: { saveDoc: async (...input) => { writes++; return saveDoc(...input) } } })
  assert.equal(Object.hasOwn(first.tools.find((tool) => tool.name === 'academic_save_document').parameters.properties, 'executionContext'), false)
  good(await first.execute('academic_save_document', args))
  assert.deepEqual(markers.map((receipt) => receipt.status), ['pending', 'done'])
  assert.deepEqual(markers.map((receipt) => receipt.executionContext), [expected, expected])
  const receipt = await store.getReceipt(args.requestKey)
  const files = await fs.readdir(path.join(stateRoot('provenance-receipt'), 'receipts'))
  const receiptFile = path.join(stateRoot('provenance-receipt'), 'receipts', files[0])
  const before = await fs.readFile(receiptFile, 'utf8')
  const second = factory('provenance-receipt', { getExecutionContext: () => ({ sessionId: 'later-session', taskRunId: 'later-run' }),
    services: { saveDoc: async () => { throw new Error('must not repeat a committed write') } } })
  good(await second.execute('academic_save_document', args))
  assert.deepEqual(await store.getReceipt(args.requestKey), receipt)
  assert.equal(await fs.readFile(receiptFile, 'utf8'), before)
  assert.equal(writes, 1)

  const uncertain = createAcademicStateStore(stateRoot('provenance-pending'))
  const pendingArgs = { ...args, requestKey: 'provenance-pending', ref: { type: 'doc', id: 'provenance-pending-doc', rev: 0 } }
  const broken = factory('provenance-pending', { getExecutionContext: () => expected, store: { ...uncertain,
    saveReceipt: async (key, value) => {
      if (value.status === 'done') throw new Error('injected receipt failure after commit')
      return uncertain.saveReceipt(key, value)
    } } })
  assert.equal((await broken.execute('academic_save_document', pendingArgs)).isError, true)
  const pending = await uncertain.getReceipt(pendingArgs.requestKey)
  assert.equal(pending.status, 'pending')
  assert.deepEqual(pending.executionContext, expected)
  const recreated = factory('provenance-pending', { services: { saveDoc: async () => { throw new Error('must not replay pending commit') } } })
  assert.equal((await recreated.execute('academic_save_document', pendingArgs)).isError, true)
  assert.deepEqual(await uncertain.getReceipt(pendingArgs.requestKey), pending)
  assert.equal((await readDoc(pendingArgs.ref.id)).text, 'One domain commit.')
})

test('C02/F02/B01 workflow checkpoints pass explicit child context and preserve actual resume ownership across restart', async () => {
  const contexts = new Map(), calls = []
  const origin = { taskRunId: 'create-run', sessionId: 'origin-session', requestId: 'create-request', sdkEntryId: 'create-entry' }
  let hostContext = origin
  const make = () => {
    let runner
    runner = factory('provenance-workflow', { getExecutionContext: (id) => contexts.get(id) ?? hostContext,
      executeApproved: async (name, args, signal, context) => {
        calls.push({ name, args: structuredClone(args), context: structuredClone(context) })
        contexts.set(context.toolCallId, context)
        return runner.tools.find((tool) => tool.name === name).execute(context.toolCallId, args, signal)
      } })
    return runner
  }
  let runner = make()
  const call = (id, name, args) => runner.tools.find((tool) => tool.name === name).execute(id, args)
  let workflow = good(await call('create-call', 'academic_workflow_create', { requestKey: 'provenance-workflow', title: 'Explicit provenance', steps: [
    { id: 'first/step', tool: 'academic_save_document', args: { ref: { type: 'doc', id: 'provenance-first', rev: 0 }, value: { text: 'First.' } } },
    { id: 'second:step', tool: 'academic_save_document', args: { ref: { type: 'doc', id: 'provenance-second', rev: 0 }, value: { text: 'Second.' } } }
  ] })).workflow
  const creationContext = { ...origin, toolCallId: 'create-call' }
  assert.deepEqual(workflow.executionContext, creationContext)
  hostContext = { taskRunId: 'first-resume-run', sessionId: 'origin-session', requestId: 'first-resume-request', sdkEntryId: 'first-resume-entry' }
  workflow = good(await call('resume/first:call', 'academic_workflow_resume', { id: workflow.id, revision: workflow.revision, maxSteps: 1,
    executionContext: { toolCallId: 'model-forged', taskRunId: 'model-forged' } })).workflow
  assert.equal(workflow.status, 'paused')
  const firstContext = { ...hostContext, toolCallId: `academic:resume%2Ffirst%3Acall:${workflow.id}:first%2Fstep`, parentToolCallId: 'resume/first:call' }
  assert.deepEqual(calls[0].context, firstContext)
  assert.deepEqual(workflow.steps[0].executionContext, firstContext)
  assert.equal(Object.hasOwn(calls[0].args, 'executionContext'), false)
  const store = createAcademicStateStore(stateRoot('provenance-workflow'))
  assert.deepEqual((await store.getReceipt(`${workflow.id}:first/step`)).executionContext, firstContext)
  assert.deepEqual((await store.getWorkflow(workflow.id)).steps[0].executionContext, firstContext)

  runner = make()
  hostContext = { taskRunId: 'second-resume-run', sessionId: 'origin-session', requestId: 'second-resume-request', sdkEntryId: 'second-resume-entry' }
  workflow = good(await call('resume:second', 'academic_workflow_resume', { id: workflow.id, revision: workflow.revision })).workflow
  assert.equal(workflow.status, 'done')
  const secondContext = { ...hostContext, toolCallId: `academic:resume%3Asecond:${workflow.id}:second%3Astep`, parentToolCallId: 'resume:second' }
  assert.deepEqual(workflow.executionContext, creationContext)
  assert.deepEqual(workflow.steps.map((step) => step.executionContext), [firstContext, secondContext])
  assert.deepEqual((await store.getReceipt(`${workflow.id}:second:step`)).executionContext, secondContext)
  assert.deepEqual((await store.getReceipt(`${workflow.id}:first/step`)).executionContext, firstContext)
  const before = JSON.stringify(await store.getWorkflow(workflow.id))
  good(await call('later-repeat', 'academic_workflow_resume', { id: workflow.id, revision: workflow.revision }))
  assert.equal(calls.length, 2, 'completed steps are never dispatched again')
  assert.equal(JSON.stringify(await store.getWorkflow(workflow.id)), before)
})

test('C02/F02/B01 absent host ownership stays absent; interrupted child context survives recovery without replay', async () => {
  const store = createAcademicStateStore(stateRoot('provenance-missing'))
  const calls = []
  const deps = { store, allowedTools: new Set(['academic_read']), executeApproved: async (...args) => {
    calls.push(args)
    return { content: [{ type: 'text', text: 'read' }] }
  } }
  let workflow = await createAcademicWorkflow({ requestKey: 'provenance-missing', title: 'No inferred ownership', steps: [
    { id: 'read', tool: 'academic_read', args: { ref: { type: 'doc', id: 'fixture', rev: 1 } }, executionContext: { toolCallId: 'model-forged', taskRunId: 'model-forged' } }
  ] }, deps)
  assert.equal(workflow.executionContext, undefined)
  assert.equal(workflow.steps[0].executionContext, undefined, 'plan metadata cannot supply execution ownership')
  workflow = await runAcademicWorkflow({ id: workflow.id, revision: workflow.revision }, deps)
  const context = { toolCallId: `academic:${workflow.id}:read` }
  assert.deepEqual(calls[0][3], context)
  assert.deepEqual(workflow.steps[0].executionContext, context)
  assert.equal(workflow.executionContext, undefined)

  workflow.status = 'running'; workflow.steps[0].status = 'running'
  await store.saveWorkflow(workflow)
  const interrupted = await runAcademicWorkflow({ id: workflow.id, revision: workflow.revision, executionContext: { toolCallId: 'new-resume' } }, deps)
  assert.equal(interrupted.status, 'paused')
  assert.match(interrupted.error, /不自动重放/)
  assert.deepEqual(interrupted.steps[0].executionContext, context)
  assert.equal(calls.length, 1)
})
