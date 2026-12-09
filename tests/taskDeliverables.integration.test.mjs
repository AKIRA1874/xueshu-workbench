import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { installFakeModel, until } from './helpers/fakeModel.mjs'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-task-deliverables-'))
const data = path.join(root, 'data')
const workspace = path.join(root, 'workspace')
process.env.XUESHU_DATA_ROOT = data
process.env.XUESHU_DATA_DIR = data
await fs.mkdir(workspace, { recursive: true })
const fake = await installFakeModel()
const { DEFAULT_CONFIG } = await import('../src/main/config.ts')
const { ChatSession } = await import('../src/engine/session.ts')
const { createAcademicTaskTools, academicRef } = await import('../src/main/academicTaskTools.ts')
const { createAcademicStateStore } = await import('../src/main/academicWorkflow.ts')
const { newPaperDoc, readPaper } = await import('../src/main/paper.ts')
const { saveDoc, readDoc } = await import('../src/main/translateDocs.ts')
const { TaskRunStore } = await import('../src/main/taskStore.ts')
const { TaskConsoleView, runArtifacts } = await import('../src/renderer/src/TaskConsole.tsx')
const { installWriteGuard } = await import('../src/main/writeGuard.ts')
installWriteGuard()
after(() => fs.rm(root, { recursive: true, force: true }))
const cfg = { ...DEFAULT_CONFIG, permission: 'full', workspace: { defaultRoot: workspace, roots: [workspace] }, runtime: { ...DEFAULT_CONFIG.runtime, telemetry: false } }

function open(name, overrides = {}) {
  const store = createAcademicStateStore(path.join(data, 'academic', name))
  const results = []
  let session
  const tools = createAcademicTaskTools({ cfg: cfg.llm, store, workingDirectory: workspace,
    chooseExport: async ({ defaultPath }) => defaultPath,
    executeApproved: (tool, args, signal) => session.executeApprovedTool(tool, args, signal),
    services: { translateSegments: async (_cfg, request) => request.segments.map(() => '检查点恢复后真实提交的译文。') }, ...overrides })
  for (const tool of tools) {
    const execute = tool.execute
    tool.execute = async (...args) => {
      const result = await execute(...args)
      results.push({ tool: tool.name, result })
      return result
    }
  }
  session = new ChatSession(cfg, { onDelta() {}, onToolStart() {}, onToolEnd() {}, onDone() {}, onConfirm: async () => true }, () => {}, [], [workspace], `deliverables-${name}`, tools)
  return { session, store, tools, results }
}

async function reopenedRun(session) {
  const store = new TaskRunStore(path.join(data, 'tasks'))
  await until(async () => (await store.get(session.currentRun.id))?.status === session.currentRun.status, { label: '真实任务快照落盘' })
  const run = await store.get(session.currentRun.id)
  assert.deepEqual((await new TaskRunStore(path.join(data, 'tasks')).list(run.sessionId)).find((entry) => entry.id === run.id), run)
  return run
}
const text = (node) => node == null || typeof node === 'boolean' ? '' : Array.isArray(node) ? node.map(text).join('') : React.isValidElement(node) ? text(node.props.children) : String(node)
function buttons(node) {
  if (Array.isArray(node)) return node.flatMap(buttons)
  if (!React.isValidElement(node)) return []
  return [...(node.type === 'button' ? [node] : []), ...buttons(node.props.children)]
}
function card(run, items) {
  const opened = []
  const tree = TaskConsoleView({ runs: [run], docs: [], items, selected: run.id, events: [], loading: false, error: '',
    onSelect() {}, onRefresh() {}, onCancel: async () => {}, onOpenItem: (item) => opened.push(['item', item.type, item.id]), onOpenPath: (file) => opened.push(['path', file]) })
  const artifacts = buttons(tree).filter((button) => text(button).startsWith('打开产物 ·'))
  for (const button of artifacts) button.props.onClick()
  return { opened, artifacts, html: renderToStaticMarkup(tree) }
}

