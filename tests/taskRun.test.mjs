import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const {
  canTransition,
  createTaskRun,
  transitionTaskRun,
  beginRunStep,
  endRunStep,
  runProgress,
  taskRunDocumentRefs
} = await import('../src/shared/taskRun.ts')
const { TaskRunStore } = await import('../src/main/taskStore.ts')

test('状态机：plan→running→paused→running→done 合法；终态不能复活', () => {
  assert.equal(canTransition('plan', 'running'), true)
  assert.equal(canTransition('running', 'paused'), true)
  assert.equal(canTransition('paused', 'running'), true)
  assert.equal(canTransition('running', 'done'), true)
  assert.equal(canTransition('done', 'running'), false)
  assert.equal(canTransition('cancelled', 'running'), false)
  assert.equal(canTransition('plan', 'done'), false)
})

test('非法状态转换抛错，并保留原状态不变', () => {
  const run = createTaskRun({ sessionId: 's', title: 't', prompt: 'p', now: 1 })
  assert.throws(() => transitionTaskRun(run, 'done'), /非法任务状态转换/)
  assert.equal(run.status, 'plan')
})

test('开始/结束步骤：序号递增、耗时与 change 归到同一步', () => {
  let run = createTaskRun({ sessionId: 's', title: 't', prompt: 'p', now: 1 })
  run = transitionTaskRun(run, 'running', { now: 2 })
  const a = beginRunStep(run, { title: '读文件', tool: 'read_file', toolCallId: 'c1', now: 10 })
  run = a.run
  run = endRunStep(run, a.step.id, 'done', { now: 25, changeId: 'ch1' })
  assert.equal(run.steps.length, 1)
  assert.equal(run.steps[0].index, 1)
  assert.equal(run.steps[0].durationMs, 15)
  assert.deepEqual(run.steps[0].changeIds, ['ch1'])
  const b = beginRunStep(run, { title: '写文件', tool: 'write_file', now: 30 })
  assert.equal(b.step.index, 2)
})

test('步骤不能重复结算；不存在的步骤明确报错', () => {
  let run = createTaskRun({ sessionId: 's', title: 't', prompt: 'p', now: 1 })
  run = transitionTaskRun(run, 'running', { now: 2 })
  const a = beginRunStep(run, { title: 'x', now: 10 })
  run = endRunStep(a.run, a.step.id, 'done', { now: 20 })
  assert.throws(() => endRunStep(run, a.step.id, 'failed'), /已结算/)
  assert.throws(() => endRunStep(run, 'missing', 'failed'), /不存在/)
})

test('进度统计：done/failed/total 分开算', () => {
  let run = createTaskRun({ sessionId: 's', title: 't', prompt: 'p', now: 1 })
  run = transitionTaskRun(run, 'running', { now: 2 })
  const a = beginRunStep(run, { title: 'a', now: 3 })
  run = endRunStep(a.run, a.step.id, 'done', { now: 4 })
  const b = beginRunStep(run, { title: 'b', now: 5 })
  run = endRunStep(b.run, b.step.id, 'failed', { now: 6 })
  assert.deepEqual(runProgress(run), { done: 1, failed: 1, total: 2 })
})

