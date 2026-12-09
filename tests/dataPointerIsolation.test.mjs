import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { register } from './helpers/ts-loader.mjs'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-pointer-isolation-'))
process.env.XUESHU_DATA_ROOT = path.join(root, 'data')
register()
const { app } = await import('electron')
const { dataPointerPath, writeDataPointer } = await import('../src/main/paths.ts')
const { ensureDataDir } = await import('../src/main/config.ts')
const pointer = dataPointerPath()
const original = path.join(root, 'original-data')

app.isPackaged = true
await fs.mkdir(path.dirname(pointer), { recursive: true })
test.after(async () => { await fs.rm(root, { recursive: true, force: true }) })

test('隔离安装版初始化不改写已有的正式数据指针', async () => {
  await fs.writeFile(pointer, original, 'utf8')
  await ensureDataDir()
  assert.equal(await fs.readFile(pointer, 'utf8'), original)
  assert.equal((await fs.stat(path.join(root, 'data', 'sessions'))).isDirectory(), true)
})

test('隔离安装版初始化不创建缺失的正式数据指针', async () => {
  await fs.rm(pointer, { force: true })
  await ensureDataDir()
  await assert.rejects(fs.stat(pointer), { code: 'ENOENT' })
})

test('直接调用指针写入也不能把隔离数据根持久化到正式指针', async () => {
  await fs.writeFile(pointer, original, 'utf8')
  const target = path.join(root, 'unexpected-data')
  writeDataPointer(target)
  assert.equal(await fs.readFile(pointer, 'utf8'), original)
  await assert.rejects(fs.stat(target), { code: 'ENOENT' })
})

test('没有绝对路径覆盖时仍可正常保存数据指针', async () => {
  const saved = process.env.XUESHU_DATA_ROOT
  try {
    for (const override of ['', 'relative-test-data']) {
      process.env.XUESHU_DATA_ROOT = override
      const target = path.join(root, override ? 'relative-ignored' : 'normal-data')
      writeDataPointer(target)
      assert.equal(await fs.readFile(pointer, 'utf8'), target)
      assert.equal((await fs.stat(target)).isDirectory(), true)
    }
  } finally {
    process.env.XUESHU_DATA_ROOT = saved
  }
})
