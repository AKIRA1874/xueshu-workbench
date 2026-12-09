import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { createHash } from 'node:crypto'
import ts from 'typescript'
import { installFakeModel, seenText, until, FAKE_MODEL } from './helpers/fakeModel.mjs'

// Import the real services only after the loader has isolated Electron paths and
// replaced the provider runtime. No main-module bootstrap or IPC registrar runs.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-task-host-composition-'))
const data = path.join(root, 'data')
process.env.XUESHU_DATA_ROOT = data
process.env.XUESHU_DATA_DIR = data
const fake = await installFakeModel()
const { DEFAULT_CONFIG, dataDir, chatRef, llmFor } = await import('../src/main/config.ts')
const { ChatSession } = await import('../src/engine/session.ts')
const { SessionLifecycle } = await import('../src/main/sessionLifecycle.ts')
const { createTaskResources } = await import('../src/main/taskResources.ts')
const { createPiTaskResourceLoader } = await import('../src/main/piTaskResources.ts')
const { createPiSessionStore } = await import('../src/main/piSessionStore.ts')
const { createAcademicTaskTools } = await import('../src/main/academicTaskTools.ts')
const { createAcademicStateStore } = await import('../src/main/academicWorkflow.ts')
const { readDoc } = await import('../src/main/translateDocs.ts')
const { newPaperDoc, readPaper } = await import('../src/main/paper.ts')
const { writeSession, readSession, readSessionDraft } = await import('../src/main/store.ts')
const { assertManagedWritable } = await import('../src/main/paths.ts')
const { withPresetMcpServers } = await import('../src/pi/mcpPresets.ts')
const { createMcpResourceTools } = await import('../src/pi/mcpResourceTools.ts')
const { createTaskRun, transitionTaskRun } = await import('../src/shared/taskRun.ts')
const { emptyTaskBudget, budgetTokens } = await import('../src/pi/taskBudget.ts')
const { beginRequest, settleRequest, listRequestReceipts } = await import('../src/pi/requestReceipts.ts')
const { taskStore, getTask } = await import('../src/main/taskRuns.ts')
const { uiConsistentWith } = await import('../src/shared/transcriptUi.ts')
after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
assert.equal(path.resolve(dataDir()), path.resolve(data))

const source = await fs.readFile(new URL('../src/main/index.ts', import.meta.url), 'utf8')
const ast = ts.createSourceFile('main/index.ts', source, ts.ScriptTarget.Latest, true)
const names = [
  'readProjectRules', 'taskResourcesFor', 'buildSession', 'rebuildSession',
  'refreshTaskTools', 'taskToolsChanged', 'expandTaskInput', 'sessionConfig', 'applyConfigChange',
  'flushPendingConfig', 'confirmTool', 'cancelConfirms', 'sessionOwner',
  'persistTranscript', 'writeActive', 'activateSession'
]
const declarations = new Map(ast.statements.filter(ts.isFunctionDeclaration).map((node) => [node.name?.text, node]))
for (const name of names) assert.ok(declarations.has(name), `actual main function ${name} must exist`)
const ruleDeclaration = ast.statements.find((node) => ts.isVariableStatement(node) &&
  node.declarationList.declarations.some((declaration) => declaration.name.getText(ast) === 'RULE_FILES'))
assert.ok(ruleDeclaration, 'extract the actual project-rule filenames as well')
const compiled = ts.transpileModule([
  ruleDeclaration.getText(ast), ...names.map((name) => declarations.get(name).getText(ast))
].join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText

const text = (result) => result.content.map((block) => block.text ?? '').join('\n')
const good = (result) => { assert.notEqual(result.isError, true, text(result)); return result.structuredContent }
const failed = (result) => { assert.equal(result.isError, true, text(result)); assert.deepEqual(result.structuredContent?.refs ?? [], []) }
const put = async (file, content) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, content) }
const skill = (name, body, description = `Description ${name}`) => `---\nname: ${name}\ndescription: ${description}\n---\n${body}`

