import test from 'node:test'
import assert from 'node:assert/strict'

const { buildChangeSet, hashText, diffStat, changeSetSummary } = await import('../src/shared/changeSet.ts')

test('update：前后 hash 不同，diff 统计可审，undoToken 固定指向这次变更', () => {
  const change = buildChangeSet({
    tool: 'edit_file',
    kind: 'update',
    path: 'a.md',
    before: 'old line\nkeep',
    after: 'new line\nkeep',
    diff: '@@\n-old line\n+new line\n keep',
    backupPath: '/tmp/a.bak',
    id: 'cs1',
    now: 100
  })
  assert.equal(change.id, 'cs1')
  assert.equal(change.undoToken, 'undo:cs1')
  assert.equal(change.createdAt, 100)
  assert.notEqual(change.beforeHash, change.afterHash)
  assert.equal(change.beforeBytes, 13)
  assert.equal(change.afterBytes, 13)
  assert.equal(change.addedLines, 1)
  assert.equal(change.removedLines, 1)
  assert.equal(change.backupPath, '/tmp/a.bak')
})

test('create：before 为空，hash 仍可回滚（删除新建文件）', () => {
  const change = buildChangeSet({ tool: 'write_file', kind: 'create', path: 'new.md', before: '', after: 'hello', id: 'cs2' })
  assert.equal(change.kind, 'create')
  assert.equal(change.beforeBytes, 0)
  assert.equal(change.afterBytes, 5)
  assert.equal(change.backupPath, null)
  assert.equal(change.undoToken, 'undo:cs2')
})

test('move：fromPath 保留源路径，前后内容相同但身份是 move', () => {
  const change = buildChangeSet({
    tool: 'move_file',
    kind: 'move',
    path: 'b.md',
    fromPath: 'a.md',
    before: 'same',
    after: 'same',
    diff: 'a.md → b.md',
    id: 'cs3'
  })
  assert.equal(change.fromPath, 'a.md')
  assert.equal(change.beforeHash, change.afterHash)
  assert.match(changeSetSummary(change), /a\.md → b\.md/)
})

test('hash：同内容相同，不同内容不同；中文/空串安全', () => {
  assert.equal(hashText('你好'), hashText('你好'))
  assert.notEqual(hashText('你好'), hashText('你坏'))
  assert.equal(hashText(''), hashText(''))
})

test('diffStat：不把 +++ / --- 文件头算成增删行', () => {
  const stat = diffStat('--- a\n+++ b\n-old\n+new\n+again\n same')
  assert.deepEqual(stat, { added: 2, removed: 1 })
})

test('id 不传时唯一，生产路径不会撞', () => {
  const a = buildChangeSet({ tool: 'write_file', kind: 'create', path: 'a', before: '', after: '1' })
  const b = buildChangeSet({ tool: 'write_file', kind: 'create', path: 'a', before: '', after: '1' })
  assert.notEqual(a.id, b.id)
})
