import test from 'node:test'
import assert from 'node:assert/strict'

const { describeChange } = await import('../src/shared/confirmPreview.ts')

test('确认预览：改写给 -/+ 行', () => {
  const p = describeChange('edit_file', { path: 'a.md', from: '旧句', to: '新句' })
  assert.equal(p.hasPreview, true)
  assert.deepEqual(p.lines.map((l) => l.sign), ['-', '+'])
  assert.match(p.summary, /a\.md/)
})

test('确认预览：整份写入显示 + 行并报行数', () => {
  const p = describeChange('write_file', { path: 'b.md', content: '一\n二\n三' })
  assert.equal(p.summary.includes('3 行'), true)
  assert.equal(p.lines.every((l) => l.sign === '+'), true)
})

test('确认预览：命令原样列出', () => {
  const p = describeChange('run_command', { command: 'npm test' })
  assert.equal(p.hasPreview, true)
  assert.deepEqual(p.lines[0], { sign: '=', text: 'npm test' })
})

test('确认预览：没有可预览字段则回退', () => {
  const p = describeChange('mystery', {})
  assert.equal(p.hasPreview, false)
})
