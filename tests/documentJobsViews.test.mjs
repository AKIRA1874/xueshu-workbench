import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import { register } from './helpers/ts-loader.mjs'
import { documentJobsViewsIntegration, until } from './helpers/documentJobsViewsIntegration.mjs'
register()
const { default: TranslateView } = await import('../src/renderer/src/TranslateView.tsx')
const { default: PaperView } = await import('../src/renderer/src/PaperView.tsx')
const paperPanels = Object.fromEntries(await Promise.all(['PaperEmptyState', 'PaperMetadataPanel', 'PaperReferencesPanel', 'PaperCheckPanel', 'RichEditor'].map(async (name) => [name, (await import(`../src/renderer/src/${name}.tsx`)).default])))
// Reuse the existing hook/event driver, but render the real current component.
// This keeps the background suite and the established translation suite on the same driver.
const harnessSource = await readFile(new URL('./translateView.test.mjs', import.meta.url), 'utf8')
const ast = ts.createSourceFile('translateView.test.mjs', harnessSource, ts.ScriptTarget.Latest, true)
const mountNode = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'mount')
assert.ok(mountNode)
const mount = vm.runInNewContext(`(${mountNode.getText(ast)})`, { React, TranslateView, renderToStaticMarkup, assert, globalThis, structuredClone, setTimeout, clearTimeout, setImmediate })
const paperHarnessSource = await readFile(new URL('./paperView.test.mjs', import.meta.url), 'utf8')
const paperAst = ts.createSourceFile('paperView.test.mjs', paperHarnessSource, ts.ScriptTarget.Latest, true)
const paperDriver = paperAst.statements.filter((node) => ts.isFunctionDeclaration(node) && ['mount', 'nodes'].includes(node.name?.text)).map((node) => node.getText(paperAst)).join('\n')
const paperHarness = vm.runInNewContext(`${paperDriver}\n({mount,nodes})`, {
  React, PaperView, ...paperPanels, assert, globalThis, structuredClone, setImmediate,
  setTimeout: (...args) => globalThis.setTimeout(...args), clearTimeout: (...args) => globalThis.clearTimeout(...args),
  noop() {}, emptyList: async () => []
})

const doc = { id: 'background-view', name: 'Isolated', rev: 5, text: 'Source paragraph.', out: ['Original translation'], target: '中文', style: 'academic', glossary: [], projectId: '' }
const row = (extra = {}) => ({ jobId: 'background', type: 'doc', id: doc.id, status: 'running', seq: 1, startedAt: 10, updatedAt: 11, sourceText: doc.text, baselineSegments: [...doc.out], baselineRev: doc.rev, segments: [...doc.out], ...extra })
function paperFixture(t) {
  let callback
  const writes = [], drafts = []
  const page = paperHarness.mount(t, [{ id: 's', title: 'Method', content: 'Original paper body', level: 1, status: 'draft' }], async () => ({ ok: false }), {
    api: {
      documentJobs: async () => [], onDocumentJob: (receive) => { callback = receive; return () => { callback = undefined } },
      savePaper: async (value) => { writes.push(structuredClone(value)); return value },
      savePaperDraft: async (value) => { drafts.push(structuredClone(value)); return true }
    }
  })
  const snapshot = (extra = {}) => ({ jobId: 'paper-background', type: 'paper', id: 'paper-g01', sectionId: 's', status: 'running', seq: 1, startedAt: 20, updatedAt: 21, baselineText: 'Original paper body', text: 'Partial paper result', ...extra })
  const editor = () => paperHarness.nodes(page.tree).find((node) => node.type === paperPanels.RichEditor)
  const select = async () => {
    const node = paperHarness.nodes(page.tree).find((node) => node.props.className?.startsWith('pp-node l'))
    assert.ok(node)
    await page.click(node)
  }
  return { page, snapshot, editor, writes, drafts, select, emit: (row) => callback(row) }
}