async function host(name, existingWorkspace) {
  const workspace = existingWorkspace ?? path.join(root, name, 'workspace')
  const appData = path.join(root, name, 'appdata')
  await fs.mkdir(workspace, { recursive: true })
  const cfg = { ...structuredClone(DEFAULT_CONFIG), permission: 'full', providers: [],
    llm: { ...DEFAULT_CONFIG.llm, model: FAKE_MODEL.id, apiKey: 'isolated-fake-key', baseUrl: FAKE_MODEL.baseUrl },
    workspace: { defaultRoot: workspace, roots: [workspace] },
    runtime: { ...DEFAULT_CONFIG.runtime, telemetry: false, tokenBudget: 100000, maxTurns: 20 } }
  const approvals = [], dialogs = [], events = [], logs = [], connections = []
  const state = {
    path, fs, createHash, structuredClone, setTimeout, clearTimeout, Promise,
    ChatSession, createTaskResources, createPiTaskResourceLoader, createPiSessionStore, createAcademicTaskTools, createAcademicStateStore,
    dataDir, chatRef, llmFor, assertManagedWritable, withPresetMcpServers, createMcpResourceTools,
    writeSession, readSession, readSessionDraft, uiConsistentWith,
    cfg, loadConfig: async () => state.cfg,
    app: { getPath: (key) => { assert.equal(key, 'appData'); return appData } },
    mainWindow: { isDestroyed: () => false },
    dialog: {
      showSaveDialog: async (_window, options) => {
        dialogs.push(structuredClone(options))
        return state.selectExport(options)
      },
      showMessageBox: async () => assert.fail('no extension trust dialog is expected')
    },
    mcpManager: { status: () => [], ensure: async (servers) => { connections.push(structuredClone(servers)); return [] } },
    log: (line) => logs.push(line),
    send: (channel, payload) => {
      events.push({ channel, payload: structuredClone(payload) })
      if (channel === 'agent:confirm') {
        const allow = state.allow(payload.name, payload.args)
        approvals.push({ ...structuredClone(payload), allow })
        // Exercise the real confirmTool promise and its timer cleanup.
        if (state.autoConfirm) queueMicrotask(() => state.pendingConfirms.get(payload.id)?.resolve(allow))
      }
    },
    autoConfirm: true,
    allow: () => true,
    selectExport: () => ({ canceled: true }),
    taskResourceServices: new Map(), taskToolsDirty: false,
    sessionOwners: new Map(), persistChain: Promise.resolve(), pendingConfirms: new Map(),
    session: null, activeId: name, activeModelRef: null, activeBusy: false,
    activeTurnRevision: 0, activeWorkspaceDir: workspace, activeTitle: `Title ${name}`,
    activeCreatedAt: Date.now(), activeLastMessageAt: 0, activeMessageCount: 0,
    activeRev: 0, activeProjectId: `project-${name}`, activePinned: false, activeUi: []
  }
  vm.createContext(state)
  vm.runInContext(compiled, state, { filename: 'actual-main-task-host.js' })
  state.lifecycle = new SessionLifecycle((...args) => state.rebuildSession(...args))
  const open = async (history) => {
    state.session = await state.buildSession(state.cfg, history, state.activeId)
    assert.ok(state.session instanceof ChatSession, 'the actual main factory must construct the real ChatSession')
    return state.session
  }
  const flush = async () => { await state.session?.waitForIdle(); await state.persistChain }
  const promptTool = async (name, args) => {
    fake.queue = [{ toolCalls: [{ name, args }] }, { text: 'Isolated host tool round complete.' }]
    await state.session.prompt(`Execute host fixture ${name}`)
    await flush()
    const result = state.session.messages.findLast((message) => message.role === 'toolResult' && message.toolName === name)
    assert.ok(result, `${name} must execute through the real model/tool loop`)
    return result
  }
  return { state, workspace, appData, approvals, dialogs, events, logs, connections, open, flush, promptTool }
}

test('C01 actual buildSession injects resource tools and skill advertisements beyond 6000 project-rule characters; bodies load only on request', async () => {
  const h = await host('host-resources')
  for (const [index, name] of ['AGENTS.md', 'CLAUDE.md', 'DOUBAO.md'].entries()) {
    await put(path.join(h.workspace, name), `PROJECT_RULE_${index}\n${'r'.repeat(2900)}`)
  }
  const body = 'HOST_SELECTED_SKILL_BODY_39c89'
  const userBody = 'HOST_UNSELECTED_USER_BODY_282d0'
  await put(path.join(h.workspace, '.agents', 'skills', 'host-review', 'SKILL.md'), skill('host-review', body, 'Host review metadata'))
  await put(path.join(h.appData, '黑猫', 'task-resources', 'skills', 'user-review', 'SKILL.md'), skill('user-review', userBody, 'User review metadata'))
  const s = await h.open()
  assert.ok((await h.state.readProjectRules([h.workspace])).length > 6000)
  fake.requests = []; fake.queue = [{ text: 'Metadata inspected.' }]
  await s.prompt('Inspect available host capabilities without loading a skill')
  await h.flush()
  assert.match(seenText(fake.requests[0]), /PROJECT_RULE_0/)
  assert.match(seenText(fake.requests[0]), /host-review[\s\S]*Host review metadata/)
  assert.match(seenText(fake.requests[0]), /user-review[\s\S]*User review metadata/)
  assert.doesNotMatch(seenText(fake.requests[0]), /HOST_SELECTED_SKILL_BODY|HOST_UNSELECTED_USER_BODY/)
  assert.equal((seenText(fake.requests[0]).match(/<available_skills>/g) ?? []).length, 1, 'one official skill advertisement, no legacy duplicate')
  assert.doesNotMatch(seenText(fake.requests[0]), /可按需加载的技能（仅元信息/)
  const start = fake.requests.length
  await h.promptTool('load_skill', { name: 'host-review' })
  assert.doesNotMatch(seenText(fake.requests[start]), /HOST_SELECTED_SKILL_BODY/)
  assert.match(seenText(fake.requests[start + 1]), new RegExp(body))
  assert.doesNotMatch(seenText(fake.requests[start + 1]), new RegExp(userBody))
  assert.ok(h.connections.length > 0, 'the actual factory must assemble MCP connections through the injected manager')
  const native = '/skill:host-review examine carefully'
  assert.equal(await h.state.expandTaskInput(native), native, 'main must not expand SDK native skills a second time')
  fake.queue = [{ text: 'Native SDK skill expanded once.' }]
  await s.prompt(await h.state.expandTaskInput(native))
  await h.flush()
  assert.match(seenText(fake.requests.at(-1)), new RegExp(body))
})