test('Pi24 D01/E02 real native results → ChatSession settlement → reopened TaskRun → typed paper/doc and verified DOCX buttons', async () => {
  const h = open('direct')
  const id = 'same-deliverable-id'
  const paper = { ...newPaperDoc('同 ID 论文交付'), id, sections: [{ id: 'intro', title: '正文', content: '论文唯一正文。'.repeat(80), level: 1, status: 'draft' }] }
  let turn = 0
  fake.requests = []
  fake.responder = () => {
    turn++
    if (turn === 1) return { toolCalls: [
      { name: 'academic_save_document', args: { requestKey: 'direct-paper', ref: { type: 'paper', id, rev: 0 }, value: paper } },
      { name: 'academic_save_document', args: { requestKey: 'direct-doc', ref: { type: 'doc', id, rev: 0 }, value: { name: '同 ID 译文交付', text: 'Original source.', out: ['领域工具真实保存的译文。'] } } }
    ] }
    if (turn === 2) {
      const doc = h.results.find(({ result }) => result.structuredContent?.refs?.[0]?.type === 'doc').result.structuredContent.refs[0]
      return { toolCalls: [{ name: 'academic_export', args: { requestKey: 'direct-export', ref: doc, format: 'docx', expected: { includes: ['领域工具真实保存的译文。'] } } }] }
    }
    return { text: '领域提交与交付完成。' }
  }
  await h.session.prompt('保存同 ID 论文和译文并交付真实 DOCX。')
  fake.responder = null
  const run = await reopenedRun(h.session)
  const savedPaper = await readPaper(id)
  const savedDoc = await readDoc(id)
  assert.deepEqual(run.documentRefs, [
    { ...academicRef('paper', savedPaper), role: 'artifact' },
    { ...academicRef('doc', savedDoc), role: 'artifact' }
  ])
  const exported = h.results.find(({ tool }) => tool === 'academic_export').result.structuredContent.refs[0]
  assert.deepEqual(run.artifactRefs, [exported])
  assert.equal(exported.rev, createHash('sha256').update(await fs.readFile(exported.id)).digest('hex'))
  assert.ok(run.steps.every((step) => step.status === 'done'))
  assert.ok(run.steps.every((step) => { try { JSON.parse(step.detail); return false } catch { return true } }), '非 JSON 工具说明不能成为持久化引用的替代')
  const items = [{ id, type: 'doc', title: savedDoc.name, updatedAt: 1 }, { id, type: 'paper', title: savedPaper.title, updatedAt: 1 }]
  const view = card(run, items)
  assert.deepEqual(view.opened, [['item', 'paper', id], ['item', 'doc', id], ['path', exported.id]])
  assert.equal(view.artifacts.length, 3)
  assert.match(view.html, /打开产物/)
  assert.equal(fake.requests.length, 3)
})