test('E-03 real PaperView must not debounce-save an uncommitted background partial', async (t) => {
  const h = paperFixture(t)
  await h.page.settle()
  await h.select()
  h.emit(h.snapshot())
  await h.page.settle()
  assert.equal(h.editor().props.value, 'Partial paper result')
  t.mock.timers.tick(1000)
  await h.page.settle()
  assert.equal(h.writes.length, 0, 'only main may commit background generation; view may save a draft instead')
})

test('E-03 real PaperView preserves author edits and does not apply failed output', async (t) => {
  const h = paperFixture(t)
  await h.page.settle()
  await h.select()
  h.emit(h.snapshot())
  await h.page.settle()
  h.editor().props.onChange('Author paper edit')
  await h.page.settle()
  h.emit(h.snapshot({ seq: 2, status: 'failed', text: 'Generated final', error: 'disk full' }))
  await h.page.settle()
  assert.equal(h.editor().props.value, 'Author paper edit')
  assert.match(renderToStaticMarkup(h.page.tree), /disk full/)
})

function fixture(replay = []) {
  const page = mount(structuredClone(doc)), callbacks = new Set(), calls = { list: [], abort: [], cancel: [], order: [] }
  Object.assign(window.api, {
    documentJobs: async (target) => { calls.order.push('list'); calls.list.push(target); return replay },
    onDocumentJob: (callback) => { calls.order.push('subscribe'); callbacks.add(callback); return () => callbacks.delete(callback) },
    cancelDocumentJob: async (id) => { calls.cancel.push(id); return true },
    translateAbort: async (id) => { calls.abort.push(id); return true }
  })
  return { page, calls, callbacks, emit: (job) => { for (const callback of callbacks) callback(job) } }
}

test('E-03 real TranslateView subscribes before replay, never saves streaming output or aborts on unmount', async () => {
  const h = fixture([row({ seq: 2, segments: ['Partial streamed translation'] })])
  try {
    await h.page.settle()
    assert.deepEqual(h.calls.order, ['subscribe', 'list'])
    assert.match(h.page.html(), /Partial streamed translation/)
    await new Promise((resolve) => setTimeout(resolve, 850))
    assert.equal(h.page.calls.saves.length, 0, 'main owns the running output; a view debounce must not commit a partial baseline')
    h.page.close()
    assert.equal(h.callbacks.size, 0)
    assert.deepEqual(h.calls.abort, [])
    assert.deepEqual(h.calls.cancel, [])
    assert.equal(h.page.calls.saves.length, 0, 'unmount must not persist a streamed partial over the authoritative document')
  } finally { h.page.close() }
})

test('E-03 stopping a recovered TranslateView job cancels its document ID without committing partial output', async () => {
  const h = fixture([row({ seq: 2, segments: ['Partial streamed translation'] })])
  try {
    await h.page.settle()
    await h.page.click('停止')
    assert.deepEqual(h.calls.cancel, ['background'])
    assert.deepEqual(h.calls.abort, [])
    assert.equal(h.page.calls.saves.length, 0, 'stop must not commit an unfinished snapshot as the document')
  } finally { h.page.close() }
})

test('E-03 real TranslateView does not replay an older completed revision or a wrong document', async () => {
  const h = fixture([row({ status: 'done', savedRev: 4, segments: ['Stale saved translation'] })])
  try {
    await h.page.settle()
    assert.match(h.page.html(), /Original translation/)
    assert.doesNotMatch(h.page.html(), /Stale saved translation/)
    h.emit(row({ id: 'other', seq: 5, segments: ['Other document'] }))
    h.emit(row({ type: 'paper', seq: 6, segments: ['Other domain'] }))
    await h.page.settle()
    assert.doesNotMatch(h.page.html(), /Other document|Other domain/)
  } finally { h.page.close() }
})

test('E-03 real TranslateView restores baseline on background save failure and exposes the retained error', async () => {
  const h = fixture()
  try {
    await h.page.settle()
    h.emit(row({ seq: 2, segments: ['Generated output'] }))
    await h.page.settle()
    assert.match(h.page.html(), /Generated output/)
    h.emit(row({ status: 'failed', seq: 3, segments: ['Generated output'], error: 'disk full: result preserved in snapshot' }))
    await h.page.settle()
    assert.match(h.page.html(), /disk full/)
    assert.match(h.page.html(), /Original translation/)
    assert.doesNotMatch(h.page.html(), /Generated output/)
  } finally { h.page.close() }
})

