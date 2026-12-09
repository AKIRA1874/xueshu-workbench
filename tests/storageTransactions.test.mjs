import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { register, mock, srcPath } from './helpers/ts-loader.mjs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-storage-transactions-'))
process.env.XUESHU_DATA_ROOT = tmp
process.env.XUESHU_DATA_DIR = tmp
register()
mock(srcPath('main', 'config.ts'), `
  import { promises as fs } from 'node:fs';
  export const dataDir = () => ${JSON.stringify(tmp)};
  export const ensureDataDir = () => fs.mkdir(dataDir(), { recursive: true });
  export const loadConfig = () => { throw new Error('storage transaction fixture must never load model configuration') };
`)
mock(srcPath('pi', 'stream.ts'), 'export const openStream = () => { throw new Error("unexpected model call") }')
const { serialize } = await import('../src/main/atomic.ts')
const { newPaperDoc, savePaper, readPaper, patchPaper, paperToMarkdown, paperSources } = await import('../src/main/paper.ts')
const { splitSegments } = await import('../src/shared/segments.ts')
const { saveDoc, readDoc, patchDoc, listDocs } = await import('../src/main/translateDocs.ts')
after(() => fs.rm(tmp, { recursive: true, force: true }))

const conflict = (error) => error?.code === 'REV_CONFLICT' && /版本|冲突/.test(error.message)

for (const kind of ['paper', 'translation']) {
  const paper = kind === 'paper'
  const save = paper ? savePaper : saveDoc
  const read = paper ? readPaper : readDoc
  const patch = paper ? patchPaper : patchDoc
  const create = (id) => paper
    ? { ...newPaperDoc(), id, sections: [{ id: 's1', title: '正文', level: 1, content: 'initial', status: 'draft' }] }
    : { id, name: '译文', text: 'source', out: ['initial'] }
  const withContent = (doc, text) => paper
    ? { ...doc, sections: doc.sections.map((section) => ({ ...section, content: text })) }
    : { ...doc, out: [text] }
  const content = (doc) => paper ? doc.sections[0].content : doc.out[0]
  const file = (id) => path.join(tmp, paper ? 'papers' : 'translate', `${id}.json`)

  test(`A-07 ${kind}: overlapping snapshots reject the late save inside the file transaction`, async () => {
    const initial = await save(create(`${kind}-race`))
    let release
    let entered
    const ready = new Promise((resolve) => { entered = resolve })
    const held = serialize(file(initial.id), async () => {
      entered()
      await new Promise((resolve) => { release = resolve })
    })
    await ready
    // Both requests reach an already held write lock. An implementation that reads
    // outside that lock will read the same rev before it queues either write.
    const first = save(withContent(initial, 'first committed edit'))
    const second = save(withContent(initial, 'late stale edit'))
    const resultsPromise = Promise.allSettled([first, second])
    await new Promise((resolve) => setTimeout(resolve, 80))
    release()
    await held
    const results = await resultsPromise
    assert.equal(results[0].status, 'fulfilled')
    assert.equal(results[1].status, 'rejected', 'a stale snapshot must be explicitly rejected')
    assert.ok(conflict(results[1].reason), 'conflict exposes a stable code and actionable message')
    const current = await read(initial.id)
    assert.equal(content(current), 'first committed edit')
    assert.equal(current.rev, initial.rev + 1)
    assert.equal(content(JSON.parse(await fs.readFile(`${file(initial.id)}.bak`, 'utf8'))), 'initial')
    const next = await save(withContent(current, 'next valid edit'))
    assert.equal(next.rev, current.rev + 1, 'a rejected transaction does not poison its queue')
  })

  test(`A-07 ${kind}: metadata patch and body save merge against the latest document`, async () => {
    const initial = await save(create(`${kind}-meta`))
    const [edited] = await Promise.all([
      save(withContent(initial, 'new body')),
      patch(initial.id, { projectId: 'new-project', pinned: true, ...(paper ? { title: 'renamed' } : { name: 'renamed' }) })
    ])
    const current = await read(initial.id)
    assert.equal(content(current), 'new body')
    assert.equal(current.projectId, 'new-project')
    assert.equal(current.pinned, true)
    assert.equal(paper ? current.title : current.name, 'renamed')
    assert.equal(current.rev, edited.rev, 'metadata does not invalidate the editor content revision')
    const next = await save({ ...withContent(current, 'third body'), projectId: '', pinned: false })
    assert.equal(next.projectId, 'new-project')
    assert.equal(next.pinned, true)
  })

  test(`A-07 ${kind}: missing revision cannot overwrite a newer saved revision`, async () => {
    const initial = await save(create(`${kind}-missing-rev`))
    const current = await save(withContent(initial, 'newer content'))
    const stale = withContent(initial, 'legacy stale content')
    delete stale.rev
    await assert.rejects(() => save(stale), conflict)
    assert.equal(content(await read(initial.id)), content(current))
  })
}