test('F-01 完整结果先提取引用再截断，重开临时 Store 后保留类型与产物角色', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-run-refs-'))
  try {
    const text = JSON.stringify({ body: '长结果'.repeat(200), paperId: 'same' })
    const started = beginRunStep(createTaskRun({ sessionId: 's', title: '生成论文', prompt: '' }), { title: '生成论文', tool: 'paper_create' })
    const run = endRunStep(started.run, started.step.id, 'done', { detail: text.slice(0, 300), result: { text } })
    assert.equal(run.steps[0].detail.length, 300)
    assert.throws(() => JSON.parse(run.steps[0].detail))
    assert.deepEqual(run.documentRefs, [{ type: 'paper', id: 'same', role: 'artifact' }])
    await new TaskRunStore(dir).save(run)
    const reopened = new TaskRunStore(dir)
    assert.deepEqual((await reopened.get(run.id)).documentRefs, run.documentRefs)
    assert.deepEqual((await reopened.list('s'))[0].documentRefs, run.documentRefs)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('F-01 失败、拒绝及无语义的通用 id 不进入引用', () => {
  for (const [status, result] of [
    ['failed', { text: '{"paperId":"p"}' }],
    ['done', { text: '{"ok":false,"paperId":"p"}' }],
    ['done', { text: '{"paperId":"p"}', structuredContent: { ok: false, docId: 'd' } }],
    ['done', { text: '{"success":false,"paperId":"p"}' }],
    ['done', { text: '{"isError":true,"paperId":"p"}' }],
    ['done', { text: '{"id":"p"}' }],
    ['done', { text: '普通结果提及 paperId p' }],
    ['done', { text: 'null' }],
    ['done', { text: '[{"paperId":"p"}]' }]
  ]) {
    const started = beginRunStep(createTaskRun({ sessionId: 's', title: '', prompt: '' }), { title: '普通工具', tool: 'lookup' })
    const run = endRunStep(started.run, started.step.id, status, { result })
    assert.deepEqual(run.documentRefs, [], JSON.stringify([status, result]))
  }
})

test('F-01 结构化结果按 type/id 去重，目标读取不算产物，写入后提升角色', () => {
  let run = createTaskRun({ sessionId: 's', title: '', prompt: '', documentRefs: [{ type: 'paper', id: 'same', role: 'target' }] })
  const settle = (tool, text, structuredContent) => {
    const started = beginRunStep(run, { title: tool, tool })
    run = endRunStep(started.run, started.step.id, 'done', { result: { text, structuredContent } })
  }
  settle('read_doc', '非 JSON', { docId: 'same' })
  settle('paper_create', '{"id":"same"}', { paperId: 'same' })
  settle('read_paper', '{"paperId":"same"}')
  assert.deepEqual(run.documentRefs, [
    { type: 'paper', id: 'same', role: 'artifact' },
    { type: 'doc', id: 'same', role: 'target' }
  ])
})

test('F-01 旧任务仅回退成功完整结果，恢复结算时保留已有可确认关联', () => {
  const legacy = { ...createTaskRun({ sessionId: 's', title: '', prompt: '' }), steps: [
    { id: 'old', index: 1, title: '读论文', status: 'done', detail: '{"paperId":"p"}' },
    { id: 'bad', index: 2, title: '失败', status: 'failed', detail: '{"docId":"bad"}' }
  ] }
  delete legacy.documentRefs
  assert.deepEqual(taskRunDocumentRefs(legacy), [{ type: 'paper', id: 'p', role: 'target' }])
  assert.deepEqual(taskRunDocumentRefs({ ...legacy, documentRefs: [] }), [], '新字段存在时不以旧 detail 覆盖')
  const started = beginRunStep(legacy, { title: '继续' })
  const resumed = endRunStep(started.run, started.step.id, 'done', { detail: '{"docId":"d"}' })
  assert.deepEqual(resumed.documentRefs, [{ type: 'paper', id: 'p', role: 'target' }, { type: 'doc', id: 'd', role: 'target' }])
})

test('Pi24 D01 结构化 refs 保留类型和已提交修订，读取不升级产物，后续提交更新凭据', () => {
  let run = createTaskRun({ sessionId: 's', title: '', prompt: '' })
  const settle = (tool, refs, extra = {}) => {
    const started = beginRunStep(run, { title: tool, tool })
    run = endRunStep(started.run, started.step.id, 'done', { result: { text: '领域服务已提交并回读确认', structuredContent: { refs, ...extra } } })
  }
  settle('academic_read', [{ type: 'paper', id: 'same', rev: 1 }])
  assert.deepEqual(run.documentRefs, [{ type: 'paper', id: 'same', rev: 1, role: 'target' }])
  settle('academic_save_document', [{ type: 'paper', id: 'same', rev: 2 }, { type: 'doc', id: 'same', rev: 'legacy-digest' }])
  settle('academic_write_section', [{ type: 'paper', id: 'same', rev: 3 }])
  settle('academic_read', [{ type: 'paper', id: 'same', rev: 4 }])
  assert.deepEqual(run.documentRefs, [
    { type: 'paper', id: 'same', rev: 3, role: 'artifact' },
    { type: 'doc', id: 'same', rev: 'legacy-digest', role: 'artifact' }
  ])
  settle('academic_translate', [{ type: 'doc', id: 'same', rev: 1 }])
  assert.equal(run.documentRefs[1].rev, 1)
})

test('Pi24 同一结果的结构化提交修订优先于文本副本，失败证据仍否决两者', () => {
  const started = beginRunStep(createTaskRun({ sessionId: 's', title: '', prompt: '' }), { title: '保存', tool: 'academic_save_document' })
  const result = { text: JSON.stringify({ refs: [{ type: 'paper', id: 'p', rev: 1 }] }), structuredContent: { refs: [{ type: 'paper', id: 'p', rev: 2 }] } }
  assert.deepEqual(endRunStep(started.run, started.step.id, 'done', { result }).documentRefs, [{ type: 'paper', id: 'p', rev: 2, role: 'artifact' }])
  assert.deepEqual(endRunStep(started.run, started.step.id, 'done', { result: { ...result, text: JSON.stringify({ ok: false, refs: [{ type: 'paper', id: 'p', rev: 1 }] }) } }).documentRefs, [])
  const saved = endRunStep(started.run, started.step.id, 'done', { result })
  const legacy = beginRunStep(saved, { title: '旧工具保存', tool: 'paper_save' })
  assert.deepEqual(endRunStep(legacy.run, legacy.step.id, 'done', { result: { text: '{"paperId":"p"}' } }).documentRefs,
    [{ type: 'paper', id: 'p', role: 'artifact' }], '旧写入没有返回修订，不把上次凭据误标为本次修订')
})

test('Pi24 D01/D02 完整结构化文件引用先于截断持久化，类型和哈希在重启后可用', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-typed-artifacts-'))
  try {
    const ref = { type: 'artifact', id: 'X:\\交付目录\\成果.docx', rev: 'a'.repeat(64) }
    const started = beginRunStep(createTaskRun({ sessionId: 's', title: '', prompt: '' }), { title: '导出', tool: 'academic_export' })
    const run = endRunStep(started.run, started.step.id, 'done', { detail: '非 JSON 预览'.repeat(100), result: { text: '导出并回读通过', structuredContent: { refs: [ref, ref] } } })
    assert.deepEqual(run.documentRefs, [])
    assert.deepEqual(run.artifactRefs, [ref])
    await new TaskRunStore(dir).save(run)
    assert.deepEqual((await new TaskRunStore(dir).get(run.id)).artifactRefs, [ref])
    assert.deepEqual((await new TaskRunStore(dir).list('s'))[0].artifactRefs, [ref])
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
})

test('Pi24 失败、未提交修订、未知类型及只有路径的结果均不得生成 refs 产物', () => {
  const valid = { type: 'artifact', id: 'X:\\output.docx', rev: 'a'.repeat(64) }
  for (const [status, tool, result] of [
    ['failed', 'academic_export', { refs: [valid] }],
    ['done', 'academic_export', { isError: true, refs: [valid] }],
    ['done', 'academic_export', { ok: false, refs: [valid] }],
    ['done', 'academic_export', { status: 'cancelled', refs: [valid] }],
    ['done', 'academic_export', { refs: [valid], verification: { ok: false } }],
    ['done', 'academic_export', { refs: [valid], verification: { ok: true, path: 'other', sha256: valid.rev } }],
    ['done', 'academic_export', { refs: [{ type: 'artifact', id: valid.id }] }],
    ['done', 'academic_export', { refs: [{ ...valid, rev: 'not-a-content-hash' }] }],
    ['done', 'academic_export', { path: valid.id }],
    ['done', 'academic_save_document', { refs: [{ type: 'paper', id: 'p', rev: 0 }] }],
    ['done', 'academic_save_document', { refs: [{ type: 'paper', id: 'p' }, { type: 'doc', id: 'd', rev: -1 }, { type: 'book', id: 'b', rev: 1 }] }]
  ]) {
    const started = beginRunStep(createTaskRun({ sessionId: 's', title: '', prompt: '' }), { title: tool, tool })
    const run = endRunStep(started.run, started.step.id, status, { result: { text: '结果', structuredContent: result } })
    assert.deepEqual(run.documentRefs, [], JSON.stringify(result))
    assert.deepEqual(run.artifactRefs ?? [], [], JSON.stringify(result))
  }
})

test('Pi24 D02 工作流仅提取成功子步骤的真实提交引用，不把汇总或待执行输入当产物', () => {
  const result = (refs) => ({ content: [{ type: 'text', text: '已提交' }], structuredContent: { refs } })
  const saved = { type: 'doc', id: 'committed', rev: 2 }
  const file = { type: 'artifact', id: 'X:\\verified.md', rev: 'b'.repeat(64) }
  const started = beginRunStep(createTaskRun({ sessionId: 's', title: '', prompt: '' }), { title: '继续流程', tool: 'academic_workflow_resume' })
  const run = endRunStep(started.run, started.step.id, 'done', { result: { text: '检查点已保存', structuredContent: { workflow: {
    status: 'paused', refs: [{ type: 'paper', id: 'summary-only', rev: 1 }], steps: [
      { tool: 'academic_save_document', status: 'done', result: result([saved]) },
      { tool: 'academic_export', status: 'done', result: result([file]) },
      { tool: 'academic_save_document', status: 'pending', result: result([{ type: 'paper', id: 'not-committed', rev: 1 }]) },
      { tool: 'academic_save_document', status: 'done', result: { ...result([{ type: 'paper', id: 'failed', rev: 1 }]), isError: true } }
    ]
  } } } })
  assert.deepEqual(run.documentRefs, [{ ...saved, role: 'artifact' }])
  assert.deepEqual(run.artifactRefs, [file])
})

test('TaskRunStore：重启后能按会话读回任务与事件，别的会话不串', async () => {
  const dir = path.join(os.tmpdir(), `hemao-task-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  const store = new TaskRunStore(dir)
  const run = createTaskRun({ sessionId: 's1', title: '任务一', prompt: '做一件事', id: 'r1', now: 10 })
  await store.save(run)
  await store.appendEvent({ id: 'e1', runId: 'r1', seq: 1, at: 10, type: 'created', data: { prompt: '做一件事' } })
  const other = createTaskRun({ sessionId: 's2', title: '任务二', prompt: '别串', id: 'r2', now: 20 })
  await store.save(other)

  const reopened = new TaskRunStore(dir)
  const list = await reopened.list('s1')
  assert.equal(list.length, 1)
  assert.equal(list[0].id, 'r1')
  const events = await reopened.listEvents('r1')
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'created')
  await fs.rm(dir, { recursive: true, force: true })
})