test('E-03 a delayed subset RPC cannot overwrite an edit after the authoritative completion event', async () => {
  const h = fixture()
  let release, activeId
  window.api.translateSubset = async (request) => new Promise((resolve) => { activeId = request.jobId; release = () => resolve({ ok: true, segments: ['Generated final'], jobId: request.jobId }) })
  try {
    await h.page.settle()
    await h.page.click('校对')
    const pending = h.page.button('重新翻译').props.onClick()
    // The click starts async preflight and returns void; wait for its actual mocked IPC.
    for (let i = 0; i < 50 && !release; i++) await new Promise(setImmediate)
    assert.ok(release)
    h.emit(row({ jobId: activeId, seq: 2, segments: ['Generated final'] }))
    await h.page.settle()
    h.emit(row({ jobId: activeId, status: 'done', seq: 3, segments: ['Generated final'], savedRev: 6 }))
    await h.page.settle()
    await h.page.click('改')
    const area = h.page.nodes().find((node) => node.type === 'textarea' && node.props.className === 'tr-card-edit')
    assert.ok(area)
    area.props.onBlur({ target: { value: 'Edit after completion event' } })
    await h.page.settle()
    release()
    await pending
    await h.page.settle()
    assert.match(h.page.html(), /Edit after completion event/)
    assert.doesNotMatch(h.page.html(), /Generated final/)
  } finally { release?.(); h.page.close() }
})

test('E-03 real TranslateView resumes autosave of preserved author edits after the background job stops', async () => {
  const h = fixture()
  try {
    await h.page.settle()
    h.emit(row({ seq: 2, segments: ['Partial'] }))
    await h.page.settle()
    await h.page.click('校对')
    await h.page.click('改')
    const area = h.page.nodes().find((node) => node.type === 'textarea' && node.props.className === 'tr-card-edit')
    area.props.onBlur({ target: { value: 'Author edit while background runs' } })
    await h.page.settle()
    await new Promise((resolve) => setTimeout(resolve, 850))
    assert.equal(h.page.calls.saves.length, 0)
    h.emit(row({ status: 'failed', seq: 3, segments: ['Uncommitted final'], error: 'save failed' }))
    await h.page.settle()
    await new Promise((resolve) => setTimeout(resolve, 850))
    assert.equal(h.page.calls.saves.at(-1).out[0], 'Author edit while background runs')
    assert.match(h.page.html(), /Author edit while background runs/)
  } finally { h.page.close() }
})

test('E-03 real TranslateView preserves manual edits against live completion', async () => {
  const h = fixture()
  try {
    await h.page.settle()
    h.emit(row({ seq: 2, segments: ['Partial'] }))
    await h.page.settle()
    await h.page.click('校对')
    await h.page.click('改')
    const area = h.page.nodes().find((node) => node.type === 'textarea' && node.props.defaultValue === 'Partial')
    assert.ok(area, 'the actual translation editor is rendered')
    area.props.onBlur({ target: { value: 'Manual author edit' } })
    await h.page.settle()
    h.emit(row({ status: 'done', seq: 3, segments: ['Generated final'], savedRev: 6 }))
    await h.page.settle()
    assert.match(h.page.html(), /Manual author edit/)
    assert.doesNotMatch(h.page.html(), /Generated final/)
    assert.match(h.page.html(), /未覆盖当前内容/)
  } finally { h.page.close() }
})

