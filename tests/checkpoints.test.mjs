import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { CheckpointStore, restoreChange, revertChangeHunks } = await import('../src/main/checkpointStore.ts')
const { buildChangeSet, hashText } = await import('../src/shared/changeSet.ts')
const { writeTextAtomic, moveFileAtomic } = await import('../src/main/atomic.ts')

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'checkpoint-test-'))
const store = new CheckpointStore(path.join(tmp, 'checkpoints.jsonl'))

test('checkpoint：append 后能按 session 读回，别的 session 不串', async () => {
  const change = buildChangeSet({ tool: 'write_file', kind: 'create', path: 'x', before: '', after: '1', id: 'c1' })
  await store.append({
    id: 'cp1',
    sessionId: 's1',
    seq: 7,
    toolCallId: 't1',
    tool: 'write_file',
    at: 1,
    change
  })
  await store.append({
    id: 'cp2',
    sessionId: 's2',
    seq: 8,
    toolCallId: 't2',
    tool: 'write_file',
    at: 2,
    change
  })
  assert.equal((await store.list('s1')).length, 1)
  assert.equal((await store.last('s1'))?.seq, 7)
  assert.equal((await store.list('s2')).length, 1)
})

test('restore update：当前文件仍是 afterHash 时，用备份还原到 beforeHash', async () => {
  const f = path.join(tmp, 'update.txt')
  const bak = path.join(tmp, 'update.bak')
  await fs.writeFile(f, 'old')
  await fs.copyFile(f, bak)
  const change = buildChangeSet({
    tool: 'edit_file',
    kind: 'update',
    path: f,
    before: 'old',
    after: 'new',
    backupPath: bak,
    id: 'u1'
  })
  await writeTextAtomic(f, 'new', { bak: false })
  const result = await restoreChange(change)
  assert.equal(result.ok, true)
  assert.equal(await fs.readFile(f, 'utf8'), 'old')
})

test('restore update：用户改过之后拒绝覆盖，文件保持原样', async () => {
  const f = path.join(tmp, 'tamper.txt')
  const bak = path.join(tmp, 'tamper.bak')
  await fs.writeFile(f, 'old')
  await fs.copyFile(f, bak)
  const change = buildChangeSet({
    tool: 'edit_file',
    kind: 'update',
    path: f,
    before: 'old',
    after: 'new',
    backupPath: bak,
    id: 'u2'
  })
  await fs.writeFile(f, 'user changed')
  const result = await restoreChange(change)
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /拒绝/)
  assert.equal(await fs.readFile(f, 'utf8'), 'user changed')
})

test('restore create：删除本次新建文件；若文件被改过则拒绝', async () => {
  const f = path.join(tmp, 'created.txt')
  const change = buildChangeSet({ tool: 'write_file', kind: 'create', path: f, before: '', after: 'new', id: 'c2' })
  await writeTextAtomic(f, 'new', { bak: false })
  assert.equal((await restoreChange(change)).ok, true)
  await assert.rejects(() => fs.stat(f))

  const g = path.join(tmp, 'created-2.txt')
  const change2 = buildChangeSet({ tool: 'write_file', kind: 'create', path: g, before: '', after: 'new', id: 'c3' })
  await fs.writeFile(g, 'tampered')
  const result = await restoreChange(change2)
  assert.equal(result.ok, false)
  assert.equal(await fs.readFile(g, 'utf8'), 'tampered')
})

test('restore move：把目标移回源；目标原本存在时恢复被覆盖的备份', async () => {
  const from = path.join(tmp, 'move-from.txt')
  const to = path.join(tmp, 'move-to.txt')
  await fs.writeFile(from, 'payload')
  await fs.writeFile(to, 'old target')
  const bak = path.join(tmp, 'move-target.bak')
  await fs.copyFile(to, bak)
  const change = buildChangeSet({
    tool: 'move_file',
    kind: 'move',
    path: to,
    fromPath: from,
    before: 'payload',
    after: 'payload',
    backupPath: bak,
    id: 'm1'
  })
  await fs.unlink(to)
  await moveFileAtomic(from, to)
  const result = await restoreChange(change)
  assert.equal(result.ok, true)
  assert.equal(await fs.readFile(from, 'utf8'), 'payload')
  assert.equal(await fs.readFile(to, 'utf8'), 'old target')
})