test('Pi24 D02/E02 workflow checkpoint and factory restart retain only committed child refs and deliver real file without replay', async () => {
  const h = open('workflow')
  const created = await h.tools.find((tool) => tool.name === 'academic_workflow_create').execute('create-flow', {
    requestKey: 'delivery-workflow', title: '创建、翻译、交付检查点', steps: [
      { id: 'create', tool: 'academic_save_document', args: { ref: { type: 'doc', id: 'workflow-deliverable', rev: 0 }, value: { name: '流程译文', text: 'Workflow original source.', out: [] } } },
      { id: 'translate', tool: 'academic_translate', refFrom: 'create', args: { target: '中文' } },
      { id: 'export', tool: 'academic_export', refFrom: 'translate', args: { format: 'docx', expected: { includes: ['检查点恢复后真实提交的译文。'] } } }
    ]
  })
  assert.notEqual(created.isError, true)
  const flow = created.structuredContent.workflow
  fake.queue = [{ toolCalls: [{ name: 'academic_workflow_resume', args: { id: flow.id, revision: flow.revision, maxSteps: 1 } }] }, { text: '检查点暂停。' }]
  await h.session.prompt('执行第一步并保留检查点。')
  const first = await reopenedRun(h.session)
  assert.equal(first.documentRefs.length, 1)
  assert.deepEqual(first.artifactRefs, [])
  const checkpoint = await h.store.getWorkflow(flow.id)
  assert.equal(checkpoint.status, 'paused')
  const rebuilt = open('workflow')
  fake.queue = [{ toolCalls: [{ name: 'academic_workflow_resume', args: { id: flow.id, revision: checkpoint.revision } }] }, { text: '交付完成。' }]
  await rebuilt.session.prompt('从检查点继续翻译和交付。')
  const resumed = await reopenedRun(rebuilt.session)
  const done = await rebuilt.store.getWorkflow(flow.id)
  assert.equal(done.status, 'done', done.error)
  assert.deepEqual(resumed.documentRefs, [{ ...academicRef('doc', await readDoc('workflow-deliverable')), role: 'artifact' }])
  assert.deepEqual(resumed.artifactRefs, done.refs.filter((ref) => ref.type === 'artifact'))
  assert.deepEqual(rebuilt.results.filter(({ tool }) => !tool.startsWith('academic_workflow_')).map(({ tool }) => tool), ['academic_translate', 'academic_export'], '已提交的创建步骤不能重放')
  const view = card(resumed, [{ id: 'workflow-deliverable', type: 'doc', title: '流程译文', updatedAt: 1 }])
  assert.deepEqual(view.opened, [['item', 'doc', 'workflow-deliverable'], ['path', resumed.artifactRefs[0].id]])
  assert.ok((await fs.stat(resumed.artifactRefs[0].id)).size > 0)
})

test('Pi24 D01/E02 uncertain native commit is a failed tool result and never a task-card deliverable', async () => {
  const h = open('uncertain', { services: { saveDoc: async (value) => { await saveDoc(value); throw new Error('提交后凭据未确认') } } })
  fake.queue = [{ toolCalls: [{ name: 'academic_save_document', args: { requestKey: 'uncertain-task-doc', ref: { type: 'doc', id: 'uncertain-deliverable', rev: 0 }, value: { name: '不确定提交', text: 'Source.', out: ['尚不能确认为交付'] } } }] }, { text: '提交未确认，需核验。' }]
  await h.session.prompt('尝试保存并核对不确定提交。')
  assert.ok(await readDoc('uncertain-deliverable'), '确有文件但工具未确认成功')
  const run = await reopenedRun(h.session)
  assert.equal(run.steps[0].status, 'failed')
  assert.deepEqual(run.documentRefs, [])
  assert.deepEqual(run.artifactRefs, [])
  assert.deepEqual(card(run, [{ id: 'uncertain-deliverable', type: 'doc', title: '不确定提交', updatedAt: 1 }]).opened, [])
})

test('Pi24 D03/E02 only host-selected external exports can be read back; raw model fields cannot grant that authority', async () => {
  const selectedDirectory = path.join(root, 'host-selected-output')
  await fs.mkdir(selectedDirectory)
  const selected = path.join(selectedDirectory, 'chosen.docx')
  const doc = await saveDoc({ id: 'host-selected-doc', name: '用户选路译文', text: 'Source.', out: ['主线程选路后允许核验的译文。'] })
  const h = open('host-selected', { chooseExport: async () => selected })
  fake.queue = [{ toolCalls: [{ name: 'academic_export', args: { requestKey: 'host-selected-export', ref: academicRef('doc', doc), format: 'docx', expected: { includes: ['主线程选路后允许核验的译文。'] } } }] }, { text: '用户选路文件已核验交付。' }]
  await h.session.prompt('导出到主线程保存对话框选择的目录。')
  const run = await reopenedRun(h.session)
  assert.equal(run.steps[0].status, 'done', run.steps[0].detail)
  assert.equal(run.artifactRefs[0].id, selected)
  assert.deepEqual(card(run, []).opened, [['path', selected]])
  const verify = h.tools.find((tool) => tool.name === 'academic_verify_artifact')
  // Raw execute intentionally bypasses schema filtering to prove the entry point never spreads host authority from model parameters.
  const injected = await verify.execute('raw-injected-export-authority', { path: selected, expected: { includes: ['主线程选路后允许核验的译文。'] }, authorizedExportPath: selected })
  assert.equal(injected.isError, true)
  assert.deepEqual(injected.structuredContent.refs, [])
  assert.equal(injected.structuredContent.verification.sha256, undefined)
  assert.match(injected.structuredContent.verification.error, /工作区|越界|授权/)
})

