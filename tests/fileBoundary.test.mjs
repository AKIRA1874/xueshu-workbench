/**
 * A-02 / A-05：两条写入边界。
 * - 应用内部存储：只许写数据目录与缓存目录（原有行为不变）；
 * - 助手替用户做文件操作：用户工作目录放行，黑猫自己的数据目录禁入；撤销走同一条边界。
 * 数据根与工作目录是分开的两个临时目录——验收条件就是「在普通工作目录里写入」。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { register, srcUrl } from './helpers/ts-loader.mjs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-boundary-'))
process.env.XUESHU_DATA_ROOT = path.join(tmp, 'data')
register()

const paths = await import(srcUrl('main/paths.ts'))
const { installWriteGuard } = await import(srcUrl('main/writeGuard.ts'))
const { asUserFileOperation, stageTextWrite } = await import(srcUrl('main/atomic.ts'))
const { createEditFileTool, createMoveFileTool, createWriteFileTool } = await import(srcUrl('engine/fileTools.ts'))
const { restoreChange } = await import(srcUrl('main/checkpointStore.ts'))
const { sha256Bytes } = await import(srcUrl('main/fileHash.ts'))

installWriteGuard()

const workspace = path.join(tmp, 'workspace')
await fs.mkdir(workspace, { recursive: true })
const dataDir = paths.dataRoot()
const ctx = { roots: [workspace], backupDir: path.join(dataDir, 'backups') }
const writeTool = createWriteFileTool(ctx)
const editTool = createEditFileTool(ctx)
const moveTool = createMoveFileTool(ctx)

const textOf = (r) => r.content.map((b) => b.text ?? '').join('\n')
/** 应用内部存储的一次落盘：暂存 + 提交（stageTextWrite 只负责暂存） */
const put = async (file, text) => (await stageTextWrite(file, text)).commit()
const run = async (tool, args) => tool.execute(`t-${Math.random().toString(36).slice(2, 6)}`, args)

test('应用内部存储的边界不变：数据目录可写，工作目录仍被拒', async () => {
  await put(path.join(dataDir, 'internal.json'), '{"ok":true}')
  assert.equal(await fs.readFile(path.join(dataDir, 'internal.json'), 'utf8'), '{"ok":true}')
  await assert.rejects(() => stageTextWrite(path.join(workspace, 'by-app.txt'), 'x'), /越界写入/)
  await assert.rejects(() => fs.access(path.join(workspace, 'by-app.txt')))
})

test('A-02 助手 write_file 在默认工作目录成功，并留下可撤销的变更账', async () => {
  const file = path.join(workspace, 'notes', 'draft.md')
  const r = await run(writeTool, { path: file, content: '# 草稿\n第一段。' })
  assert.notEqual(r.isError, true, textOf(r))
  assert.equal(await fs.readFile(file, 'utf8'), '# 草稿\n第一段。')
  assert.equal(r.structuredContent.change.kind, 'create')
  assert.match(textOf(r), /已写入/)
})

test('A-02 助手向数据目录写文件、改文件、挪走文件都被拒，数据目录里不会多出任何东西', async () => {
  const before = await fs.readdir(dataDir, { recursive: true }).catch(() => [])
  const target = path.join(dataDir, 'sessions', 'p-Injected.json')
  const w = await run(writeTool, { path: target, content: '{"title":"被助手写进来的"}' })
  assert.equal(w.isError, true, '写入数据目录应被拒')
  assert.match(textOf(w), /数据目录/)
  await assert.rejects(() => fs.access(target))

  const e = await run(editTool, { path: path.join(dataDir, 'internal.json'), old_string: 'true', new_string: 'false' })
  assert.equal(e.isError, true, '修改数据目录应被拒')
  assert.equal(await fs.readFile(path.join(dataDir, 'internal.json'), 'utf8'), '{"ok":true}')

  const m = await run(moveTool, { source: path.join(dataDir, 'internal.json'), target: path.join(workspace, 'stolen.json') })
  assert.equal(m.isError, true, '把文件从数据目录挪走应被拒')
  await assert.rejects(() => fs.access(path.join(workspace, 'stolen.json')))

  const after = await fs.readdir(dataDir, { recursive: true }).catch(() => [])
  assert.deepEqual(after.sort(), before.sort())
})