function exportDoc() {
  const doc = newPaperDoc('ExportTitleMarker')
  doc.author = 'AuthorMarker'
  doc.abstract = 'AbstractMarker'
  doc.keywords = ['KeywordMarker']
  doc.sections[0].content = 'BodyMarker [@test-ref]'
  doc.refs = [{ key: 'test-ref', type: 'article', title: 'ReferenceMarker', authors: ['Writer'], year: '2024', container: 'Journal', volume: '', issue: '', pages: '', publisher: '', doi: '', url: '' }]
  return doc
}

test('A-08 references-only Markdown excludes the title, author, abstract, keywords and body', () => {
  const md = paperToMarkdown(exportDoc(), 'gbt', 'refs')
  assert.match(md, /参考文献/)
  assert.match(md, /ReferenceMarker/)
  for (const text of ['ExportTitleMarker', 'AuthorMarker', 'AbstractMarker', 'KeywordMarker', 'BodyMarker']) assert.ok(!md.includes(text), `${text} is outside refs scope`)
})

test('A-08 body-only Markdown excludes the bibliography and keeps rendered citations', () => {
  const md = paperToMarkdown(exportDoc(), 'gbt', 'body')
  assert.match(md, /BodyMarker/)
  assert.match(md, /\[1\]/)
  assert.ok(!md.includes('## 参考文献'))
  assert.ok(!md.includes('ReferenceMarker'))
})

test('A-08 omitted scope preserves full-export output', () => {
  const doc = exportDoc()
  assert.equal(paperToMarkdown(doc, 'apa'), paperToMarkdown(doc, 'apa', 'full'))
  assert.match(paperToMarkdown(doc, 'apa'), /BodyMarker/)
  assert.match(paperToMarkdown(doc, 'apa'), /ReferenceMarker/)
})

test('translation fallback recomputes derived segments from the content actually retained', async () => {
  const initial = await saveDoc({ id: 'retain-translation', text: 'source', out: ['retained translation'] })
  const next = await saveDoc({ ...initial, out: [''], name: 'renamed translation' })
  assert.equal(next.out[0], 'retained translation')
  assert.equal(next.segments[0].target, next.out[0])
})

test('paper translation sources use the same long-paragraph and soft-line segmentation as translation storage', async () => {
  const text = `${'长段事实。'.repeat(310)}\n\nA soft\nwrapped line.`
  const parts = splitSegments(text)
  assert.ok(parts.length > 2)
  const out = parts.map((_, index) => `translation-${index}`)
  const doc = await saveDoc({ id: 'long-source', text, out })
  const sources = await paperSources(undefined, parts.map((_, segIndex) => ({ docId: doc.id, segIndex })))
  assert.equal(sources.length, parts.length)
  for (const [index, source] of sources.entries()) {
    assert.equal(source.segIndex, index)
    assert.equal(source.text, `${out[index]}\n${parts[index]}`)
    assert.equal(source.canOpen, true)
  }
  assert.equal(parts.at(-1), 'A soft wrapped line.')
})

test('translation review snapshots survive save/read/list and expire on text changes', async () => {
  const review = { state: 'reviewed', source: 'source', translation: '译文' }
  const initial = await saveDoc({ id: 'review-snapshots', text: 'source', out: ['译文'], reviews: [review] })
  assert.deepEqual(initial.reviews, [review])
  assert.deepEqual((await readDoc(initial.id)).reviews, [review])
  let meta = (await listDocs()).find((doc) => doc.id === initial.id)
  assert.equal(meta.reviewed, 1)
  assert.equal(meta.needsVerification, 0)
  const changed = await saveDoc({ ...initial, out: ['已改译文'] })
  assert.equal(changed.reviews[0].state, 'unreviewed')
  const verified = { state: 'needs-verification', source: 'source', translation: '已改译文' }
  const flagged = await saveDoc({ ...changed, reviews: [verified] })
  assert.equal(flagged.reviews[0].state, 'needs-verification')
  meta = (await listDocs()).find((doc) => doc.id === initial.id)
  assert.equal(meta.needsVerification, 1)
  const reviewed = await saveDoc({ ...flagged, reviews: [{ ...verified, state: 'reviewed' }] })
  assert.equal(reviewed.reviews[0].state, 'reviewed', 'an explicit reviewed snapshot replaces an automatic warning')
})