test('M20 cancelled export retains the saved document but reopens a failed delivery step with no file artifact or task-card file button', async () => {
  const id = 'cancel-export-delivery', before = new Set(await fs.readdir(workspace))
  const h = open('cancel-export', { chooseExport: async () => null })
  let turn = 0
  fake.requests = []
  fake.responder = () => {
    if (++turn === 1) return { toolCalls: [{ name: 'academic_save_document', args: { requestKey: 'cancel-export-save', ref: { type: 'doc', id, rev: 0 }, value: { name: '已保存但未导出', text: 'Source.', out: ['M20_SAVED_BEFORE_EXPORT_CANCEL'] } } }] }
    if (turn === 2) {
      const ref = h.results.find(({ tool }) => tool === 'academic_save_document').result.structuredContent.refs[0]
      return { toolCalls: [{ name: 'academic_export', args: { requestKey: 'cancel-export-choice', ref, format: 'docx', expected: { includes: ['M20_SAVED_BEFORE_EXPORT_CANCEL'] } } }] }
    }
    return { text: '文稿已保存，导出已取消，未交付文件。' }
  }
  try { await h.session.prompt('保存文稿后导出，尊重保存位置取消。') }
  finally { fake.responder = null }
  const run = await reopenedRun(h.session), document = await readDoc(id)
  assert.equal(document.out[0], 'M20_SAVED_BEFORE_EXPORT_CANCEL')
  assert.equal(run.steps.find((step) => step.tool === 'academic_save_document').status, 'done')
  assert.equal(run.steps.find((step) => step.tool === 'academic_export').status, 'failed')
  assert.deepEqual(run.artifactRefs, [])
  assert.deepEqual(new Set(await fs.readdir(workspace)), before)
  const view = card(run, [{ id, type: 'doc', title: '已保存但未导出', updatedAt: 1 }])
  assert.deepEqual(view.opened, [['item', 'doc', id]])
  assert.equal(view.artifacts.length, 1, 'the committed document remains available; no file artifact button')
  assert.doesNotMatch(view.html, /打开产物 ·.*\.docx/)
  await h.session.dispose()
})

test('Pi24 D03/E02 real export exists but failed content verification does not become a card artifact through path events', async () => {
  const doc = await saveDoc({ id: 'wrong-export-deliverable', name: '核验失败导出', text: 'Source.', out: ['实际内容。'] })
  const h = open('wrong-export')
  fake.queue = [{ toolCalls: [{ name: 'academic_export', args: { requestKey: 'wrong-content-export', ref: academicRef('doc', doc), format: 'docx', expected: { includes: ['不在正文中的唯一标记'] } } }] }, { text: '内容核验失败，未交付。' }]
  await h.session.prompt('只交付内容通过核验的文件。')
  const run = await reopenedRun(h.session)
  assert.ok((await fs.stat(path.join(workspace, 'academic-doc-wrong-export-deliverable.docx'))).size > 0)
  assert.equal(run.steps[0].status, 'failed')
  assert.deepEqual(run.artifactRefs, [])
  assert.deepEqual(runArtifacts(run, [{ runId: run.id, type: 'step_end', data: { path: 'path-only.docx' } }], []), [])
  assert.deepEqual(card(run, []).opened, [])
})
