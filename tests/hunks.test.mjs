import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { diffHunks, revertHunks } = await import('../src/shared/hunks.ts')
const { buildChangeSet } = await import('../src/shared/changeSet.ts')
const { revertChangeHunks } = await import('../src/main/checkpointStore.ts')

test('多个远离的改块拆成多个 hunk，撤销其中一块只还原那一块', () => {
  const before = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].join('\n')
  const after = ['a', 'B', 'c', 'd', 'e', 'f', 'G', 'h'].join('\n')
  const hunks = diffHunks(before, after, 1)
  assert.equal(hunks.length, 2)
  const partial = revertHunks(after, hunks, [0])
  assert.equal(partial, ['a', 'b', 'c', 'd', 'e', 'f', 'G', 'h'].join('\n'))
  assert.equal(revertHunks(after, hunks, [0, 1]), before)
})

test('开头插入与结尾删除都能定位', () => {
  const before = ['x', 'y'].join('\n')
  const after = ['0', 'x', 'y'].join('\n')
  const h = diffHunks(before, after, 1)
  assert.equal(revertHunks(after, h, [0]), before)
  const del = diffHunks(['x', 'y', 'z'].join('\n'), ['x', 'y'].join('\n'), 1)
  assert.equal(revertHunks(['x', 'y'].join('\n'), del, [0]), ['x', 'y', 'z'].join('\n'))
})

test('checkpoint 逐块回退：只撤第一块，文件变成混合态，并返回新的变更账', async () => {
  const dir = path.join(os.tmpdir(), `hemao-hunk-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, 'a.txt')
  const backup = path.join(dir, 'a.bak')
  const before = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n'].join('\n')
  const after = ['a', 'B', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'K', 'l', 'm', 'n'].join('\n')
  await fs.writeFile(backup, before, 'utf-8')
  await fs.writeFile(file, after, 'utf-8')
  const change = buildChangeSet({ tool: 'edit_file', kind: 'update', path: file, before, after, backupPath: backup })
  assert.equal(change.hunks.length, 2)
  const r = await revertChangeHunks(change, [0])
  assert.equal(r.ok, true)
  assert.equal(await fs.readFile(file, 'utf-8'), ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'K', 'l', 'm', 'n'].join('\n'))
  assert.equal(r.remaining, 1)
  assert.equal(r.change?.kind, 'update')
  await fs.rm(dir, { recursive: true, force: true })
})