test('C01 actual refreshTaskTools rebuilds the real session after resource reload, defers while busy and preserves runtime/history', async () => {
  const h = await host('host-refresh')
  const before = await h.open()
  before.setToolEnabled('academic_save_document', false)
  fake.queue = [{ text: 'History retained across resource refresh.' }]
  await before.prompt('Before refreshing resources')
  await h.flush()
  const history = structuredClone(before.messages)
  const resources = await h.state.taskResourcesFor(h.state.cfg, [h.workspace])
  assert.equal(await h.state.taskResourcesFor(h.state.cfg, [h.workspace]), resources, 'host must reuse the resource service for these roots')
  await put(path.join(h.workspace, '.agents', 'skills', 'fresh-review', 'SKILL.md'), skill('fresh-review', 'FRESH_HOST_BODY', 'Fresh host metadata'))
  await resources.reload()
  h.state.activeBusy = true
  await h.state.taskToolsChanged()
  assert.equal(h.state.session, before)
  assert.equal(h.state.taskToolsDirty, true)
  h.state.activeBusy = false
  await h.state.refreshTaskTools()
  const after = h.state.session
  assert.ok(after instanceof ChatSession)
  assert.notEqual(after, before)
  assert.equal(h.state.taskToolsDirty, false)
  assert.deepEqual(after.messages.filter((message) => message.role !== 'system'), history.filter((message) => message.role !== 'system'))
  assert.ok(after.captureRuntimeState().disabledTools.includes('academic_save_document'))
  fake.requests = []; fake.queue = [{ text: 'Fresh advertisement observed.' }]
  await after.prompt('After refreshing resources')
  await h.flush()
  assert.match(seenText(fake.requests[0]), /fresh-review[\s\S]*Fresh host metadata/)
  assert.doesNotMatch(seenText(fake.requests[0]), /FRESH_HOST_BODY/)
  assert.match(text(await after.executeApprovedTool('load_skill', { name: 'fresh-review' })), /FRESH_HOST_BODY/)
})

