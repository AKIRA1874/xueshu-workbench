import test from 'node:test'
import assert from 'node:assert/strict'

const { ok, fail, okImage } = await import('../src/shared/toolResult.ts')

test('ok：content 一段 text，details 与 structuredContent 同一份', () => {
  const r = ok('文件：a.txt', { path: 'a.txt', size: 3 })
  assert.equal(r.isError, undefined)
  assert.deepEqual(r.content, [{ type: 'text', text: '文件：a.txt' }])
  assert.deepEqual(r.details, { path: 'a.txt', size: 3 })
  assert.deepEqual(r.structuredContent, { path: 'a.txt', size: 3 })
})

test('fail：必须带 isError 且正文不为空', () => {
  const r = fail('读取失败：路径为空')
  assert.equal(r.isError, true)
  assert.equal(r.content[0].text, '读取失败：路径为空')
  assert.equal(r.structuredContent.error, '读取失败：路径为空')
  const empty = fail('')
  assert.equal(empty.isError, true)
  assert.match(empty.content[0].text, /没有给出原因/)
})

test('okImage：text 块 + image 块，视觉模型能直接看到图', () => {
  const r = okImage('图片：a.png', { data: 'AAA', mimeType: 'image/png' }, { bytes: 3 })
  assert.equal(r.content.length, 2)
  assert.equal(r.content[1].type, 'image')
  assert.equal(r.content[1].mimeType, 'image/png')
  assert.equal(r.content[1].data, 'AAA')
  assert.equal(r.details.bytes, 3)
})
