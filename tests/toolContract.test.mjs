import { test } from 'node:test'
import assert from 'node:assert/strict'

const { applyToolContract, contractFor } = await import('../src/engine/toolContract.ts')

test('只读工具：第一次失败后自动重试一次，第二次成功照常返回', async () => {
  let n = 0
  const tool = {
    name: 'read_file',
    label: '读文件',
    execute: async () => {
      n += 1
      return n === 1
        ? { content: [{ type: 'text', text: '临时失败' }], isError: true }
        : { content: [{ type: 'text', text: '读到了' }] }
    }
  }
  const wrapped = applyToolContract(tool)
  const r = await wrapped.execute('c1', { path: 'x' })
  assert.equal(n, 2)
  assert.equal(r.isError, undefined)
  assert.equal(r.content[0].text, '读到了')
})

test('写工具不自动重试：失败一次就返回，不重复落盘', async () => {
  let n = 0
  const tool = {
    name: 'write_file',
    execute: async () => {
      n += 1
      throw new Error('磁盘满')
    }
  }
  const wrapped = applyToolContract(tool)
  const r = await wrapped.execute('c1', { path: 'x', content: 'y' })
  assert.equal(n, 1)
  assert.equal(r.isError, true)
  assert.match(r.content[0].text, /磁盘满/)
})

test('异常归一：execute 抛错也变成 isError 结果，不把异常漏给上层', async () => {
  const tool = {
    name: 'read_file',
    execute: async () => {
      throw new Error('boom')
    }
  }
  const wrapped = applyToolContract(tool)
  const r = await wrapped.execute('c1', {})
  assert.equal(r.isError, true)
  assert.match(r.content[0].text, /boom/)
})

test('契约表：读工具可重试，写/长任务工具不重试，schema 字段原样保留', () => {
  assert.equal(contractFor('read_file').retries, 1)
  assert.equal(contractFor('write_file').retries, 0)
  assert.equal(contractFor('run_code').sideEffect, true)
  const tool = { name: 'read_file', label: '读文件', description: '读取全文', execute: async () => ({}) }
  const wrapped = applyToolContract(tool)
  assert.equal(wrapped.label, '读文件')
  assert.equal(wrapped.description, '读取全文')
})
