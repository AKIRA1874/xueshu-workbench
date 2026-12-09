import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import * as XLSX from 'xlsx'
import { register } from './helpers/ts-loader.mjs'
register()
const { verifyArtifact } = await import('../src/main/artifactVerification.ts')
const { translationToDocx } = await import('../src/main/translateExport.ts')
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'academic-artifact-'))
after(async () => { await fs.rm(root, { force: true, recursive: true }) })
const verify = (file, expected, extra = {}) => verifyArtifact({ path: file, expected, workingDirectory: root, ...extra })

function pdfFixture(text) {
  const content = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const [i, object] of objects.entries()) { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${object}\nendobj\n` }
  const xref = Buffer.byteLength(pdf)
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map((value) => String(value).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf)
}

test('D03 DOCX validates ZIP and mammoth-extracted content; a file path alone, wrong expected text and corrupt containers fail', async () => {
  const file = path.join(root, 'bilingual.docx')
  const bytes = translationToDocx({ segments: ['Original source.'], out: ['实际译文：24个样本。'] }, 'dual')
  await fs.writeFile(file, bytes)
  const report = await verify(file, { includes: ['Original source.', '实际译文：24个样本。'], excludes: ['错误译文'] })
  assert.equal(report.ok, true, report.error)
  assert.equal(report.scope, 'document-content')
  assert.equal(report.sha256, createHash('sha256').update(bytes).digest('hex'))
  assert.ok(report.checks.some((check) => check.kind === 'zip' && check.ok))
  assert.equal((await verify(file, {})).ok, false)
  const wrong = await verify(file, { includes: ['不存在的内容'] })
  assert.equal(wrong.ok, false)
  assert.ok(wrong.checks.some((check) => check.kind === 'includes' && !check.ok))
  const corrupt = path.join(root, 'not-really-docx.docx')
  await fs.writeFile(corrupt, 'merely existing does not prove a valid DOCX')
  assert.equal((await verify(corrupt, { includes: ['merely'] })).ok, false)
  const require = createRequire(import.meta.url)
  const JSZip = createRequire(require.resolve('mammoth'))('jszip')
  const zip = new JSZip(); zip.file('word/document.xml', '<document/>')
  await fs.writeFile(corrupt, await zip.generateAsync({ type: 'nodebuffer' }))
  assert.match((await verify(corrupt, { includes: ['test'] })).error, /DOCX/)
})

test('D03 PDF actual parser extracts content and reports wrong content / scanned-empty pages as failures', async () => {
  const file = path.join(root, 'actual.pdf')
  await fs.writeFile(file, pdfFixture('Academic verification sample 24 households.'))
  const report = await verify(file, { includes: ['Academic verification', '24 households'] })
  assert.equal(report.ok, true, report.error)
  assert.equal(report.pages, 1)
  assert.equal((await verify(file, { includes: ['25 households'] })).ok, false)
  const empty = path.join(root, 'no-text.pdf')
  await fs.writeFile(empty, pdfFixture(''))
  assert.equal((await verify(empty, { includes: ['OCR not performed'] })).ok, false)
})

test('D03 text comparisons normalize whitespace but check SHA and full content; size/unsupported/cancelled reads fail explicitly', async () => {
  const file = path.join(root, 'content.md')
  const bytes = Buffer.from('标题\n\n 样本 24 户。\n')
  await fs.writeFile(file, bytes)
  assert.equal((await verify(file, { equals: '标题 样本 24 户。', sha256: createHash('sha256').update(bytes).digest('hex') })).ok, true)
  assert.equal((await verify(file, { sha256: '0'.repeat(64) })).ok, false)
  assert.equal((await verify(file, { includes: ['24'], excludes: ['样本'] })).ok, false)
  assert.equal((await verify(file, { includes: ['24'] }, { maxBytes: 2 })).ok, false)
  const controller = new AbortController(); controller.abort('user cancelled')
  assert.equal((await verify(file, { includes: ['24'] }, { signal: controller.signal })).ok, false)
  const script = path.join(root, 'not-executed.sh')
  await fs.writeFile(script, 'printf untrusted')
  assert.match((await verify(script, { includes: ['untrusted'] })).error, /不执行 shell/)
})

test('D03 CSV/TSV/XLSX compare real contiguous table cells, sheet names and numbers rather than accepting file existence', async () => {
  const rows = [['group', 'households'], ['treatment', '24'], ['control', '25']]
  const csv = path.join(root, 'data.csv')
  const tsv = path.join(root, 'data.tsv')
  await fs.writeFile(csv, rows.map((row) => row.join(',')).join('\n'))
  await fs.writeFile(tsv, rows.map((row) => row.join('\t')).join('\n'))
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), 'Results')
  const xlsx = path.join(root, 'data.xlsx')
  await fs.writeFile(xlsx, XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }))
  for (const file of [csv, tsv, xlsx]) {
    const expected = { tables: [{ rows }] }
    assert.equal((await verify(file, expected)).ok, true, file)
    assert.equal((await verify(file, { tables: [{ rows: [['treatment', '999']] }] })).ok, false)
  }
  assert.equal((await verify(xlsx, { tables: [{ sheet: 'Results', rows }] })).ok, true)
  assert.equal((await verify(xlsx, { tables: [{ sheet: 'Wrong', rows }] })).ok, false)
})
