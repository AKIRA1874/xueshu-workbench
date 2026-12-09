import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installFakeModel } from './helpers/fakeModel.mjs'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'academic-session-'))
process.env.XUESHU_DATA_ROOT = path.join(root, 'data')
process.env.XUESHU_DATA_DIR = path.join(root, 'data')
const workspace = path.join(root, 'workspace')
await fs.mkdir(workspace, { recursive: true })
const fake = await installFakeModel()
const { DEFAULT_CONFIG } = await import('../src/main/config.ts')
const { ChatSession } = await import('../src/engine/session.ts')
const { createAcademicTaskTools } = await import('../src/main/academicTaskTools.ts')
const { createAcademicStateStore, createAcademicWorkflow, runAcademicWorkflow } = await import('../src/main/academicWorkflow.ts')
const { readDoc } = await import('../src/main/translateDocs.ts')
const { listSnippets } = await import('../src/main/snippets.ts')
const { createPiSessionStore } = await import('../src/main/piSessionStore.ts')
const { getTask } = await import('../src/main/taskRuns.ts')
const { listRequestReceipts } = await import('../src/pi/requestReceipts.ts')
const { installWriteGuard } = await import('../src/main/writeGuard.ts')
installWriteGuard()
const sessions = []
after(async () => {
  for (const session of sessions) await session.dispose()
  await fs.rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 25 })
})
const cfg = { ...DEFAULT_CONFIG, permission: 'full', workspace: { defaultRoot: workspace, roots: [workspace] }, runtime: { ...DEFAULT_CONFIG.runtime, telemetry: false } }
const body = (result) => { assert.notEqual(result.isError, true, result.content[0]?.text); return result.structuredContent }
function open(name, onConfirm, handle) {
  const store = createAcademicStateStore(path.join(root, 'data', 'academic', name))
  let session
  const tools = createAcademicTaskTools({ cfg: cfg.llm, workingDirectory: workspace, store,
    chooseExport: async ({ defaultPath }) => defaultPath,
    services: { translateSegments: async (_cfg, req) => req.segments.map(() => '会话统一审批后保存的译文。') },
    getExecutionContext: (id) => session.getExecutionContext(id),
    executeApproved: async (name, args, signal, context) => session.executeApprovedTool(name, args, signal, context) })
  const events = []
  session = new ChatSession(cfg, {
    onDelta() {}, onToolStart() {}, onToolEnd() {}, onDone() {}, onConfirm,
    onRun: (event) => events.push(event)
  }, () => undefined, [], undefined, handle?.manifest.sid ?? `academic-${name}`, tools, '', '', handle ? {
    sessionManager: handle.manager, withWriter: (operation) => handle.withWriter(operation), close: () => handle.close()
  } : undefined)
  sessions.push(session)
  return { session, store, tools, events }
}

test('D01/D02 real ChatSession approved executor validates and commits native domain tools; workflow children cannot skip approval', async () => {
  const approvals = []
  const h = open('approved', async (request) => { approvals.push(structuredClone(request)); return true })
  const allowedTools = new Set(h.tools.map((tool) => tool.name))
  const deps = { store: h.store, allowedTools, executeApproved: (name, args, signal) => h.session.executeApprovedTool(name, args, signal) }
  const run = await createAcademicWorkflow({ requestKey: 'real-session-workflow', title: '真实会话审批闭环', steps: [
    { id: 'create', tool: 'academic_save_document', args: { ref: { type: 'doc', id: 'approved-real-doc', rev: 0 }, value: { name: '审批译文', text: 'Approved source.', out: [] } } },
    { id: 'translate', tool: 'academic_translate', refFrom: 'create', args: { target: '中文' } },
    { id: 'read', tool: 'academic_read', refFrom: 'translate', args: {} },
    { id: 'export', tool: 'academic_export', refFrom: 'translate', args: { format: 'docx', expected: { includes: ['会话统一审批后保存的译文。'] } } }
  ] }, deps)
  const done = await runAcademicWorkflow({ id: run.id, revision: run.revision }, deps)
  assert.equal(done.status, 'done', done.error)
  assert.deepEqual(approvals.map((request) => request.name), ['academic_save_document', 'academic_translate', 'academic_export'])
  assert.equal((await readDoc('approved-real-doc')).out[0], '会话统一审批后保存的译文。')
  assert.ok(done.refs.some((ref) => ref.type === 'artifact'))
  assert.equal(fake.requests.length, 0, 'No model credentials/network are used')
  const readResult = await h.session.executeApprovedTool('academic_list', { type: 'doc' })
  assert.ok(body(readResult).items.some((entry) => entry.ref.id === 'approved-real-doc'))
  const invalid = await h.session.executeApprovedTool('academic_save_document', { requestKey: 'invalid' })
  assert.equal(invalid.isError, true)
})

