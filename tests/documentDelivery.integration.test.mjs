import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import mammoth from 'mammoth'
import { DOMParser } from '@xmldom/xmldom'
import { prepareV11Launch } from '../scripts/v11-acceptance.mjs'
import { register, mock, srcPath, ROOT } from './helpers/ts-loader.mjs'

// All storage/configuration roots exist before loading any application module.
// The sentinel and migration markers also make this fixture safe to reuse for an isolated Electron launch.
const isolation = await prepareV11Launch()
Object.assign(process.env, isolation.launchEnv)
process.env.XUESHU_DATA_DIR = isolation.dataRoot
register()
mock(srcPath('main', 'config.ts'), `
  import { promises as fs } from 'node:fs';
  export const dataDir = () => ${JSON.stringify(isolation.dataRoot)};
  export const ensureDataDir = () => fs.mkdir(dataDir(), { recursive: true });
  const forbidden = () => { throw new Error('This fixture never loads model configuration') };
  export const loadConfig = forbidden;
  export const saveConfig = forbidden;
  export const llmFor = forbidden;
  export const resolveRef = forbidden;
`)
mock(srcPath('pi', 'stream.ts'), `
  const forbidden = () => { throw new Error('Integration verification must never call a model') };
  export const openStream = forbidden;
  export const collectStream = forbidden;
`)
const { newPaperDoc, savePaper, readPaper, listPapers } = await import('../src/main/paper.ts')
const { saveDoc, readDoc, listDocs } = await import('../src/main/translateDocs.ts')
const { TaskRunStore, recoverInterruptedTaskRuns } = await import('../src/main/taskStore.ts')
const { runDocumentTask, paperOutcome, translationOutcome, paperTaskOutput, translationTaskOutput, confirmDocumentTasksForSaved } = await import('../src/main/documentTasks.ts')
const { taskWorkItem } = await import('../src/renderer/src/navigation.ts')
const { splitSegments } = await import('../src/shared/segments.ts')
const { joinResume } = await import('../src/shared/paperText.ts')
const { exportTranslation } = await import('../src/main/translationService.ts')
const require = createRequire(import.meta.url)
const JSZip = createRequire(require.resolve('mammoth'))('jszip')
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const tasksRoot = path.join(isolation.dataRoot, 'tasks')
const store = () => new TaskRunStore(tasksRoot)
const noop = () => undefined
const confirm = async (type, doc) => confirmDocumentTasksForSaved({ type, id: doc.id, document: doc, store: store(), notify: noop })
const workItems = async () => [
  ...(await listPapers(true)).map((p) => ({ ...p, type: 'paper', title: p.title })),
  ...(await listDocs()).map((d) => ({ ...d, type: 'doc', title: d.name }))
]
const openTarget = async (run) => {
  const item = taskWorkItem(run, await workItems())
  assert.ok(item, 'task has an explicit open target')
  const doc = await (item.type === 'paper' ? readPaper(item.id) : readDoc(item.id))
  assert.ok(doc, 'target must exist on disk; returning a path is insufficient')
  return { item, doc }
}
after(async () => {
  await Promise.all([isolation.dataRoot, isolation.appDataRoot, ...Object.values(isolation.workspaceRoots)]
    .map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

test('F-01 real paper save rejects stale revisions, confirms only committed content and reopens the correct typed target', async () => {
  const id = 'same-id'
  const sectionId = 'intro'
  const paper = await savePaper({ ...newPaperDoc('论文落盘验收'), id,
    sections: [{ id: sectionId, title: '引言', level: 1, status: 'draft', content: '原有正文。' }] })
  await saveDoc({ id, name: '同ID译文不能串稿', text: 'Other source.', out: ['其他译文。'] })
  const text = joinResume(paper.sections[0].content, '新增正文，保留原稿。', 'zh')
  const generated = await runDocumentTask({
    kind: 'paper', jobId: 'paper-integration', sectionId, target: { type: 'paper', id, role: 'target' },
    title: '续写引言', prompt: '继续', store: store(), notify: noop,
    work: async () => ({ ok: true, text: '新增正文，保留原稿。' }), evaluate: paperOutcome,
    output: (result) => paperTaskOutput(sectionId, joinResume(paper.sections[0].content, result.text, 'zh'))
  })
  assert.equal(generated.status, 'done')
  assert.equal(await confirm('paper', await readPaper(id)), 0)
  const newer = await savePaper({ ...paper, sections: [{ ...paper.sections[0], content: '并发人工修改。' }] })
  await assert.rejects(() => savePaper({ ...paper, sections: [{ ...paper.sections[0], content: text }] }), { code: 'REV_CONFLICT' })
  assert.equal(await confirm('paper', await readPaper(id)), 0, 'a failed save is never an artifact')
  assert.equal((await store().get(generated.taskRunId)).documentRefs[0].role, 'target')
  const saved = await savePaper({ ...newer, sections: [{ ...newer.sections[0], content: text }] })
  const raw = JSON.parse(await fs.readFile(path.join(isolation.dataRoot, 'papers', `${id}.json`), 'utf8'))
  assert.equal(raw.sections[0].content, text)
  assert.deepEqual(await Promise.all([confirm('paper', saved), confirm('paper', saved)]), [1, 1])
  const run = await store().get(generated.taskRunId)
  assert.equal(run.documentJob.saved.rev, raw.rev)
  assert.deepEqual(run.documentRefs, [{ type: 'paper', id, role: 'artifact' }])
  const opened = await openTarget(run)
  assert.equal(opened.item.type, 'paper')
  assert.equal(opened.doc.sections[0].content, text)
  assert.equal((await readDoc(id)).out[0], '其他译文。')
  const events = await store().listEvents(run.id)
  assert.equal(events.filter((e) => e.type === 'note' && /已保存/.test(e.data.note)).length, 1)
  assert.deepEqual(events.map((e) => e.seq), Array.from({ length: run.eventCount }, (_, i) => i + 1))
})

test('F-01/C-03 real translation save, subset mapping, typed reopen and mono/dual DOCX files preserve every slot', async () => {
  const source = 'First source\nsoft wrapped.\n\nSecond source has 24 households.\n\nThird <source> & [3].'
  const parts = splitSegments(source)
  assert.equal(parts.length, 3)
  const initial = await saveDoc({ id: 'translation-delivery', name: '译文交付验收', text: source, out: ['旧第一段。', '', '第三段。😀'] })
  const result = await runDocumentTask({
    kind: 'translate', jobId: 'subset-integration', target: { type: 'doc', id: initial.id, role: 'target' },
    title: '重译选段', prompt: '', store: store(), notify: noop,
    work: async () => ['新的第一段。\n保留段内换行。', '新的第三段 <译文> & [3]。😀'],
    evaluate: (out) => translationOutcome(out, 2), output: (out) => translationTaskOutput(source, out, [0, 2])
  })
  assert.equal(await confirm('doc', initial), 0)
  const out = [result.result[0], '', result.result[1]]
  const saved = await saveDoc({ ...initial, out })
  assert.equal(await confirm('doc', saved), 1)
  const run = await store().get(result.taskRunId)
  assert.deepEqual(run.documentJob.output.segments.map((s) => s.index), [0, 2])
  const { item, doc } = await openTarget(run)
  assert.equal(item.type, 'doc')
  assert.deepEqual(doc.out, out)
  assert.equal(doc.rev, run.documentJob.saved.rev)
  const raw = JSON.parse(await fs.readFile(path.join(isolation.dataRoot, 'translate', `${doc.id}.json`), 'utf8'))
  assert.deepEqual(raw.out, out)
  for (const mode of ['mono', 'dual']) {
    const file = path.join(isolation.workspaceRoots.e01, `translation-${mode}.docx`)
    let choices = 0
    const exported = await exportTranslation({ format: 'docx', mode, segments: splitSegments(doc.text), out: doc.out, name: '译文.docx' }, {
      documentsDir: isolation.workspaceRoots.e01,
      chooseFile: async (options) => {
        choices += 1
        assert.equal(path.extname(options.defaultPath), '.docx')
        assert.deepEqual(options.filters[0].extensions, ['docx'])
        return { canceled: false, filePath: file }
      }
    })
    assert.equal(choices, 1)
    assert.deepEqual(exported, { ok: true, path: file })
    const bytes = await fs.readFile(file)
    assert.ok(bytes.length > 1000)
    const zip = await JSZip.loadAsync(bytes, { checkCRC32: true })
    const errors = []
    const parser = new DOMParser({ onError: (level, message) => errors.push(`${level}: ${message}`) })
    for (const name of Object.keys(zip.files).filter((n) => /\.xml$|\.rels$/.test(n))) {
      parser.parseFromString(await zip.file(name).async('string'), 'application/xml')
    }
    assert.deepEqual(errors, [])
    const xml = parser.parseFromString(await zip.file('word/document.xml').async('string'), 'application/xml')
    const paragraphs = Array.from(xml.getElementsByTagNameNS(W, 'p'))
    const expected = mode === 'mono' ? out : parts.flatMap((part, i) => [part, out[i]])
    assert.deepEqual(paragraphs.map((p) => p.textContent), expected.map((s) => s.replace(/\n/g, '')))
    assert.equal(paragraphs.length, parts.length * (mode === 'dual' ? 2 : 1))
    const extracted = await mammoth.extractRawText({ path: file })
    assert.ok(extracted.value.includes('新的第三段 <译文> & [3]。😀'))
    assert.equal(extracted.value.includes(parts[0]), mode === 'dual')
  }
})

test('C-03 canceled save dialog creates no delivery; an actual filesystem failure is reported as failure', async () => {
  const root = isolation.workspaceRoots.b04
  const payload = { format: 'docx', mode: 'dual', segments: ['source'], out: ['译文'] }
  assert.deepEqual(await exportTranslation(payload, { documentsDir: root, chooseFile: async () => ({ canceled: true }) }), { ok: false })
  assert.deepEqual(await fs.readdir(root), [])
  const failed = await exportTranslation(payload, { documentsDir: root, chooseFile: async () => ({ canceled: false, filePath: root }) })
  assert.equal(failed.ok, false, 'a real directory cannot masquerade as a successfully delivered DOCX')
  assert.ok(failed.error)
  assert.equal(failed.path, undefined)
  assert.deepEqual(await fs.readdir(root), [])
})

test('F-01/C-03 registered document handlers wire real saves to task artifacts and write real export files', async () => {
  const { registerDocumentIpc } = await import('../src/main/documentIpc.ts')
  const handlers = new Map()
  const notices = []
  const exports = []
  const selected = path.join(isolation.workspaceRoots.e01, 'registered-handler.docx')
  registerDocumentIpc({
    ipc: { handle: (channel, handler) => { assert.equal(handlers.has(channel), false); handlers.set(channel, handler) } },
    dialog: {
      showOpenDialog: async () => { throw new Error('Unexpected file import') },
      showSaveDialog: async (_owner, options) => { exports.push(options); return { canceled: false, filePath: selected } }
    },
    getMainWindow: () => ({}),
    send: (channel, payload) => notices.push({ channel, payload: structuredClone(payload) }),
    log: noop,
    allowRead: () => { throw new Error('Unexpected file access') },
    isReadAllowed: () => false,
    dataDir: () => isolation.dataRoot,
    documentsDir: () => isolation.workspaceRoots.e01
  })
  const invoke = async (channel, ...args) => {
    assert.ok(handlers.has(channel), `${channel} is registered`)
    return handlers.get(channel)({}, ...args)
  }
  const initial = await invoke('docs:save', { id: 'handler-doc', text: 'First source.\n\nSecond source.', out: [] })
  const generated = await runDocumentTask({
    kind: 'translate', jobId: 'handler-translate', target: { type: 'doc', id: initial.id, role: 'target' },
    title: '翻译IPC保存链', prompt: '', store: store(), notify: noop,
    work: async () => ['第一段。', '第二段。'], evaluate: (out) => translationOutcome(out, 2),
    output: (out) => translationTaskOutput(initial.text, out, [0, 1])
  })
  const saved = await invoke('docs:save', { ...initial, out: generated.result })
  const run = await store().get(generated.taskRunId)
  assert.equal(run.documentRefs[0].role, 'artifact', 'the registered save handler automatically confirms the committed output')
  assert.equal(run.documentJob.saved.rev, saved.rev)
  assert.ok(notices.some((n) => n.channel === 'tasks:changed' && n.payload.id === run.id && n.payload.documentJob.saved.rev === saved.rev))
  const item = taskWorkItem(run, await workItems())
  const opened = await invoke('docs:open', item.id)
  assert.deepEqual(opened.out, generated.result)
  const result = await invoke('translate:export', { format: 'docx', mode: 'dual', segments: splitSegments(opened.text), out: opened.out })
  assert.deepEqual(result, { ok: true, path: selected })
  assert.equal(exports.length, 1)
  const zip = await JSZip.loadAsync(await fs.readFile(selected), { checkCRC32: true })
  const xml = new DOMParser().parseFromString(await zip.file('word/document.xml').async('string'), 'application/xml')
  assert.deepEqual(Array.from(xml.getElementsByTagNameNS(W, 'p')).map((p) => p.textContent), ['First source.', '第一段。', 'Second source.', '第二段。'])

  const paper = await invoke('paper:new', { title: '论文处理器保存验收' })
  const sectionId = paper.sections[0].id
  const written = await runDocumentTask({
    kind: 'paper', jobId: 'handler-paper', sectionId, target: { type: 'paper', id: paper.id, role: 'target' },
    title: '论文IPC保存链', prompt: '', store: store(), notify: noop,
    work: async () => ({ ok: true, text: '实际落盘的章节正文。' }), evaluate: paperOutcome,
    output: (out) => paperTaskOutput(sectionId, out.text)
  })
  const savedPaper = await invoke('paper:save', { ...paper, sections: paper.sections.map((s) => s.id === sectionId ? { ...s, content: written.result.text } : s) })
  const paperRun = await store().get(written.taskRunId)
  assert.equal(paperRun.documentRefs[0].role, 'artifact')
  assert.equal(paperRun.documentJob.saved.rev, savedPaper.rev)
  const target = taskWorkItem(paperRun, await workItems())
  assert.equal((await invoke('paper:open', target.id)).sections[0].content, written.result.text)
  const markdownPath = path.join(isolation.workspaceRoots.e01, 'registered-paper.md')
  assert.deepEqual(await invoke('paper:exportTo', {
    doc: savedPaper, style: 'gbt', format: 'md', scope: 'body', path: markdownPath
  }), { ok: true, path: markdownPath })
  assert.ok((await fs.readFile(markdownPath, 'utf8')).includes(written.result.text))
  const preview = await invoke('paper:previewHtml', { doc: savedPaper, style: 'gbt', scope: 'body' })
  assert.ok(preview.includes(written.result.text))
  const word = await invoke('paper:export', { doc: savedPaper, style: 'gbt', format: 'docx', scope: 'body' })
  assert.deepEqual(word, { ok: true, path: selected })
  assert.ok((await mammoth.extractRawText({ path: word.path })).value.includes(written.result.text))
})

test('F-01 actual process interruption recovers a persisted document task without rerunning it, and still opens its saved target', { timeout: 20000 }, async () => {
  const target = await saveDoc({ id: 'interrupted-doc', text: 'Interrupt source.', out: ['已保存的旧译文。'] })
  const fixture = `
    import { runDocumentTask } from ${JSON.stringify(pathToFileURL(srcPath('main', 'documentTasks.ts')).href)};
    import { TaskRunStore } from ${JSON.stringify(pathToFileURL(srcPath('main', 'taskStore.ts')).href)};
    await runDocumentTask({ kind: 'translate', jobId: 'interrupted', title: '中断翻译', prompt: '',
      target: { type: 'doc', id: 'interrupted-doc', role: 'target' },
      store: new TaskRunStore(process.argv[1]), notify: () => {},
      work: async () => { process.stdout.write('READY\\n'); await new Promise(() => { setInterval(() => {}, 1000) }); }
    });
  `
  const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', fixture, tasksRoot], {
    cwd: ROOT, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe']
  })
  const exited = once(child, 'exit')
  let stderr = ''
  child.stderr.on('data', (data) => { stderr += data })
  try {
    await Promise.race([
      new Promise((resolve, reject) => {
        let received = ''
        child.stdout.on('data', (data) => { received += data; if (received.includes('READY\n')) resolve() })
        child.on('error', reject)
      }),
      exited.then(() => { throw new Error(`Interrupted fixture exited before ready: ${stderr}`) })
    ])
    const before = (await store().list()).find((r) => r.documentJob?.jobId === 'interrupted')
    assert.equal(before.status, 'running')
    assert.equal(before.steps[0].status, 'running')
    child.kill('SIGKILL')
    await exited
    assert.equal(await recoverInterruptedTaskRuns(store()), 1)
    assert.equal(await recoverInterruptedTaskRuns(store()), 0, 'restart recovery is idempotent')
    const recovered = await store().get(before.id)
    assert.equal(recovered.status, 'paused')
    assert.equal(recovered.documentJob.saved, undefined)
    assert.deepEqual(recovered.documentRefs, [{ type: 'doc', id: target.id, role: 'target' }])
    const opened = await openTarget(recovered)
    assert.equal(opened.doc.out[0], '已保存的旧译文。')
    assert.equal(await confirm('doc', opened.doc), 0)
    assert.equal((await store().listEvents(recovered.id)).filter((e) => e.type === 'pause').length, 1)
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await exited
    }
  }
})