for (const timing of ['immediate unmount', 'delayed debounce', 'timer before render']) {
  test(`E-03 committed TranslateView output is not saved again (${timing})`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const h = fixture()
    try {
      await h.page.settle()
      t.mock.timers.tick(1600)
      await h.page.settle()
      assert.equal(h.page.calls.saves.length, 0, 'opening a persisted document is not an edit')
      // Numeric source vs generated text also changes the derived review state.
      h.emit(row({ seq: 2, segments: ['Partial 7 kg'] }))
      await h.page.settle()
      h.emit(row({ status: 'done', seq: 3, segments: ['Final 8 kg'], savedRev: 6 }))
      if (timing === 'immediate unmount') h.page.close()
      else {
        if (timing !== 'timer before render') await h.page.settle()
        t.mock.timers.tick(1600)
        await h.page.settle()
        h.page.close()
      }
      assert.equal(h.page.calls.saves.length, 0, 'main owns the committed result, including derived review differences')
    } finally { h.page.close() }
  })
}

test('E-03 author edits during a background job save against its committed revision, once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = fixture()
  try {
    await h.page.settle()
    h.emit(row({ seq: 2, segments: ['Partial'] }))
    await h.page.settle()
    await h.page.click('校对')
    await h.page.click('改')
    h.page.nodes().find((node) => node.type === 'textarea' && node.props.className === 'tr-card-edit')
      .props.onBlur({ target: { value: 'Author edit retained across done' } })
    const name = h.page.nodes().find((node) => node.type === 'input' && node.props.className === 'tr-name')
    name.props.onChange({ target: { value: 'Author name' } })
    await h.page.settle()
    t.mock.timers.tick(1600)
    await h.page.settle()
    assert.equal(h.page.calls.saves.length, 0)
    h.emit(row({ status: 'done', seq: 3, segments: ['Generated final'], savedRev: 6 }))
    await h.page.settle()
    t.mock.timers.tick(800)
    await h.page.settle()
    assert.equal(h.page.calls.saves.length, 1)
    assert.equal(h.page.calls.saves[0].rev, 6, 'the completion revision advances even when local output cannot be replaced')
    assert.equal(h.page.calls.saves[0].name, 'Author name')
    assert.deepEqual(h.page.calls.saves[0].out, ['Author edit retained across done'])
    h.page.close()
    assert.equal(h.page.calls.saves.length, 1, 'unmount cannot duplicate the author autosave')
  } finally { h.page.close() }
})

test('E-03 accepting completed output keeps unrelated author metadata dirty', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = fixture()
  try {
    await h.page.settle()
    h.emit(row({ seq: 2, segments: ['Partial'] }))
    await h.page.settle()
    h.page.nodes().find((node) => node.type === 'input' && node.props.className === 'tr-name')
      .props.onChange({ target: { value: 'Renamed while generating' } })
    await h.page.settle()
    h.emit(row({ status: 'done', seq: 3, segments: ['Generated final'], savedRev: 6 }))
    await h.page.settle()
    t.mock.timers.tick(800)
    await h.page.settle()
    assert.equal(h.page.calls.saves.length, 1)
    assert.equal(h.page.calls.saves[0].rev, 6)
    assert.equal(h.page.calls.saves[0].name, 'Renamed while generating')
    assert.deepEqual(h.page.calls.saves[0].out, ['Generated final'])
    h.page.close()
    assert.equal(h.page.calls.saves.length, 1)
  } finally { h.page.close() }
})

test('E-03 unmount shares an author autosave still awaiting its IPC response', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = fixture()
  let release
  const writes = []
  window.api.saveDoc = (input) => {
    writes.push(structuredClone(input))
    return new Promise((resolve) => { release = () => resolve({ ...doc, ...input, rev: input.rev + 1 }) })
  }
  try {
    await h.page.settle()
    await h.page.click('校对')
    await h.page.click('标记已审阅')
    t.mock.timers.tick(800)
    assert.equal(writes.length, 1)
    h.page.close()
    assert.equal(writes.length, 1, 'cleanup shares the pending IPC rather than submitting a second revision-checked save')
  } finally { release?.(); h.page.close(); await new Promise(setImmediate) }
})