test('D01/D02 real ChatSession denial and disabled tools leave domain storage untouched and fail workflow', async () => {
  const h = open('denied', async () => false)
  const args = { requestKey: 'session-denied', ref: { type: 'snippet', id: 'session-denied-snippet', rev: 0 }, value: { text: 'must never be saved' } }
  const result = await h.session.executeApprovedTool('academic_save_snippet', args)
  assert.equal(result.isError, true)
  assert.equal((await listSnippets()).some((item) => item.id === args.ref.id), false)
  const deps = { store: h.store, allowedTools: new Set(h.tools.map((tool) => tool.name)), executeApproved: (name, args, signal) => h.session.executeApprovedTool(name, args, signal) }
  const run = await createAcademicWorkflow({ requestKey: 'denied-workflow', title: '拒绝审批', steps: [{ id: 'no', tool: 'academic_save_snippet', args }] }, deps)
  const failed = await runAcademicWorkflow({ id: run.id, revision: run.revision }, deps)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.refs.length, 0)
  h.session.setToolEnabled('academic_list', false)
  assert.equal((await h.session.executeApprovedTool('academic_list', { type: 'doc' })).isError, true)
})

test('D01 real ChatSession holds approved argument snapshot despite caller mutation while awaiting approval', async () => {
  let release, entered
  const gate = new Promise((resolve) => { release = resolve })
  const started = new Promise((resolve) => { entered = resolve })
  const h = open('snapshot', async (request) => { assert.equal(request.args.value.text, '用户批准的内容'); entered(); await gate; return true })
  const args = { requestKey: 'session-snapshot', ref: { type: 'snippet', id: 'session-snapshot-snippet', rev: 0 }, value: { text: '用户批准的内容' } }
  const execution = h.session.executeApprovedTool('academic_save_snippet', args)
  await started
  args.value.text = '审批后被替换的内容'
  release()
  body(await execution)
  assert.equal((await listSnippets()).find((item) => item.id === args.ref.id).text, '用户批准的内容')
})