test('Pi main rebuilds preserve session model/thinking on resource and permission changes; explicit defaults override them', async () => {
  const originalModel = fake.model
  fake.model = { ...originalModel, reasoning: true }
  const savedModel = { ...fake.model, id: 'host-session-independent-model' }
  fake.models = [savedModel]
  const h = await host('host-pi-settings')
  const creationRef = { providerId: 'fake', modelId: 'host-creation-default' }
  h.state.cfg = { ...h.state.cfg, activeModel: creationRef,
    providers: [{ id: 'fake', name: 'Isolated settings models', enabled: true, baseUrl: FAKE_MODEL.baseUrl,
      apiKey: 'isolated-fake-key', apiFormat: 'openai', models: [creationRef.modelId, fake.model.id].map((id) => ({
        id, name: id, enabled: true, kind: 'chat', reasoning: true, contextWindow: 32768, maxOutput: 4096
      })) }], defaults: { ...h.state.cfg.defaults, chat: creationRef } }
  try {
    const first = await h.open()
    await first.setModel(savedModel)
    await first.setThinking('high')
    await first.setSection('settings.contract', 'HOST_SETTINGS_CONTRACT')
    first.setToolEnabled('academic_save_document', false)
    fake.queue = [{ text: 'Settings history retained.' }]
    await first.prompt('Before settings rebuild')
    await h.flush()
    const sdkId = first.inspect().sdkSessionId
    const resources = await h.state.taskResourcesFor(h.state.cfg, [h.workspace])
    await resources.reload()
    await h.state.taskToolsChanged()
    assert.notEqual(h.state.session, first)
    assert.equal(h.state.session.inspect().sdkSessionId, sdkId)
    assert.equal(h.state.session.high.sdk.model.id, savedModel.id)
    assert.equal(h.state.session.inspect().thinkingLevel, 'high')
    const beforePermission = h.state.session, prev = h.state.cfg
    h.state.cfg = { ...prev, permission: 'plan' }
    await h.state.applyConfigChange(prev, h.state.cfg)
    assert.notEqual(h.state.session, beforePermission)
    assert.equal(h.state.session.high.sdk.model.id, savedModel.id)
    assert.equal(h.state.session.inspect().thinkingLevel, 'high')
    assert.ok(h.state.session.captureRuntimeState().disabledTools.includes('academic_save_document'))
    fake.requests = []; fake.queue = [{ text: 'Saved settings used.' }]
    await h.state.session.prompt('Verify permission rebuild')
    await h.flush()
    assert.equal(fake.requests.at(-1).model.id, savedModel.id)
    assert.match(seenText(fake.requests.at(-1)), /HOST_SETTINGS_CONTRACT/)
    assert.match(seenText(fake.requests.at(-1)), /Before settings rebuild/)
    const beforeDefault = h.state.cfg
    const explicitRef = { providerId: 'fake', modelId: fake.model.id, thinking: 'low' }
    h.state.cfg = { ...beforeDefault, activeModel: explicitRef, defaults: { ...beforeDefault.defaults, chat: explicitRef } }
    await h.state.applyConfigChange(beforeDefault, h.state.cfg)
    assert.equal(h.state.session.high.sdk.model.id, fake.model.id)
    assert.equal(h.state.session.inspect().thinkingLevel, 'low')
    const pi = createPiSessionStore({ dataDir: data })
    const reopened = await pi.open(h.state.activeId)
    try {
      const context = reopened.manager.buildSessionContext()
      assert.equal(context.model.modelId, fake.model.id)
      assert.equal(context.thinkingLevel, 'low')
    } finally { reopened.close() }
  } finally {
    await h.state.session?.dispose()
    fake.model = originalModel
    fake.models = []
  }
})

test('D01 actual main factory composes native academic list/read/save and routes workflow children back through its own approved executor', async () => {
  const h = await host('host-academic')
  const s = await h.open()
  const saved = good(await s.executeApprovedTool('academic_save_document', {
    requestKey: 'host-native-save', ref: { type: 'doc', id: 'host-native-doc', rev: 0 }, value: { name: 'Host native document', text: 'Host source.' }
  }))
  assert.equal((await readDoc('host-native-doc')).text, 'Host source.')
  assert.ok(good(await s.executeApprovedTool('academic_list', { type: 'doc' })).items.some((item) => item.ref.id === 'host-native-doc'))
  assert.equal(good(await s.executeApprovedTool('academic_read', { ref: saved.refs[0] })).value.text, 'Host source.')
  const store = createAcademicStateStore(path.join(data, 'academic', h.state.activeId))
  for (const denied of [false, true]) {
    const key = denied ? 'host-workflow-denied' : 'host-workflow-approved'
    const documentId = `${key}-doc`
    const plan = { requestKey: key, title: key, steps: [
      { id: 'save', tool: 'academic_save_document', args: { ref: { type: 'doc', id: documentId, rev: 0 }, value: { text: 'Workflow child source.' } } },
      { id: 'read', tool: 'academic_read', refFrom: 'save', args: {} }
    ] }
    const created = await h.promptTool('academic_workflow_create', plan)
    assert.notEqual(created.isError, true, text(created))
    const id = `academic-${createHash('sha256').update(key).digest('hex').slice(0, 32)}`
    let workflow = await store.getWorkflow(id)
    assert.equal(workflow.status, 'paused')
    const approvalStart = h.approvals.length
    h.state.allow = (name) => !(denied && name === 'academic_save_document')
    const resumed = await h.promptTool('academic_workflow_resume', { id, revision: workflow.revision })
    workflow = await store.getWorkflow(id)
    const childApprovals = h.approvals.slice(approvalStart).filter((item) => item.name === 'academic_save_document')
    assert.equal(childApprovals.length, 1, 'workflow child must cross the factory-bound real ChatSession approval hook')
    assert.equal(childApprovals[0].sessionId, h.state.activeId)
    assert.equal(childApprovals[0].allow, !denied)
    assert.equal(workflow.status, denied ? 'failed' : 'done')
    assert.equal(Boolean(resumed.isError), denied)
    if (denied) {
      assert.equal(await readDoc(documentId), null)
      assert.deepEqual(workflow.refs, [])
      assert.equal(workflow.steps[1].status, 'pending')
    } else {
      assert.equal((await readDoc(documentId)).text, 'Workflow child source.')
      assert.equal(workflow.steps[1].result.structuredContent.value.id, documentId)
      assert.equal(workflow.refs[0].type, 'doc')
    }
    h.state.allow = () => true
  }
})