test('A-02 edit_file 在工作目录可用，撤销逐步回到最初状态', async () => {
  const file = path.join(workspace, 'paper.txt')
  const created = await run(writeTool, { path: file, content: '版本一\n第二行\n' })
  assert.notEqual(created.isError, true, textOf(created))
  const edited = await run(editTool, { path: file, old_string: '版本一', new_string: '版本二' })
  assert.notEqual(edited.isError, true, textOf(edited))
  assert.equal(await fs.readFile(file, 'utf8'), '版本二\n第二行\n')

  // 撤销改文件：回到写入后的内容
  const undoEdit = await restoreChange(edited.structuredContent.change)
  assert.equal(undoEdit.ok, true, undoEdit.error)
  assert.equal(await fs.readFile(file, 'utf8'), '版本一\n第二行\n')
  // 撤销建文件：新建的文件被删掉
  const undoCreate = await restoreChange(created.structuredContent.change)
  assert.equal(undoCreate.ok, true, undoCreate.error)
  await assert.rejects(() => fs.access(file))
})

test('A-05 覆盖移动一个 PDF 后撤销：两个文件都与原件逐字节一致', async () => {
  const dir = path.join(workspace, 'move')
  await fs.mkdir(dir, { recursive: true })
  const source = path.join(dir, 'new.pdf')
  const target = path.join(dir, 'old.pdf')
  // 89504E47 开头 + 一段不可能合法的 UTF-8 序列：只要经过一次文本解码就会变
  const pdfNew = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x9d])
  const pdfOld = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0xc2, 0x81])
  await fs.writeFile(source, pdfNew)
  await fs.writeFile(target, pdfOld)

  const r = await run(moveTool, { source, target, overwrite: true })
  assert.notEqual(r.isError, true, textOf(r))
  assert.equal((await fs.readFile(target)).equals(pdfNew), true, '移动后目标应是被移过来的文件')
  await assert.rejects(() => fs.access(source))
  const change = r.structuredContent.change
  assert.equal(change.kind, 'move')
  assert.equal(change.afterSha256, sha256Bytes(pdfNew))
  assert.equal(change.backupSha256, sha256Bytes(pdfOld))

  const undone = await restoreChange(change)
  assert.equal(undone.ok, true, undone.error)
  assert.ok((await fs.readFile(source)).equals(pdfNew), '移回源路径的文件应与原件逐字节一致')
  assert.ok((await fs.readFile(target)).equals(pdfOld), '被覆盖的目标应与原件逐字节一致')
})

test('A-05 移动后的文件被改过就拒绝移回；备份坏了也拒绝，文件原地不动', async () => {
  const dir = path.join(workspace, 'move-tamper')
  await fs.mkdir(dir, { recursive: true })
  const mk = (n) => path.join(dir, n)
  const a = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0xff])
  const b = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0a, 0x0b, 0xfe])

  await fs.writeFile(mk('s1.bin'), a)
  await fs.writeFile(mk('t1.bin'), b)
  const r1 = await run(moveTool, { source: mk('s1.bin'), target: mk('t1.bin'), overwrite: true })
  const changed = Buffer.concat([a, Buffer.from([0x33])])
  await fs.writeFile(mk('t1.bin'), changed)
  const u1 = await restoreChange(r1.structuredContent.change)
  assert.equal(u1.ok, false)
  assert.match(u1.error ?? '', /又被修改/)
  assert.ok((await fs.readFile(mk('t1.bin'))).equals(changed), '拒绝时文件原地不动')
  await assert.rejects(() => fs.access(mk('s1.bin')))

  await fs.writeFile(mk('s2.bin'), a)
  await fs.writeFile(mk('t2.bin'), b)
  const r2 = await run(moveTool, { source: mk('s2.bin'), target: mk('t2.bin'), overwrite: true })
  const backup = r2.structuredContent.change.backupPath
  await fs.writeFile(backup, Buffer.from('备份被改坏了'))
  const u2 = await restoreChange(r2.structuredContent.change)
  assert.equal(u2.ok, false)
  assert.match(u2.error ?? '', /字节哈希不一致/)
  assert.ok((await fs.readFile(mk('t2.bin'))).equals(a), '备份核对不过就不动文件')
  await assert.rejects(() => fs.access(mk('s2.bin')))
})

test('用户文件边界只在「替用户操作」的代码里生效，不影响应用内部存储', async () => {
  await assert.rejects(
    () => asUserFileOperation(() => put(path.join(dataDir, 'by-user-scope.json'), 'x')),
    /数据目录/
  )
  // 出了用户文件范围，同一条路径又回到「应用内部存储」的规则
  await put(path.join(dataDir, 'by-app-again.json'), 'x')
  await fs.rm(path.join(dataDir, 'by-app-again.json'), { force: true })
})

test.after(() => fs.rm(tmp, { recursive: true, force: true }))
