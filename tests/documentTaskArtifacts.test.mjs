import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { TaskRunStore } from '../src/main/taskStore.ts'
import { runDocumentTask, paperOutcome, translationOutcome, paperTaskOutput, translationTaskOutput, confirmDocumentTaskSaved, confirmDocumentTasksForSaved } from '../src/main/documentTasks.ts'
import { splitSegments } from '../src/shared/segments.ts'

async function isolated(work) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'document-artifact-'))
  const store = new TaskRunStore(path.join(dir, 'tasks'))
  const file = path.join(dir, 'saved-document.json')
  try {
    await work({ dir, store, file })
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}
const noop = () => undefined

async function paperTask(store, extra = {}) {
  return runDocumentTask({
    kind: 'paper', jobId: 'paper:write', sectionId: 'section',
    target: { type: 'paper', id: 'paper', role: 'target' },
    title: '写引言', prompt: '撰写引言', store, notify: noop,
    work: async () => ({ ok: true, text: '新的完整正文。' }), evaluate: paperOutcome,
    output: (result) => paperTaskOutput('section', result.text), ...extra
  })
}

test('F-01 论文必须真实保存且正文匹配才成为产物，重开Store及并发确认不重复登记', async () => {
  await isolated(async ({ dir, store, file }) => {
    const result = await paperTask(store)
    const confirm = () => confirmDocumentTaskSaved({
      taskRunId: result.taskRunId, store, notify: noop,
      readDocument: async () => JSON.parse(await fs.readFile(file, 'utf8').catch(() => 'null'))
    })
    assert.equal(await confirm(), false, '生成结果尚未落盘')
    await fs.writeFile(file, JSON.stringify({ id: 'paper', rev: 3, sections: [{ id: 'section', content: '旧正文。' }] }))
    assert.equal(await confirm(), false, '保存冲突或旧快照不能作为本次产物')
    await fs.writeFile(file, JSON.stringify({ id: 'paper', rev: 4, sections: [{ id: 'section', content: result.result.text }] }))
    assert.deepEqual(await Promise.all([confirm(), confirm()]), [true, true])
    const reopened = new TaskRunStore(path.join(dir, 'tasks'))
    const run = await reopened.get(result.taskRunId)
    assert.deepEqual(run.documentRefs, [{ type: 'paper', id: 'paper', role: 'artifact' }])
    assert.equal(run.documentJob.saved.rev, 4)
    assert.equal((await reopened.listEvents(run.id)).filter((e) => e.type === 'note' && /已保存/.test(e.data.note)).length, 1)
  })
})

test('F-01 多段空行及软换行原文按同一切分规则确认，选段重译保留真实段索引', async () => {
  await isolated(async ({ store, file }) => {
    const source = 'Community participation\nsupports maintenance.\n\nThe survey covered 24 households.'
    const parts = splitSegments(source)
    assert.equal(parts.length, 2)
    const out = ['社区参与有助于维护。', '调查覆盖24户。']
    const start = (indexes, translated) => runDocumentTask({
      kind: 'translate', jobId: 'translate', target: { type: 'doc', id: 'translation', role: 'target' },
      title: '翻译', prompt: '', store, notify: noop, work: async () => translated,
      evaluate: (result) => translationOutcome(result, indexes.length),
      output: (result) => translationTaskOutput(source, result, indexes)
    })
    const full = await start([0, 1], out)
    await fs.writeFile(file, JSON.stringify({ id: 'translation', rev: 2, text: source, out }))
    const confirmSaved = async () => confirmDocumentTasksForSaved({ type: 'doc', id: 'translation', document: JSON.parse(await fs.readFile(file, 'utf8')), store, notify: noop })
    assert.equal(await confirmSaved(), 1)
    assert.equal((await store.get(full.taskRunId)).documentRefs[0].role, 'artifact')
    const subset = await start([1], ['调查共涉及24个家庭。'])
    assert.equal(await confirmSaved(), 0, '旧译文不匹配重译结果')
    await fs.writeFile(file, JSON.stringify({ id: 'translation', rev: 3, text: source, out: [out[0], subset.result[0]] }))
    assert.equal(await confirmSaved(), 1)
    const saved = await store.get(subset.taskRunId)
    assert.equal(saved.documentJob.output.segments[0].index, 1)
    assert.equal(saved.documentJob.saved.rev, 3)
  })
})