test('D01 main chooseExport uses only the system dialog selection; denial, dialog cancel and signal cancellation create no artifact', async () => {
  const h = await host('host-exports')
  const s = await h.open()
  const paper = { ...newPaperDoc('Host export title'), id: 'host-export-paper', sections: [
    { id: 's', title: '正文', level: 1, status: 'draft', content: 'HOST_EXPORT_BODY_5527' }
  ] }
  const saved = good(await s.executeApprovedTool('academic_save_document', { requestKey: 'host-export-source', ref: { type: 'paper', id: paper.id, rev: 0 }, value: paper }))
  const args = { ref: saved.refs[0], format: 'md', expected: { includes: ['HOST_EXPORT_BODY_5527'] } }
  const selected = path.join(root, 'system-selected-exports', 'host-delivery.md')
  h.state.selectExport = () => ({ canceled: false, filePath: selected })
  const exported = good(await s.executeApprovedTool('academic_export', { ...args, requestKey: 'host-export-ok' }))
  assert.equal(exported.refs[0].id, selected)
  assert.match(await fs.readFile(selected, 'utf8'), /HOST_EXPORT_BODY_5527/)
  assert.match((await readPaper(paper.id)).sections[0].content, /HOST_EXPORT_BODY_5527/)
  assert.equal(h.dialogs[0].defaultPath, path.join(h.workspace, `academic-paper-${paper.id}.md`))
  assert.deepEqual(h.dialogs[0].filters, [{ name: 'Markdown 文档', extensions: ['md'] }])
  await assert.rejects(fs.stat(h.dialogs[0].defaultPath), { code: 'ENOENT' })
  const deniedPath = path.join(root, 'system-selected-exports', 'must-not-be-denied.md')
  h.state.selectExport = () => ({ canceled: false, filePath: deniedPath })
  h.state.allow = () => false
  const count = h.dialogs.length
  failed(await s.executeApprovedTool('academic_export', { ...args, requestKey: 'host-export-denied' }))
  assert.equal(h.dialogs.length, count, 'denied export must not even open the save dialog')
  await assert.rejects(fs.stat(deniedPath), { code: 'ENOENT' })
  h.state.allow = () => true
  h.state.selectExport = () => ({ canceled: true, filePath: deniedPath })
  failed(await s.executeApprovedTool('academic_export', { ...args, requestKey: 'host-export-dialog-cancelled' }))
  await assert.rejects(fs.stat(deniedPath), { code: 'ENOENT' })
  const controller = new AbortController()
  h.state.selectExport = () => { controller.abort(); return { canceled: false, filePath: deniedPath } }
  failed(await s.executeApprovedTool('academic_export', { ...args, requestKey: 'host-export-signal-cancelled' }, controller.signal))
  await assert.rejects(fs.stat(deniedPath), { code: 'ENOENT' })
})

