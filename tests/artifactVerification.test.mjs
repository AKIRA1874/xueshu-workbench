import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { register, mock, srcPath } from './helpers/ts-loader.mjs'

register()
// Verification must not load model credentials or call model/network extraction services.
mock(srcPath('main', 'importText.ts'), `export const extractText = () => { throw new Error('Unexpected external extraction') }`)
const { verifyArtifact } = await import('../src/main/artifactVerification.ts')
const XLSX = await import('xlsx')
const require = createRequire(import.meta.url)
const JSZip = createRequire(require.resolve('mammoth'))('jszip')
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-artifact-verification-'))
after(() => fs.rm(root, { recursive: true, force: true }))
const check = (file, expected, extra = {}) => verifyArtifact({ path: file, expected, workingDirectory: root, ...extra })

function pdf(text) {
  const stream = `BT /F1 12 Tf 20 100 Td (${text}) Tj ET`
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`]
  let value = '%PDF-1.4\n', offsets = [0]
  objects.forEach((object, i) => { offsets.push(Buffer.byteLength(value)); value += `${i + 1} 0 obj\n${object}\nendobj\n` })
  const xref = Buffer.byteLength(value)
  value += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(value)
}

test('D03 actual DOCX/PDF readback rejects existing but incorrect content and malformed containers', async () => {
  const zip = new JSZip()
  zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
  zip.file('word/document.xml', '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Artifact value 24</w:t></w:r></w:p></w:body></w:document>')
  await fs.writeFile(path.join(root, 'content.docx'), await zip.generateAsync({ type: 'nodebuffer' }))
  await fs.writeFile(path.join(root, 'content.pdf'), pdf('Artifact value 24'))
  for (const file of ['content.docx', 'content.pdf']) {
    const verified = await check(file, { includes: ['Artifact value 24'], excludes: ['value 99'] })
    assert.equal(verified.ok, true, verified.error)
    assert.equal(verified.scope, 'document-content')
    if (file.endsWith('.pdf')) assert.equal(verified.pages, 1)
    assert.equal((await check(file, { includes: ['Artifact value 99'] })).ok, false)
  }
  await fs.writeFile(path.join(root, 'broken.docx'), 'Artifact value 24')
  await fs.writeFile(path.join(root, 'broken.pdf'), 'Artifact value 24')
  assert.equal((await check('broken.docx', { includes: ['Artifact value 24'] })).ok, false)
  assert.equal((await check('broken.pdf', { includes: ['Artifact value 24'] })).ok, false)
})

test('D03 table checks compare consecutive rows, columns, numeric values and explicit worksheet names', async () => {
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Sample', 'Value'], ['A', 24], ['B', 31]]), 'Results')
  await fs.writeFile(path.join(root, 'values.xlsx'), XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }))
  assert.equal((await check('values.xlsx', { tables: [{ sheet: 'Results', rows: [['Sample', 'Value'], ['A', '24'], ['B', '31']] }] })).ok, true)
  for (const table of [{ sheet: 'Other', rows: [['A', '24']] }, { sheet: 'Results', rows: [['A', '99']] }, { rows: [['A', '24', 'extra']] }, { rows: [['B', '31'], ['A', '24']] }]) {
    assert.equal((await check('values.xlsx', { tables: [table] })).ok, false)
  }
})

test('D03 missing assertions, wrong hashes, size limits, binary text and cancellation fail explicitly', async () => {
  await fs.writeFile(path.join(root, 'plain.txt'), 'Unique artifact 24')
  const digest = createHash('sha256').update('Unique artifact 24').digest('hex')
  assert.equal((await check('plain.txt', { sha256: digest })).ok, true)
  for (const expected of [{}, { includes: [' '] }, { sha256: 'f'.repeat(64) }, { equals: 'Unique artifact 25' }]) assert.equal((await check('plain.txt', expected)).ok, false)
  assert.match((await check('plain.txt', { includes: ['Unique'] }, { maxBytes: 2 })).error, /上限/)
  const controller = new AbortController(); controller.abort(new Error('cancelled fixture'))
  assert.match((await check('plain.txt', { includes: ['Unique'] }, { signal: controller.signal })).error, /cancelled fixture/)
  await fs.writeFile(path.join(root, 'binary.txt'), 'Unique\0artifact')
  assert.equal((await check('binary.txt', { includes: ['Unique'] })).ok, false)
  assert.equal((await check('absent.txt', { includes: ['Unique'] })).ok, false)
})

test('D03 readback denies absolute/traversal paths outside the workspace and authorizes only the exact host-selected export', async () => {
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-artifact-outside-'))
  try {
    const selected = path.join(outside, 'selected.md')
    const unrelated = path.join(outside, 'unrelated.md')
    await fs.writeFile(selected, 'Host selected export content')
    await fs.writeFile(unrelated, 'Host selected export content')
    for (const file of [selected, path.relative(root, selected)]) {
      const report = await check(file, { includes: ['Host selected'] })
      assert.equal(report.ok, false)
      assert.equal(report.sha256, undefined, '拒绝路径必须发生在读取/哈希之前')
      assert.match(report.error, /工作区|越界|授权/)
    }
    const allowed = await check(selected, { includes: ['Host selected'] }, { authorizedExportPath: selected })
    assert.equal(allowed.ok, true, allowed.error)
    const denied = await check(unrelated, { includes: ['Host selected'] }, { authorizedExportPath: selected })
    assert.equal(denied.ok, false, '单个主线程选路不扩大相邻文件读取权')
    assert.equal(denied.sha256, undefined)
  } finally { await fs.rm(outside, { recursive: true, force: true }) }
})

test('D03 internal data and credential files are blocked even with an encompassing workspace or export authorization', async () => {
  const { dataRoot } = await import('../src/main/paths.ts')
  const internal = path.join(dataRoot(), 'artifact-boundary-private.json')
  await fs.mkdir(path.dirname(internal), { recursive: true })
  await fs.writeFile(internal, '{"fixture":"private fixture content"}')
  try {
    for (const extra of [{ workingDirectory: path.dirname(dataRoot()) }, { authorizedExportPath: internal }]) {
      const report = await check(internal, { includes: ['private fixture'] }, extra)
      assert.equal(report.ok, false)
      assert.equal(report.sha256, undefined)
      assert.match(report.error, /内部|数据目录|密钥|凭据/)
    }
    for (const relative of ['.env.json', 'credentials.json', '.ssh/auth.json', 'secrets.json']) {
      const file = path.join(root, relative)
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, '{"fixture":"private fixture content"}')
      const report = await check(file, { includes: ['private fixture'] }, { authorizedExportPath: file })
      assert.equal(report.ok, false, relative)
      assert.equal(report.sha256, undefined, relative)
      assert.match(report.error, /密钥|凭据|敏感/)
    }
  } finally { await fs.rm(internal, { force: true }) }
})

test('D03 workspace junctions cannot escape to external or internal data; host authorization cannot authorize a linked path', async () => {
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-artifact-links-'))
  const { dataRoot } = await import('../src/main/paths.ts')
  const internal = path.join(dataRoot(), 'linked-boundary.json')
  const links = [path.join(root, 'external-link'), path.join(root, 'internal-link')]
  try {
    await fs.writeFile(path.join(outside, 'linked.md'), 'Escaped fixture content')
    await fs.mkdir(path.dirname(internal), { recursive: true })
    await fs.writeFile(internal, 'Internal fixture content')
    await fs.symlink(outside, links[0], process.platform === 'win32' ? 'junction' : 'dir')
    await fs.symlink(dataRoot(), links[1], process.platform === 'win32' ? 'junction' : 'dir')
    for (const [file, extra] of [
      [path.join(links[0], 'linked.md'), {}],
      [path.join(links[0], 'linked.md'), { authorizedExportPath: path.join(links[0], 'linked.md') }],
      [path.join(links[1], 'linked-boundary.json'), {}]
    ]) {
      const report = await check(file, { includes: ['fixture content'] }, extra)
      assert.equal(report.ok, false)
      assert.equal(report.sha256, undefined)
      assert.match(report.error, /链接|工作区|越界|内部|数据目录/)
    }
  } finally {
    for (const link of links) await fs.unlink(link).catch(() => {})
    await fs.rm(internal, { force: true })
    await fs.rm(outside, { recursive: true, force: true })
  }
})

test('D03 invalid assertion values cannot be silently filtered into success', async () => {
  await fs.writeFile(path.join(root, 'strict.txt'), 'valid text')
  const result = await check('strict.txt', { includes: ['valid', 123] })
  assert.equal(result.ok, false, 'one malformed assertion must invalidate the request instead of disappearing')
})