test('C02/F02/B01 real SDK, persisted TaskRun and domain receipts share exact provenance across restart without duplicate commits', async () => {
  fake.requests = []; fake.queue = []; fake.responder = null
  const sdkStore = createPiSessionStore({ dataDir: path.join(root, 'data') })
  const sid = 'academic-sdk-provenance'
  const handle = await sdkStore.create(sid, workspace)
  const approvals = []
  const approve = async (request) => { approvals.push(structuredClone(request)); return true }
  let h = open('sdk-provenance', approve, handle)
  await h.session.ready()
  h.session.high.settingsManager.applyOverrides({ compaction: { enabled: false }, retry: { enabled: false } })
  const plan = { requestKey: 'sdk-provenance-plan', title: 'SDK provenance integration', steps: [
    { id: 'first', tool: 'academic_save_document', args: { ref: { type: 'doc', id: 'sdk-provenance-first', rev: 0 }, value: { text: 'First durable SDK domain write.' } } },
    { id: 'second', tool: 'academic_save_document', args: { ref: { type: 'doc', id: 'sdk-provenance-second', rev: 0 }, value: { text: 'Second durable SDK domain write.' } } }
  ] }
  const reply = (id, name, args) => [{ toolCalls: [{ id, name, args }] }, { text: 'Fixture complete.' }]
  fake.queue = reply('sdk-create-plan', 'academic_workflow_create', plan)
  await h.session.prompt('Create the isolated two-step academic plan.')
  const creation = await h.store.getReceipt(plan.requestKey)
  assert.equal(creation.status, 'done')
  let workflow = creation.result.structuredContent.workflow
  const createRunId = h.session.currentRun.id
  const findAssistant = (session, callId) => session.historyManager.getEntries().find((entry) => entry.type === 'message' &&
    entry.message.role === 'assistant' && entry.message.content.some((part) => part.type === 'toolCall' && part.id === callId))
  const createEntry = findAssistant(h.session, 'sdk-create-plan')
  assert.ok(createEntry)
  assert.deepEqual(creation.executionContext, { toolCallId: 'sdk-create-plan', taskRunId: createRunId, sessionId: sid,
    requestId: creation.executionContext.requestId, sdkEntryId: createEntry.id })
  assert.ok(creation.executionContext.requestId, 'request association must come from the actual request stream')
  assert.deepEqual(workflow.executionContext, creation.executionContext)

  fake.queue = reply('sdk-resume-first', 'academic_workflow_resume', { id: workflow.id, revision: workflow.revision, maxSteps: 1 })
  await h.session.prompt('Execute only the first step and checkpoint.')
  workflow = await h.store.getWorkflow(workflow.id)
  assert.equal(workflow.status, 'paused')
  const firstRunId = h.session.currentRun.id
  const firstEntry = findAssistant(h.session, 'sdk-resume-first')
  const firstReceipt = await h.store.getReceipt(`${workflow.id}:first`)
  assert.equal(firstReceipt.status, 'done')
  const firstContext = firstReceipt.executionContext
  assert.deepEqual(firstContext, { toolCallId: `academic:sdk-resume-first:${workflow.id}:first`, parentToolCallId: 'sdk-resume-first',
    taskRunId: firstRunId, sessionId: sid, requestId: firstContext.requestId, sdkEntryId: firstEntry.id })
  assert.deepEqual(workflow.steps[0].executionContext, firstContext)
  const firstRequests = await listRequestReceipts({ root: path.join(root, 'data'), sessionId: sid, taskRunId: firstRunId })
  assert.ok(firstRequests.some((request) => request.requestId === firstContext.requestId && request.status === 'settled'))
  assert.notEqual(firstContext.requestId, creation.executionContext.requestId)
  const firstTask = await getTask(firstRunId)
  assert.equal(firstTask.sessionId, sid)
  assert.equal(firstTask.status, 'done')
  assert.ok(firstTask.steps.some((step) => step.toolCallId === 'sdk-resume-first' && step.status === 'done'))
  assert.ok(firstTask.documentRefs.some((ref) => ref.id === 'sdk-provenance-first' && ref.role === 'artifact'))
  const firstDomain = await readDoc('sdk-provenance-first')
  const firstBytes = JSON.stringify(firstReceipt)
  assert.equal(approvals.filter((request) => request.name === 'academic_save_document').length, 1)
  await h.session.dispose()

  h = open('sdk-provenance', approve, await sdkStore.open(sid))
  await h.session.ready()
  h.session.high.settingsManager.applyOverrides({ compaction: { enabled: false }, retry: { enabled: false } })
  const diskEntry = findAssistant(h.session, 'sdk-resume-first')
  assert.equal(diskEntry.id, firstContext.sdkEntryId, 'SDK entry IDs survive a real session-manager disk reopen')
  fake.queue = reply('sdk-resume-second', 'academic_workflow_resume', { id: workflow.id, revision: workflow.revision })
  await h.session.prompt('Resume the checkpointed second step after restart.')
  workflow = await h.store.getWorkflow(workflow.id)
  assert.equal(workflow.status, 'done')
  const secondRunId = h.session.currentRun.id
  const secondEntry = findAssistant(h.session, 'sdk-resume-second')
  const secondReceipt = await h.store.getReceipt(`${workflow.id}:second`)
  const secondContext = secondReceipt.executionContext
  assert.deepEqual(secondContext, { toolCallId: `academic:sdk-resume-second:${workflow.id}:second`, parentToolCallId: 'sdk-resume-second',
    taskRunId: secondRunId, sessionId: sid, requestId: secondContext.requestId, sdkEntryId: secondEntry.id })
  assert.notEqual(secondRunId, firstRunId)
  assert.notEqual(secondContext.requestId, firstContext.requestId)
  assert.notEqual(secondContext.sdkEntryId, firstContext.sdkEntryId)
  const secondRequests = await listRequestReceipts({ root: path.join(root, 'data'), sessionId: sid, taskRunId: secondRunId })
  assert.ok(secondRequests.some((request) => request.requestId === secondContext.requestId && request.status === 'settled'))
  const secondTask = await getTask(secondRunId)
  assert.ok(secondTask.documentRefs.some((ref) => ref.id === 'sdk-provenance-second' && ref.role === 'artifact'))
  assert.deepEqual(workflow.executionContext, creation.executionContext)
  assert.deepEqual(workflow.steps.map((step) => step.executionContext), [firstContext, secondContext])
  assert.equal(JSON.stringify(await h.store.getReceipt(`${workflow.id}:first`)), firstBytes)
  assert.equal((await readDoc('sdk-provenance-first')).rev, firstDomain.rev)

  const completed = JSON.stringify(workflow)
  fake.queue = reply('sdk-resume-repeat', 'academic_workflow_resume', { id: workflow.id, revision: workflow.revision })
  await h.session.prompt('Repeat the already completed resume without another domain commit.')
  assert.equal(JSON.stringify(await h.store.getWorkflow(workflow.id)), completed)
  assert.equal(approvals.filter((request) => request.name === 'academic_save_document').length, 2)
  // A separate retry of the original operation also returns its first receipt without changing its owner.
  body(await h.session.executeApprovedTool('academic_save_document', { ...plan.steps[0].args, requestKey: `${workflow.id}:first` }))
  assert.equal(JSON.stringify(await h.store.getReceipt(`${workflow.id}:first`)), firstBytes)
  assert.equal((await readDoc('sdk-provenance-first')).rev, firstDomain.rev)
  const receiptsDir = path.join(root, 'data', 'academic', 'sdk-provenance', 'receipts')
  assert.equal((await fs.readdir(receiptsDir)).filter((name) => name.endsWith('.json')).length, 3, 'one plan receipt plus exactly two domain receipts')
  assert.equal(fake.requests.length, 8, 'only scripted replacement model calls, no real providers')
})