test('actual onTranscript persists its captured sid/runtime to the real store after a page switch and activateSession reopens it', async () => {
  const h = await host('host-transcript')
  const s = await h.open()
  fake.queue = [{ text: 'FIRST_PERSISTED_HOST_REPLY' }]
  await s.prompt('FIRST_PERSISTED_HOST_REQUEST')
  await h.flush()
  s.setToolEnabled('academic_save_document', false)
  const originalId = h.state.activeId
  h.state.activeId = 'host-other-page'
  h.state.activeTitle = 'Different page title'
  h.state.activeProjectId = 'different-project'
  h.state.activeUi = []
  fake.queue = [{ text: 'LATE_ORIGINAL_HOST_REPLY' }]
  await s.prompt('LATE_ORIGINAL_HOST_REQUEST')
  await h.flush()
  const record = await readSession(originalId)
  assert.equal(record.id, originalId)
  assert.equal(record.title, 'Title host-transcript')
  assert.equal(record.projectId, 'project-host-transcript')
  assert.ok(record.rev > 0)
  assert.match(JSON.stringify(record.messages), /FIRST_PERSISTED_HOST_REPLY[\s\S]*LATE_ORIGINAL_HOST_REPLY/)
  assert.ok(record.runtimeState.disabledTools.includes('academic_save_document'))
  assert.equal(await readSession('host-other-page'), null, 'late transcript must not be written under the active page id')
  const deltas = h.events.filter(({ channel, payload }) => channel === 'agent:event' && payload.type === 'delta')
  assert.ok(deltas.length >= 2)
  assert.ok(deltas.every(({ payload }) => payload.sessionId === originalId))
  const reopened = await host('host-reopened', h.workspace)
  const restored = await reopened.state.activateSession(originalId)
  assert.equal(restored.title, record.title)
  assert.ok(reopened.state.session instanceof ChatSession)
  assert.deepEqual(reopened.state.session.messages.filter((message) => message.role !== 'system'), record.messages.filter((message) => message.role !== 'system'))
  assert.ok(reopened.state.session.captureRuntimeState().disabledTools.includes('academic_save_document'))
  fake.requests = []; fake.queue = [{ text: 'REOPENED_HOST_REPLY' }]
  await reopened.state.session.prompt('REOPENED_HOST_REQUEST')
  await reopened.flush()
  assert.match(seenText(fake.requests[0]), /FIRST_PERSISTED_HOST_REPLY[\s\S]*LATE_ORIGINAL_HOST_REPLY/)
  assert.match(JSON.stringify((await readSession(originalId)).messages), /REOPENED_HOST_REPLY/)
})

for (const entry of ['buildSession', 'activateSession']) for (const ledgerBeforeReceipt of [false, true]) {
  test(`B06/C03 actual ${entry} retains receipt budget high water over stale host state (${ledgerBeforeReceipt ? 'ledger-before-receipt' : 'pending-intent'})`, async () => {
    fake.requests = []; fake.queue = []; fake.responder = null
    const sid = `host-budget-${entry}-${ledgerBeforeReceipt}`
    const h = await host(sid)
    const pi = createPiSessionStore({ dataDir: data })
    const handle = await pi.create(sid, h.workspace)
    const run = { ...transitionTaskRun(createTaskRun({ sessionId: sid, title: sid, prompt: 'Interrupted receipt owner' }), 'running') }
    run.budget = emptyTaskBudget(run.id)
    await taskStore().save(run)
    await handle.withWriter((manager) => manager.appendMessage({ role: 'user', content: run.prompt, timestamp: run.createdAt }))
    handle.close()
    const receipt = await beginRequest({ sessionId: sid, taskRunId: run.id, model: fake.model.id, provider: fake.model.provider,
      purpose: 'conversation', inputEstimate: 500 })
    if (ledgerBeforeReceipt) {
      await settleRequest(receipt, { input: 37, output: 5, cacheRead: 7, cacheWrite: 3 })
      const { root: _root, ...pending } = receipt
      await fs.writeFile(path.join(receipt.root, 'pi', 'requests', `${receipt.requestId}.json`), JSON.stringify(pending))
    }
    await writeSession({ id: sid, title: sid, project: h.workspace, projectId: '', workspaceDir: h.workspace,
      pinned: false, archived: false, createdAt: run.createdAt, updatedAt: run.createdAt, lastMessageAt: run.createdAt,
      messageCount: 0, backend: 'pi-session-manager', messages: [], ui: [], runtimeState: { budget: emptyTaskBudget(run.id) } }, 0)
    h.state.cfg.runtime.maxTurns = 1
    try {
      if (entry === 'activateSession') await h.state.activateSession(sid)
      else await h.open()
      let budget = h.state.session.captureRuntimeState().budget
      const rows = await listRequestReceipts({ sessionId: sid, taskRunId: run.id })
      assert.equal(rows.length, 1)
      assert.equal(rows[0].status, 'settled')
      assert.equal(h.state.session.currentRun.id, run.id)
      assert.equal(budget.requests, 1, 'activation must retain recovered requests despite the old host runtime snapshot')
      assert.ok(budgetTokens(budget) >= (ledgerBeforeReceipt ? 52 : 500))
      const recovered = structuredClone(budget)
      assert.equal((await getTask(run.id)).budget.requests, 1)
      assert.equal(fake.requests.length, 0, 'factory recovery cannot replay the model')
      await h.state.activateSession(sid)
      budget = h.state.session.captureRuntimeState().budget
      assert.deepEqual(budget, recovered, 'repeated actual activation must not lose or double-count receipts')
      fake.queue = [{ text: 'MUST NOT DISPATCH OVER LIMIT' }]
      await h.state.session.continueRun()
      await h.flush()
      assert.equal(fake.requests.length, 0, 'recovered request limit is enforced before provider dispatch')
      // A new task has its own budget; the interrupted task must not charge it twice.
      fake.queue = [{ text: 'A fresh task is allowed exactly once.' }]
      await h.state.session.prompt('New user task after recovery')
      await h.flush()
      assert.equal(fake.requests.length, 1, JSON.stringify({ done: h.events.filter(({ payload }) => payload.type === 'done'), logs: h.logs.slice(-8) }))
      assert.notEqual(h.state.session.currentRun.id, run.id)
      assert.equal(h.state.session.captureRuntimeState().budget.requests, 1)
      assert.equal((await listRequestReceipts({ sessionId: sid, taskRunId: run.id })).length, 1)
    } finally { await h.state.session?.dispose() }
  })
}