test('A-04 部分撤销后再全部撤销：文件与最初内容逐字一致（新账以原始备份为基线）', async () => {
  const dir = path.join(tmp, 'a04')
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, 'doc.txt')
  const bak = path.join(dir, 'doc.bak')
  const lines = (...xs) => xs.join('\n')
  const original = lines('一', '二', '三', '四', '五', '六', '七', '八', '九', '十')
  const edited = lines('1', '二', '三', '四', '五', '六', '七', '八', '九', '10')
  const mixed = lines('一', '二', '三', '四', '五', '六', '七', '八', '九', '10')
  await fs.writeFile(bak, original, 'utf8')
  await fs.writeFile(file, edited, 'utf8')
  const change = buildChangeSet({ tool: 'edit_file', kind: 'update', path: file, before: original, after: edited, backupPath: bak })
  assert.equal(change.hunks.length, 2)

  // 先只撤第一处
  const first = await revertChangeHunks(change, [0])
  assert.equal(first.ok, true)
  assert.equal(first.remaining, 1)
  assert.equal(await fs.readFile(file, 'utf8'), mixed)
  // 新账的基线是最初的内容，不是撤了一半的中间态；剩下的那一块才是它要撤的
  assert.equal(first.change.beforeHash, hashText(original))
  assert.equal(first.change.afterHash, hashText(mixed))
  assert.equal(first.change.hunks.length, 1)
  // 剩下这一块要撤的是第二处改动（「十」→「10」），方向没有反
  assert.deepEqual(first.change.hunks[0].newLines.slice(-1), ['10'])
  assert.deepEqual(first.change.hunks[0].oldLines.slice(-1), ['十'])
  assert.equal(first.change.backupPath, bak)

  // 再点「全部撤销」：回到最初内容。以中间态为基线时会退回「两处都改过」，正是这个缺陷
  const second = await restoreChange(first.change)
  assert.equal(second.ok, true, second.error)
  assert.equal(await fs.readFile(file, 'utf8'), original)

  // 另一条路径：剩下的块也用逐块撤销撤掉 → 明确标记已撤干净，不再给出可撤销的账
  await fs.writeFile(file, edited, 'utf8')
  const again1 = await revertChangeHunks(change, [0])
  const again2 = await revertChangeHunks(again1.change, [0])
  assert.equal(again2.ok, true, again2.error)
  assert.equal(again2.remaining, 0)
  assert.equal(again2.reverted, true)
  assert.equal(again2.change, undefined)
  assert.equal(await fs.readFile(file, 'utf8'), original)

  // 撤过一块之后用户手改了文件：再撤必须拒绝，不覆盖用户补的内容
  await fs.writeFile(file, edited, 'utf8')
  const part = await revertChangeHunks(change, [0])
  const touched = `${mixed}\n用户补的一行\n`
  await fs.writeFile(file, touched, 'utf8')
  const refused = await revertChangeHunks(part.change, [0])
  assert.equal(refused.ok, false)
  assert.match(refused.error ?? '', /拒绝覆盖/)
  assert.equal(await fs.readFile(file, 'utf8'), touched)
})

test('A-05 撤销 update 按字节恢复：原件是二进制时，恢复后与原件逐字节一致', async () => {
  const dir = path.join(tmp, 'a05-update')
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, 'figure.png')
  const bak = path.join(dir, 'figure.bak')
  // PNG 魔数 + 一段非 UTF-8 的字节：经 utf-8 解码再编码，0x89 会变成 EF BF BD
  const original = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x80, 0xbf, 0x00, 0x7f, 0xc3])
  await fs.writeFile(bak, original)
  await fs.writeFile(file, '被模型写成了文本')
  const change = buildChangeSet({
    tool: 'write_file',
    kind: 'update',
    path: file,
    before: original.toString('utf-8'),
    after: '被模型写成了文本',
    backupPath: bak
  })
  const res = await restoreChange(change)
  assert.equal(res.ok, true, res.error)
  assert.ok((await fs.readFile(file)).equals(original), '恢复后的文件应与原件逐字节一致')
  assert.ok((await fs.readFile(bak)).equals(original), '备份原件本身不能被动过')
})
