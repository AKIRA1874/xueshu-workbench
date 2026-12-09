import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import mammoth from 'mammoth'
import { DOMParser } from '@xmldom/xmldom'
import { register } from './helpers/ts-loader.mjs'
register()
const { translationToDocx } = await import('../src/main/translateExport.ts')
const require = createRequire(import.meta.url)
const JSZip = createRequire(require.resolve('mammoth'))('jszip')
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const content = {
  segments: ['Source <one> & [1].', 'Second original paragraph.', 'Third original paragraph.'],
  out: ['译文 <一> & [1]。\n同一段的第二行。', '', '第三段译文。😀']
}
async function unpack(buffer) {
  const zip = await JSZip.loadAsync(buffer, { checkCRC32: true })
  const errors = []
  const parser = new DOMParser({ onError: (level, message) => errors.push(`${level}: ${message}`) })
  for (const name of Object.keys(zip.files).filter((name) => /\.xml$|\.rels$/.test(name))) {
    parser.parseFromString(await zip.file(name).async('string'), 'application/xml')
  }
  assert.deepEqual(errors, [], '每个 OOXML 部件必须能作为 XML 解析')
  const doc = parser.parseFromString(await zip.file('word/document.xml').async('string'), 'application/xml')
  const paras = Array.from(doc.getElementsByTagNameNS(W, 'p'))
  return { zip, doc, paras }
}

test('C-03 单语 DOCX：独立 ZIP/CRC 与 Mammoth 文本回读通过，空段不挤掉后续译文', async () => {
  const buffer = translationToDocx(content, 'mono')
  const { zip, doc, paras } = await unpack(buffer)
  assert.ok(zip.file('[Content_Types].xml'))
  assert.ok(zip.file('_rels/.rels'))
  assert.equal(paras.length, content.segments.length)
  assert.deepEqual(paras.map((p) => p.textContent), content.out.map((s) => s.replace(/\n/g, '')))
  assert.equal(doc.getElementsByTagNameNS(W, 'br').length, 1, '段内换行保留为换行，不重切段')
  const got = await mammoth.extractRawText({ buffer })
  assert.ok(got.value.includes('第三段译文。😀'))
  assert.ok(!got.value.includes('Third original'))
})

test('C-03 双语 DOCX：每段原文后紧跟对应译文，空译槽保留，特殊字符原样回读', async () => {
  const buffer = translationToDocx(content, 'dual')
  const { paras } = await unpack(buffer)
  assert.equal(paras.length, content.segments.length * 2)
  for (let i = 0; i < content.segments.length; i++) {
    assert.equal(paras[i * 2].textContent, content.segments[i])
    assert.equal(paras[i * 2 + 1].textContent, content.out[i].replace(/\n/g, ''))
    assert.equal(paras[i * 2].getElementsByTagNameNS(W, 'pStyle')[0].getAttributeNS(W, 'val'), 'Source')
    assert.equal(paras[i * 2 + 1].getElementsByTagNameNS(W, 'pStyle')[0].getAttributeNS(W, 'val'), 'Translation')
  }
  const got = await mammoth.extractRawText({ buffer })
  assert.ok(got.value.indexOf('Third original') < got.value.indexOf('第三段译文'))
})

test('C-03 XML 1.0 禁用字符被清理，合法补充平面字符和制表符保留', async () => {
  const { paras } = await unpack(translationToDocx({
    segments: ['Source\u0000\uFFFE\uFFFF\uD800'],
    out: ['译文\u000B\uFFFE\uFFFF\uDC00\t😀𠮷']
  }, 'dual'))
  assert.deepEqual(paras.map((p) => p.textContent), ['Source', '译文\t😀𠮷'])
})

test('C-03 旧稿多余译文尾段不丢；空文档和错误模式明确拒绝', async () => {
  const { paras } = await unpack(translationToDocx({ segments: ['source'], out: ['译文', '旧稿尾段'] }, 'dual'))
  assert.deepEqual(paras.map((p) => p.textContent), ['source', '译文', '', '旧稿尾段'])
  assert.throws(() => translationToDocx({ segments: [], out: [] }), /没有可导出/)
  assert.throws(() => translationToDocx(content, 'wrong'), /不支持/)
})