for (const failure of ['construction', 'ready', 'event']) test(`A02 actual production factory ${failure} failure releases the SDK writer without legacy replay`, async () => {
  const h = await host(`host-factory-failure-${failure}`)
  fake.requests = []; fake.queue = [{ text: 'MUST-NOT-BE-DISPATCHED' }]
  const constructed = []
  class FaultSession extends ChatSession {
    constructor(...args) {
      if (failure === 'construction') throw new Error('fixture SDK construction failure')
      super(...args)
      constructed.push(this)
      this.faultCallbacks = args[1]
    }
    async ready() {
      if (failure === 'ready') throw new Error('fixture SDK ready failure')
      await super.ready()
      if (failure === 'event') this.faultCallbacks.onDelta('fixture event', { seq: 1 })
    }
  }
  h.state.ChatSession = FaultSession
  if (failure === 'event') h.state.send = () => { throw new Error('fixture SDK event failure') }
  await assert.rejects(h.open(), new RegExp(`fixture SDK ${failure === 'construction' ? 'construction' : failure} failure`))
  assert.ok(constructed.every((session) => session.isDisposing), 'the production factory must dispose rejected sessions without test cleanup')
  assert.equal(h.state.session, null)
  assert.equal(fake.requests.length, 0, 'a failed production factory cannot silently replay through a fallback engine')
  const pi = createPiSessionStore({ dataDir: data })
  const handle = await pi.open(h.state.activeId)
  assert.ok(handle)
  try {
    assert.equal(handle.manager.getEntries().filter((entry) => entry.type === 'message').length, 0)
    await handle.withWriter(async () => {})
  } finally { handle.close() }
})

for (const route of ['sdk', 'nested']) for (const change of ['disable', 'plan-config', 'cancel']) {
  test(`C06 production ${route} pending approval observes ${change} before any filesystem write`, async () => {
    const h = await host(`host-approval-${route}-${change}`), s = await h.open()
    h.state.autoConfirm = false
    // write_file requires approval in confirm mode; ordinary configuration saves use applyConfigChange.
    s.setPermission('confirm')
    h.state.cfg = { ...h.state.cfg, permission: 'confirm' }
    h.state.activeBusy = true
    const target = path.join(h.workspace, 'must-not-write.txt')
    const args = { path: target, content: 'UNAPPROVED_WRITE' }
    fake.requests = []; fake.queue = [{ toolCalls: [{ name: 'write_file', args }] }, { text: 'Denied operation handled.' }]
    const running = route === 'sdk' ? s.prompt('Wait for approval then enforce the current policy') : s.executeApprovedTool('write_file', args)
    let result
    try {
      await until(() => h.state.pendingConfirms.size === 1, { label: 'production pending approval' })
      if (change === 'disable') s.setToolEnabled('write_file', false)
      if (change === 'plan-config') {
        const prev = h.state.cfg
        h.state.cfg = { ...prev, permission: 'plan' }
        await h.state.applyConfigChange(prev, h.state.cfg)
        assert.equal(h.state.session, s, 'busy session is retained while the permission changes immediately')
      }
      if (change === 'cancel') h.state.cancelConfirms(h.state.activeId, 'isolated-test')
      else [...h.state.pendingConfirms.values()][0].resolve(true)
      result = await running
      await h.flush()
      await assert.rejects(fs.stat(target), { code: 'ENOENT' })
      const toolResult = route === 'sdk' ? s.messages.findLast((message) => message.role === 'toolResult' && message.toolName === 'write_file') : result
      assert.equal(toolResult.isError, true)
      assert.match(text(toolResult), change === 'disable' ? /停用/ : change === 'plan-config' ? /计划模式/ : /拒绝|取消/)
      assert.equal(h.approvals.length, 1, 'changed policy cannot reuse approval to retry the write')
    } finally {
      h.state.cancelConfirms(h.state.activeId, 'cleanup')
      await running.catch(() => undefined)
      await h.state.session?.dispose()
    }
  })
}