test('F-01 相同ID不同类型、修改后的原文和不同段落均不能冒充本次产物', async () => {
  await isolated(async ({ store }) => {
    const result = await runDocumentTask({
      kind: 'translate', jobId: 'translate', target: { type: 'doc', id: 'same', role: 'target' },
      title: '翻译', prompt: '', store, notify: noop, work: async () => ['译文'],
      output: (out) => translationTaskOutput('Original.', out, [0])
    })
    for (const saved of [
      { id: 'other', text: 'Original.', out: ['译文'] },
      { id: 'same', sections: [{ id: 'section', content: '译文' }] },
      { id: 'same', text: 'Changed.', out: ['译文'] },
      { id: 'same', text: 'Original.', out: ['', '译文'] }
    ]) {
      assert.equal(await confirmDocumentTaskSaved({ taskRunId: result.taskRunId, store, notify: noop, readDocument: async () => saved }), false)
    }
    assert.equal((await store.get(result.taskRunId)).documentRefs[0].role, 'target')
  })
})

test('F-01 不完整或错误的段落映射不能生成部分产物凭据', async () => {
  await isolated(async ({ store }) => {
    const source = 'First paragraph.\n\nSecond paragraph.'
    for (const [indexes, out] of [
      [[0, 99], ['第一段。', '第二段。']],
      [[0, -1], ['第一段。', '第二段。']],
      [[0, 0], ['第一段。', '第一段。']],
      [[0, 1.5], ['第一段。', '第二段。']],
      [[0, 1], ['第一段。']],
      [[0, 1], ['第一段。', '']],
      [[], []]
    ]) {
      assert.throws(() => translationTaskOutput(source, out, indexes), /段落|译文/)
    }
    const result = await runDocumentTask({
      kind: 'translate', jobId: 'invalid-mapping', target: { type: 'doc', id: 'translation', role: 'target' },
      title: '翻译', prompt: '', store, notify: noop,
      work: async () => ['第一段。', '第二段。'],
      evaluate: (out) => translationOutcome(out, 2),
      output: (out) => translationTaskOutput(source, out, [0, 99])
    })
    assert.equal(result.status, 'done', '正文生成成功仍返回，但无有效保存凭据')
    assert.equal((await store.get(result.taskRunId)).documentJob.output, undefined)
    assert.equal(await confirmDocumentTasksForSaved({
      type: 'doc', id: 'translation', document: { id: 'translation', rev: 1, text: source, out: ['第一段。', ''] }, store, notify: noop
    }), 0, '只保存了合法映射的第一段不能冒充本次完整结果')
  })
})

test('F-01 失败、取消或超时任务即使保存了相同文本也不能登记产物', async () => {
  await isolated(async ({ store }) => {
    for (const reason of ['failure', 'user', 'timeout']) {
      const controller = new AbortController()
      const result = await paperTask(store, {
        signal: controller.signal,
        work: async () => {
          if (reason === 'failure') return { ok: false, text: '新的完整正文。', error: '生成失败' }
          controller.abort(reason)
          return { ok: true, text: '新的完整正文。' }
        }
      })
      assert.equal(result.status, reason === 'user' ? 'cancelled' : 'failed')
      assert.equal(await confirmDocumentTaskSaved({
        taskRunId: result.taskRunId, store, notify: noop,
        readDocument: async () => ({ id: 'paper', rev: 2, sections: [{ id: 'section', content: '新的完整正文。' }] })
      }), false)
      assert.equal((await store.get(result.taskRunId)).documentRefs[0].role, 'target')
    }
  })
})
