import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { runDocumentTask, translationOutcome, paperOutcome, paperTaskOutput, translationTaskOutput, confirmDocumentTaskSaved, confirmDocumentTasksForSaved } = await import('../src/main/documentTasks.ts')
const { TaskRunStore } = await import('../src/main/taskStore.ts')
const { createTaskRun, transitionTaskRun, beginRunStep } = await import('../src/shared/taskRun.ts')
const { recoverInterruptedTaskRuns } = await import('../src/main/taskStore.ts')
const { jobStart, listJobs } = await import('../src/main/jobs.ts')

async function inTempStore(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'document-task-'))
  try {
    await run(dir, new TaskRunStore(dir))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

test('真实执行包装：生成完成落盘为 done，引用只为 target，明确等待界面保存', async () => {
  await inTempStore(async (dir, store) => {
    const notifications = []
    const result = await runDocumentTask({
      kind: 'paper',
      jobId: 'paper:doc-1:section-1:unique',
      sectionId: 'section-1',
      target: { type: 'paper', id: 'doc-1', role: 'artifact' },
      title: '写章节',
      prompt: '撰写正文',
      store,
      notify: (run) => notifications.push({ run, persisted: Promise.all([store.get(run.id), store.listEvents(run.id)]) }),
      registerJob: () => () => {},
      work: async () => ({ ok: true, text: '完整正文' }),
      evaluate: paperOutcome
    })
    assert.equal(result.status, 'done')
    assert.equal(result.result.text, '完整正文')
    const reopened = new TaskRunStore(dir)
    const run = await reopened.get(result.taskRunId)
    assert.equal(run.status, 'done')
    assert.equal(run.sessionId, '')
    assert.deepEqual(run.documentJob, { kind: 'paper', jobId: 'paper:doc-1:section-1:unique', sectionId: 'section-1' })
    assert.deepEqual(run.documentRefs, [{ type: 'paper', id: 'doc-1', role: 'target' }])
    assert.equal(run.steps.every((step) => step.status !== 'running'), true)
    assert.match(run.steps[0].detail, /仍需保存/)
    const events = await reopened.listEvents(run.id)
    assert.equal(events.some((event) => event.type === 'note' && /实际保存后/.test(event.data.note)), true)
    assert.equal(notifications.length >= 3, true, '开始、步骤与结算均通知')
    for (const notice of notifications) {
      const [saved, savedEvents] = await notice.persisted
      assert.ok(saved, '通知发生前已写入快照')
      assert.ok(savedEvents.length >= 1, '通知发生前已写入事件')
      assert.equal(saved.eventCount, savedEvents.length)
    }
  })
})

test('论文与翻译允许相同Job ID，跨文稿相同sectionId也不误关联', async () => {
  await inTempStore(async (_dir, store) => {
    let releasePaper
    let releaseTranslate
    const paperWait = new Promise((resolve) => { releasePaper = resolve })
    const translateWait = new Promise((resolve) => { releaseTranslate = resolve })
    const register = new Map()
    let startedCount = 0
    let resolveStarted
    const allStarted = new Promise((resolve) => { resolveStarted = resolve })
    const start = (kind, target, work) => runDocumentTask({
      kind,
      jobId: 'same-job-id',
      ...(kind === 'paper' ? { sectionId: 's1' } : {}),
      target,
      title: kind,
      prompt: kind,
      store,
      notify: () => {},
      registerJob: (id) => {
        const token = Symbol(id)
        register.set(`${kind}:${id}`, token)
        return () => {
          if (register.get(`${kind}:${id}`) === token) register.delete(`${kind}:${id}`)
        }
      },
      work: async () => {
        startedCount += 1
        if (startedCount === 3) resolveStarted()
        return work()
      }
    })
    const paper = start('paper', { type: 'paper', id: 'paper-A', role: 'target' }, async () => { await paperWait; return 'paper result' })
    const paperOtherDoc = start('paper', { type: 'paper', id: 'paper-B', role: 'target' }, async () => { await paperWait; return 'other paper result' })
    const translate = start('translate', { type: 'doc', id: 'doc-A', role: 'target' }, async () => { await translateWait; return ['translated'] })
    await allStarted
    const runs = await store.list()
    assert.equal(runs.length, 3)
    assert.equal(new Set(runs.map((run) => run.id)).size, 3)
    assert.ok(runs.every((run) => run.sessionId === ''))
    releaseTranslate()
    const tr = await translate
    assert.equal(tr.status, 'done')
    assert.deepEqual((await store.get(tr.taskRunId)).documentRefs, [{ type: 'doc', id: 'doc-A', role: 'target' }])
    releasePaper()
    const [p, pOther] = await Promise.all([paper, paperOtherDoc])
    assert.equal(p.status, 'done')
    assert.equal(pOther.status, 'done')
    assert.deepEqual((await store.get(p.taskRunId)).documentRefs, [{ type: 'paper', id: 'paper-A', role: 'target' }])
    assert.deepEqual((await store.get(pOther.taskRunId)).documentRefs, [{ type: 'paper', id: 'paper-B', role: 'target' }])
    assert.equal(register.size, 0)
  })
})

test('普通异常与部分译文失败均结算 failed 并保留 N/M 详情', async () => {
  await inTempStore(async (_dir, store) => {
    const exception = await runDocumentTask({
      kind: 'translate', jobId: 'tr:exception', title: '翻译', prompt: '', store, notify: () => {},
      work: async () => { throw new Error('执行失败') }
    })
    assert.equal(exception.status, 'failed')
    assert.match(exception.error, /执行失败/)
    const partial = await runDocumentTask({
      kind: 'translate', jobId: 'tr:partial', title: '翻译', prompt: '', store, notify: () => {},
      work: async () => ['译文', ''],
      evaluate: (output) => translationOutcome(output, 2)
    })
    assert.equal(partial.status, 'failed')
    const saved = await store.get(partial.taskRunId)
    assert.match(saved.steps[0].detail, /1\/2/)
    assert.match(saved.error, /1\/2/)
    assert.equal(saved.steps[0].status, 'failed')
    assert.equal(saved.steps.some((step) => step.status === 'running'), false)
  })
})

test('取消标 cancelled；超时标 failed；执行异常仍清理Job一次', async () => {
  await inTempStore(async (_dir, store) => {
    const cancel = new AbortController()
    const cancelled = await runDocumentTask({
      kind: 'paper', jobId: 'paper:cancel', title: '写作', prompt: '', store, notify: () => {}, signal: cancel.signal,
      work: async () => { cancel.abort('user'); throw new Error('aborted') }
    })
    assert.equal(cancelled.status, 'cancelled')

    const timeout = new AbortController()
    const timedOut = await runDocumentTask({
      kind: 'translate', jobId: 'tr:timeout', title: '翻译', prompt: '', store, notify: () => {}, signal: timeout.signal,
      work: async () => { timeout.abort('timeout'); return [''] },
      evaluate: (out) => translationOutcome(out, 1)
    })
    assert.equal(timedOut.status, 'failed')

    let cleanups = 0
    const failure = await runDocumentTask({
      kind: 'paper', jobId: 'paper:throws', title: '写作', prompt: '', store, notify: () => {},
      registerJob: () => () => { cleanups += 1 },
      work: async () => { throw new Error('model threw') }
    })
    assert.equal(failure.status, 'failed')
    assert.equal(cleanups, 1)
    assert.equal((await store.get(failure.taskRunId)).steps[0].status, 'failed')
  })
})

test('重开临时Store后运行中任务暂停，保留中断步骤且不自动续跑', async () => {
  await inTempStore(async (dir, store) => {
    let run = createTaskRun({ id: 'interrupted', sessionId: 'document-session', title: '中断任务', prompt: '' })
    run = transitionTaskRun(run, 'running')
    run = beginRunStep(run, { title: '正在生成' }).run
    run.documentJob = { kind: 'paper', jobId: 'paper:recovery', sectionId: 'same' }
    await store.save(run)
    const count = await recoverInterruptedTaskRuns(new TaskRunStore(dir))
    assert.equal(count, 1)
    const reopened = new TaskRunStore(dir)
    const recovered = await reopened.get('interrupted')
    assert.equal(recovered.status, 'paused')
    assert.equal(recovered.steps[0].status, 'running', '暂停保留中断点供原恢复流程处理，不会自动续跑')
    assert.equal((await reopened.listEvents('interrupted')).some((event) => event.type === 'pause'), true)
    assert.equal(recovered.status === 'running', false)
  })
})

test('旧Job迟到清理不会删除同登记ID的新Job', () => {
  const id = `document-task-job-${Date.now()}-${Math.random()}`
  const removeOld = jobStart({ id, kind: 'paper', title: 'old' })
  const removeNew = jobStart({ id, kind: 'translate', title: 'new' })
  removeOld()
  assert.equal(listJobs().find((job) => job.id === id)?.title, 'new')
  removeNew()
  assert.equal(listJobs().some((job) => job.id === id), false)
})