for (const route of ['sdk', 'nested']) test(`C06 production ${route} approval binds exact arguments and working directory despite global changes`, async () => {
  const h = await host(`host-approval-snapshot-${route}`), s = await h.open()
  h.state.autoConfirm = false
  s.setPermission('confirm')
  const next = path.join(root, `host-approval-snapshot-next-${route}`)
  await fs.mkdir(next, { recursive: true })
  const args = { path: 'reviewed.txt', content: 'REVIEWED_BYTES' }
  fake.queue = [{ toolCalls: [{ name: 'write_file', args }] }, { text: 'Reviewed operation completed.' }]
  const running = route === 'sdk' ? s.prompt('Execute exactly the reviewed relative write') : s.executeApprovedTool('write_file', args)
  try {
    await until(() => h.state.pendingConfirms.size === 1, { label: 'snapshot approval' })
    args.path = 'injected.txt'; args.content = 'INJECTED_BYTES'
    h.state.activeWorkspaceDir = next
    h.state.cfg = { ...h.state.cfg, workspace: { roots: [next], defaultRoot: next } }
    ;[...h.state.pendingConfirms.values()][0].resolve(true)
    const result = await running
    await h.flush()
    if (route === 'nested') assert.notEqual(result.isError, true, text(result))
    assert.equal(await fs.readFile(path.join(h.workspace, 'reviewed.txt'), 'utf8'), 'REVIEWED_BYTES')
    for (const file of [path.join(h.workspace, 'injected.txt'), path.join(next, 'reviewed.txt'), path.join(next, 'injected.txt')]) {
      await assert.rejects(fs.stat(file), { code: 'ENOENT' })
    }
    assert.deepEqual(h.approvals[0].args, { path: 'reviewed.txt', content: 'REVIEWED_BYTES' })
  } finally {
    h.state.cancelConfirms(h.state.activeId, 'cleanup')
    await running.catch(() => undefined)
    await s.dispose()
  }
})

test('E03 production workspace switch rebuilds rules and skills without leaking the previous project into the next request', async () => {
  const h = await host('host-rule-switch')
  const nextWorkspace = path.join(root, 'host-rule-switch-next', 'workspace')
  await fs.mkdir(nextWorkspace, { recursive: true })
  await put(path.join(h.workspace, 'AGENTS.md'), 'RULE_ONLY_FIRST_WORKSPACE_1386')
  await put(path.join(nextWorkspace, 'AGENTS.md'), 'RULE_ONLY_SECOND_WORKSPACE_4891')
  await put(path.join(h.workspace, '.agents', 'skills', 'first-only', 'SKILL.md'), skill('first-only', 'FIRST_PROJECT_SKILL_BODY', 'FIRST_PROJECT_SKILL_ADVERTISEMENT'))
  await put(path.join(nextWorkspace, '.agents', 'skills', 'second-only', 'SKILL.md'), skill('second-only', 'SECOND_PROJECT_SKILL_BODY', 'SECOND_PROJECT_SKILL_ADVERTISEMENT'))
  const first = await h.open()
  try {
    fake.requests = []; fake.queue = [{ text: 'First workspace ready.' }]
    await first.prompt('Inspect first workspace metadata')
    await h.flush()
    assert.match(seenText(fake.requests[0]), /RULE_ONLY_FIRST_WORKSPACE_1386/)
    assert.match(seenText(fake.requests[0]), /FIRST_PROJECT_SKILL_ADVERTISEMENT/)
    const previousConfig = h.state.cfg
    h.state.cfg = { ...previousConfig, project: nextWorkspace, workspace: { roots: [nextWorkspace], defaultRoot: nextWorkspace } }
    h.state.activeWorkspaceDir = nextWorkspace
    await h.state.applyConfigChange(previousConfig, h.state.cfg)
    assert.notEqual(h.state.session, first, 'workspace configuration must rebuild the actual factory')
    fake.requests = []; fake.queue = [{ text: 'Second workspace ready.' }]
    await h.state.session.prompt('Inspect second workspace metadata')
    await h.flush()
    const input = seenText(fake.requests[0])
    assert.match(input, /RULE_ONLY_SECOND_WORKSPACE_4891/)
    assert.match(input, /SECOND_PROJECT_SKILL_ADVERTISEMENT/)
    assert.doesNotMatch(input, /RULE_ONLY_FIRST_WORKSPACE_1386|FIRST_PROJECT_SKILL_ADVERTISEMENT|FIRST_PROJECT_SKILL_BODY/)
    assert.match(input, /Inspect first workspace metadata/, 'history remains available while obsolete rule sources leave the system prompt')
  } finally { await h.state.session?.dispose() }
})