// These cases drive the real component hooks/events through the same real
// DocumentJobs + translation IPC + TaskRunStore + filesystem, with a model substitute.
// They are component/service integration, not native Electron GUI or live-model tests.
test('M21/F-04 component + real service: navigation keeps A/B jobs, stopping B isolates A, snapshot recovery never replays over author edits', async (t) => {
  const h = await documentJobsViewsIntegration(t, mount)
  const [a, b] = h.documents
  let page = await h.open(a)
  await page.click('翻译')
  await h.waitView(page, new RegExp(h.partials[0]))
  const runningA = await h.row(a), requestA = h.calls.starts[0]
  assert.equal(runningA.status, 'running')
  assert.equal(h.requests.length, 1)
  assert.equal(h.signals[0].aborted, false)
  const writesBeforeLeave = h.calls.saves.length
  page.close()
  assert.equal(h.callbacks.size, 0, 'leaving A detaches its actual subscription')
  assert.equal(h.calls.saves.length, writesBeforeLeave, 'unmount cannot commit a streaming partial')
  assert.deepEqual(h.calls.cancel, [])
  assert.deepEqual(h.calls.abort, [])

  const duplicate = await h.call('translate:run', { ...requestA, jobId: `${runningA.jobId}-duplicate` })
  assert.equal(duplicate.ok, false)
  assert.match(duplicate.error, /这篇文稿已有后台任务/)
  assert.deepEqual(await h.row(a), runningA, 'rejected same-document work cannot change the live authority or its budget')
  assert.equal(h.requests.length, 1)

  page = await h.open(b)
  await page.click('翻译')
  await h.waitView(page, new RegExp(h.partials[1]))
  const runningB = await h.row(b)
  assert.equal((await h.row(a)).status, 'running')
  assert.equal(runningB.status, 'running')
  assert.equal(h.requests.length, 2, 'A and B each started exactly one substituted provider request')
  assert.doesNotMatch(page.html(), new RegExp(h.partials[0]), 'A events must not render into B')
  assert.ok(h.signals.every((signal) => !signal.aborted))
  assert.equal(runningA.budget.groupId, runningB.budget.groupId, 'overlapping jobs retain one shared budget cohort across navigation')
  for (const job of [runningA, runningB]) {
    assert.equal(job.budget.usage.requests, 1)
    assert.ok(job.budget.usage.estimatedTokens > 0, 'in-flight tokens are reserved, not free')
    assert.equal(job.budget.limits.maxRequests, 2)
    assert.equal(job.budget.limits.costBudget, undefined, 'no invented monetary cap')
    assert.deepEqual(job.approval, { mode: 'none', owner: job.taskRunId })
  }
  await h.jobs.flush()
  const onDisk = await h.disk()
  for (const job of [runningA, runningB]) assert.deepEqual(onDisk.find((row) => row.jobId === job.jobId).budget, job.budget)
  for (const doc of [a, b]) assert.deepEqual((await h.saved(doc)).out, [''], 'streamed output stays separate from committed documents')

  await page.click('停止')
  await h.waitView(page, /已取消/)
  assert.equal((await h.row(b)).status, 'cancelled')
  assert.deepEqual(h.calls.cancel, [runningB.jobId], 'the actual Stop event targets only B')
  assert.deepEqual(h.calls.abort, [], 'the legacy broad abort path is not used')
  assert.equal(h.signals[1].aborted, true)
  assert.equal(h.signals[0].aborted, false)
  assert.equal((await h.row(a)).status, 'running')
  assert.deepEqual((await h.saved(b)).out, [''], 'cancellation must not commit B partials')
  assert.equal((await h.store.get(runningB.taskRunId)).status, 'cancelled')
  const cancelledB = await h.row(b)
  assert.equal(cancelledB.budget.usage.requests, 1)
  assert.ok(cancelledB.budget.usage.estimatedTokens > 0, 'cancelled requests without terminal usage retain conservative reservations')
  page.close()
  page = await h.open(b)
  assert.deepEqual(h.calls.replay.at(-1).rows, [cancelledB], 'B cancellation remains recoverable after its component leaves')
  page.button('翻译')
  assert.ok(!page.nodes().some((node) => node.props.className === 'tr-go stop'))
  assert.doesNotMatch(page.html(), new RegExp(h.partials[1]), 'cancelled output is not implicitly restored as committed text')
  assert.equal(h.requests.length, 2)
  assert.deepEqual(h.calls.cancel, [runningB.jobId])
  assert.equal((await h.row(a)).status, 'running')
  page.close()

  page = await h.open(a)
  await h.waitView(page, new RegExp(h.partials[0]))
  page.button('停止')
  assert.equal(h.calls.replay.at(-1).target.id, a.id)
  assert.deepEqual(h.calls.replay.at(-1).rows, [await h.row(a)], 'reopened A recovers from the same live authority, not a fabricated snapshot')
  assert.equal(h.requests.length, 2)
  assert.equal(h.calls.starts.length, 2, 'remounting must not restart work')
  assert.deepEqual((await h.row(a)).budget, runningA.budget)
  // Advance the actual renderer timers explicitly: a busy baseline must behave
  // exactly like an idle run, including the debounce after authoritative done.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const savesBeforeDone = h.calls.saves.length
  h.release(0)
  await h.drain()
  await page.settle()
  assert.match(page.html(), new RegExp(h.finals[0]))
  t.mock.timers.tick(1600)
  await page.settle()
  await h.drain()
  const done = await h.row(a), committed = await h.saved(a)
  assert.equal(done.status, 'done')
  assert.equal(done.savedRev, committed.rev)
  assert.equal(h.calls.saves.length, savesBeforeDone, 'rendering committed output must not issue another save')
  assert.deepEqual(committed.out, [h.finals[0]])
  assert.deepEqual(done.budget.usage, { requests: 1, input: 30, output: 20, cacheRead: 4, cacheWrite: 1, estimatedTokens: 0, cost: 0.055, estimatedCost: 0 })
  const task = await h.store.get(done.taskRunId)
  assert.equal(task.status, 'done')
  assert.equal(task.documentJob.saved.rev, committed.rev)
  assert.equal(task.usage.input, 30)
  const receipts = (await h.ledger()).filter((receipt) => receipt.documentJobId === done.jobId)
  assert.equal(receipts.length, 1, 'completion is accounted once, using substitute usage only')
  assert.equal(receipts[0].taskRunId, done.taskRunId)
  assert.equal(receipts[0].estimated, false)

  const beforeCompletedClose = h.calls.saves.length
  page.close()
  await h.drain()
  assert.equal(h.calls.saves.length, beforeCompletedClose, 'closing authoritative done cannot persist derived reviews')
  assert.equal((await h.saved(a)).rev, done.savedRev)
  t.mock.timers.reset()
  page = await h.open(committed)
  t.mock.timers.enable({ apis: ['setTimeout'] })

  await page.click('校对')
  await page.click('改')
  const editor = page.nodes().find((node) => node.type === 'textarea' && node.props.className === 'tr-card-edit')
  assert.ok(editor)
  const authorText = 'Author edit after authoritative completion'
  editor.props.onBlur({ target: { value: authorText } })
  await page.settle()
  t.mock.timers.tick(800)
  await page.settle()
  await h.drain()
  assert.equal((await h.saved(a)).out[0], authorText, 'real revision-checked autosave of author edit')
  const edited = await h.saved(a)
  assert.ok(edited.rev > done.savedRev)
  const savesAfterEdit = h.calls.saves.length
  page.close()
  await h.drain()
  assert.equal(h.calls.saves.length, savesAfterEdit, 'unmount must not save an already persisted author edit again')
  assert.equal((await h.saved(a)).rev, edited.rev)
  t.mock.timers.reset()
  page = await h.open(edited)
  await h.waitView(page, /Author edit after authoritative completion/)
  assert.doesNotMatch(page.html(), new RegExp(h.finals[0]), 'retained done snapshot cannot replace a newer author revision')
  assert.deepEqual((await h.saved(a)).out, [authorText])
  assert.deepEqual(await h.row(a), done, 'reading a retained result must not reset usage or sequence')
  const replay = await h.call('translate:run', requestA)
  assert.equal(replay.ok, false)
  assert.match(replay.error, /恢复只能读取快照，不能重跑同一任务/)
  assert.equal(h.requests.length, 2)
  assert.equal(h.calls.starts.length, 2)
  assert.deepEqual(h.calls.cancel, [runningB.jobId])
  await h.jobs.flush()
  const terminalDisk = await h.disk()
  assert.deepEqual(terminalDisk.find((row) => row.jobId === done.jobId), done)
  assert.deepEqual(terminalDisk.find((row) => row.jobId === cancelledB.jobId), cancelledB)
})

test('M21/F-04 component + real service: B cannot oversubscribe A in-flight shared budget after navigation', async (t) => {
  const h = await documentJobsViewsIntegration(t, mount, { sharedLimits: { tokenBudget: 600 } })
  const [a, b] = h.documents
  let page = await h.open(a)
  await page.click('翻译')
  await h.waitView(page, new RegExp(h.partials[0]))
  const before = await h.row(a)
  assert.ok(before.budget.usage.estimatedTokens <= 600 && before.budget.usage.estimatedTokens * 2 > 600, 'fixture admits one request but not two equal-length requests')
  page.close()
  page = await h.open(b)
  await page.click('翻译')
  await h.waitView(page, /共享 token 预算不足/)
  // The budget error is first published on a running snapshot; wait for the
  // real task finalizer instead of mistaking that intermediate event for done.
  await until(async () => {
    const job = await h.row(b)
    return job.status === 'failed' && (await h.store.get(job.taskRunId)).status === 'failed'
  }, { label: 'budget-denied B finishes authoritative task settlement' })
  const denied = await h.row(b)
  assert.equal(denied.status, 'failed')
  assert.equal(denied.budget.groupId, before.budget.groupId)
  assert.equal(denied.budget.usage.requests, 0, 'budget rejection precedes provider invocation')
  assert.equal(h.requests.length, 1)
  assert.equal(h.signals[0].aborted, false)
  assert.deepEqual(await h.row(a), before)
  assert.deepEqual(h.calls.cancel, [])
  assert.deepEqual(h.calls.abort, [])
  assert.deepEqual((await h.saved(b)).out, [''])
  assert.equal((await h.store.get(denied.taskRunId)).status, 'failed')
  page.close()
  page = await h.open(b)
  await h.waitView(page, /共享 token 预算不足/)
  assert.equal(h.requests.length, 1, 'failed snapshot recovery cannot retry the model')
  await h.jobs.flush()
  const disk = await h.disk()
  assert.deepEqual(disk.find((row) => row.jobId === denied.jobId), denied)
  h.release(0)
  await h.drain()
  assert.equal((await h.row(a)).status, 'done', 'B budget failure does not prevent A committing after its view left')
  assert.deepEqual((await h.saved(a)).out, [h.finals[0]])
})

test('M21/F-04 component + real service: reservation disk failure blocks model dispatch and recovery does not replay it', async (t) => {
  const h = await documentJobsViewsIntegration(t, mount, { failReservation: true })
  const [a] = h.documents
  let page = await h.open(a)
  await page.click('翻译')
  await h.waitView(page, /后台任务快照保存失败/)
  await h.drain()
  const failed = await h.row(a)
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /ENOTDIR|EEXIST/)
  assert.equal(failed.savedRev, undefined)
  assert.equal(h.requests.length, 0, 'a request is not sent unless its reservation is durable')
  assert.equal(failed.budget.usage.requests, 1)
  assert.ok(failed.budget.usage.estimatedTokens > 0, 'failed reservations are retained conservatively, not billed as actual model usage')
  assert.equal((await h.store.get(failed.taskRunId)).status, 'failed')
  assert.deepEqual((await h.saved(a)).out, [''])
  assert.ok(h.events.every((job) => job.status !== 'done'))
  await h.repairStorage()
  assert.deepEqual((await h.disk()).find((row) => row.jobId === failed.jobId), failed)
  page.close()
  await h.drain()
  page = await h.open(a)
  await h.waitView(page, /后台任务快照保存失败/)
  assert.equal(h.requests.length, 0)
  assert.equal(h.calls.starts.length, 1)
  assert.deepEqual(await h.row(a), failed)
})
