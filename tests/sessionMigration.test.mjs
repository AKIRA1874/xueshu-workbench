import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { register } from './helpers/ts-loader.mjs'

register()
const { default: SessionMigration } = await import('../src/renderer/src/SessionMigration.tsx')
const { Select } = await import('../src/renderer/src/ui.tsx')
const noop = () => {}
const deferred = () => { let resolve; let reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const row = (id) => ({ id, title: `会话 ${id}`, messageCount: 2 })
const result = (overrides = {}) => ({
  ok: true, sessionId: 'old', status: 'converted', phase: 'commit', hostRev: 3, hostSha256: 'a'.repeat(64),
  sdk: { revision: 1, sha256: 'b'.repeat(64), originalSha256: 'c'.repeat(64) }, requiresReopen: true,
  preservation: ['Exact original bytes retained'], limitations: ['No new history allowed'], ...overrides
})
function nodes(root) {
  if (Array.isArray(root)) return root.flatMap(nodes)
  if (!React.isValidElement(root)) return []
  if (root.type === Select) return nodes(Select(root.props))
  return [root, ...nodes(root.props.children)]
}
const find = (root, predicate) => {
  const found = nodes(root).filter(predicate)
  assert.equal(found.length, 1)
  return found[0]
}
const button = (page, label) => find(page.tree, (n) => n.type === 'button' && n.props.children === label)
const select = (page) => find(page.tree, (n) => n.type === 'select')
const dialog = (page) => nodes(page.tree).find((n) => n.props.role === 'alertdialog')
const markup = (page) => renderToStaticMarkup(page.tree)
function mount(t, options = {}) {
  const previousWindow = globalThis.window
  const calls = { list: t.mock.fn(async () => [row('active'), row('old'), row('other')]), migrate: t.mock.fn(async () => result()), export: t.mock.fn(async () => result({ status: 'exported', phase: 'export', filePath: 'isolated/export.json' })) }
  const api = { listSessions: calls.list, migratePiSession: calls.migrate, exportPiSessionToFile: calls.export, ...options.api }
  globalThis.window = { api }
  const slots = [], effects = []
  const props = { activeId: 'active', busy: false, revision: 1, onChanged: t.mock.fn(), ...options.props }
  let index = 0, dirty = true, tree
  const hooks = {
    useState(initial) {
      const i = index++
      slots[i] ??= { value: typeof initial === 'function' ? initial() : initial }
      const slot = slots[i]
      slot.set ??= (update) => { const value = typeof update === 'function' ? update(slot.value) : update; if (!Object.is(value, slot.value)) dirty = true; slot.value = value }
      return [slot.value, slot.set]
    },
    useRef(initial) { const i = index++; slots[i] ??= { current: initial }; return slots[i] },
    useEffect(fn, deps) {
      const i = index++, prior = slots[i]
      if (!prior || deps.some((dep, j) => !Object.is(dep, prior.deps[j]))) {
        slots[i] = { deps, cleanup: prior?.cleanup }
        effects.push(() => { slots[i].cleanup?.(); slots[i].cleanup = fn() })
      }
    }
  }
  t.after(() => {
    for (const slot of slots) slot.cleanup?.()
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  })
  async function settle() {
    await new Promise(setImmediate)
    for (let pass = 0; dirty; pass++) {
      assert.ok(pass < 30)
      index = 0; dirty = false
      const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE, prior = internals.H
      internals.H = hooks
      try { tree = SessionMigration(props) } finally { internals.H = prior }
      for (const effect of effects.splice(0)) effect()
      await new Promise(setImmediate)
    }
  }
  const page = {
    get tree() { return tree }, props, calls, settle,
    async update(values) { Object.assign(props, values); dirty = true; await settle() },
    async choose(id) { select(page).props.onChange({ target: { value: id } }); await settle() },
    async click(label) { const node = button(page, label); assert.equal(Boolean(node.props.disabled), false, label); await node.props.onClick(); await settle() }
  }
  return page
}

test('迁移入口自行读取会话、排除当前会话；无选择及忙碌时禁用所有操作', async (t) => {
  const page = mount(t)
  await page.settle()
  assert.equal(page.calls.list.mock.callCount(), 1)
  assert.equal(select(page).props['aria-label'], '迁移会话')
  assert.ok(select(page).props.className.split(/\s+/).includes('ui-select'))
  assert.deepEqual(nodes(select(page)).filter((n) => n.type === 'option').map((n) => n.props.value), ['', 'old', 'other'])
  for (const label of ['转换旧会话', '保全导出…', '安全回滚']) assert.equal(button(page, label).props.disabled, true)
  await page.choose('old')
  assert.equal(button(page, '转换旧会话').props.disabled, false)
  assert.equal(button(page, '安全回滚').props.disabled, true)
  await page.update({ busy: true })
  assert.equal(select(page).props.disabled, true)
  await button(page, '保全导出…').props.onClick()
  assert.equal(page.calls.export.mock.callCount(), 0)
  assert.match(markup(page), /忙碌中/)
})

test('转换要求产品内确认；取消不调用，确认只转换选中会话并报告阶段及保全结果', async (t) => {
  const page = mount(t)
  await page.settle(); await page.choose('old'); await page.click('转换旧会话')
  assert.ok(dialog(page)); assert.equal(page.calls.migrate.mock.callCount(), 0)
  assert.match(renderToStaticMarkup(dialog(page)), /原始文件将保留/)
  await page.click('取消')
  assert.equal(dialog(page), undefined)
  await page.click('转换旧会话'); await page.click('确认转换')
  assert.deepEqual(page.calls.migrate.mock.calls[0].arguments, [{ sessionId: 'old', action: 'convert' }])
  assert.equal(page.props.onChanged.mock.callCount(), 1)
  assert.match(markup(page), /转换完成.*提交转换/)
  assert.match(markup(page), /Exact original bytes retained/)
  assert.equal(button(page, '安全回滚').props.disabled, false)
})

test('回滚必须确认，并发送最近成功结果的完整版本与指纹', async (t) => {
  const migrate = t.mock.fn(async (req) => result(req.action === 'rollback' ? { status: 'rolled-back', phase: 'rollback' } : { status: 'already-pi' }))
  const page = mount(t, { api: { migratePiSession: migrate } })
  await page.settle(); await page.choose('old'); await page.click('转换旧会话'); await page.click('确认转换')
  await page.click('安全回滚')
  assert.match(renderToStaticMarkup(dialog(page)), /没有新增历史/)
  assert.equal(migrate.mock.callCount(), 1)
  await page.click('确认回滚')
  assert.deepEqual(migrate.mock.calls[1].arguments[0], { sessionId: 'old', action: 'rollback', expected: { hostRev: 3, hostSha256: 'a'.repeat(64), sdkSha256: 'b'.repeat(64), originalSha256: 'c'.repeat(64) } })
  assert.equal(button(page, '安全回滚').props.disabled, true)
  assert.match(markup(page), /回滚完成/)
})

test('导出仅使用原生保存IPC；采用最近导出指纹回滚，不使用旧转换快照', async (t) => {
  const exported = result({ status: 'exported', phase: 'export', hostRev: 8, hostSha256: 'd'.repeat(64), sdk: { revision: 2, sha256: 'e'.repeat(64), originalSha256: 'c'.repeat(64) }, filePath: 'isolated/preserved.json' })
  const nativeExport = t.mock.fn(async () => exported)
  const page = mount(t, { api: { exportPiSessionToFile: nativeExport } })
  await page.settle(); await page.choose('old'); await page.click('转换旧会话'); await page.click('确认转换'); await page.click('保全导出…')
  assert.deepEqual(nativeExport.mock.calls[0].arguments, [{ sessionId: 'old' }])
  assert.equal(page.calls.migrate.mock.callCount(), 1)
  assert.match(markup(page), /isolated\/preserved.json/)
  await page.click('安全回滚'); await page.click('确认回滚')
  const request = page.calls.migrate.mock.calls[1].arguments[0]
  assert.equal(request.expected.hostRev, 8)
  assert.equal(request.expected.sdkSha256, 'e'.repeat(64))
})

test('原生保存取消明确显示未导出，缺失/非法指纹均不能开启回滚', async (t) => {
  const page = mount(t, { api: { exportPiSessionToFile: async () => result({ cancelled: true }) } })
  await page.settle(); await page.choose('old'); await page.click('保全导出…')
  assert.match(markup(page), /已取消保存，未导出文件/)
  assert.equal(button(page, '安全回滚').props.disabled, true)
  for (const bad of [{ hostRev: undefined }, { hostRev: -1 }, { hostSha256: 'invalid' }, { hostSha256: 'A'.repeat(64) }, { sdk: { revision: 1, sha256: 'b'.repeat(64) } }, { ok: false }]) {
    globalThis.window.api.migratePiSession = async () => result(bad)
    await page.click('转换旧会话'); await page.click('确认转换')
    assert.equal(button(page, '安全回滚').props.disabled, true)
  }
})

test('新增历史回滚被拒绝时保留后端原始错误与阶段，清除失效回滚凭据', async (t) => {
  const migrate = t.mock.fn(async (req) => result(req.action === 'rollback' ? { ok: false, status: 'rejected', phase: 'rollback', code: 'HISTORY_CHANGED', error: '新增 SDK 历史，拒绝覆盖 <original>' } : {}))
  const page = mount(t, { api: { migratePiSession: migrate } })
  await page.settle(); await page.choose('old'); await page.click('转换旧会话'); await page.click('确认转换')
  await page.click('安全回滚'); await page.click('确认回滚')
  assert.match(markup(page), /HISTORY_CHANGED/)
  assert.match(markup(page), /新增 SDK 历史，拒绝覆盖 &lt;original&gt;/)
  assert.match(markup(page), /请保留原件/)
  assert.equal(button(page, '安全回滚').props.disabled, true)
  assert.equal(page.props.onChanged.mock.callCount(), 1)
})

test('运行中显示阶段，禁止重复执行及变更选择；异常可再次操作', async (t) => {
  const pending = deferred()
  const migrate = t.mock.fn(() => pending.promise)
  const page = mount(t, { api: { migratePiSession: migrate } })
  await page.settle(); await page.choose('old'); await page.click('转换旧会话')
  const staleConfirm = button(page, '确认转换')
  staleConfirm.props.onClick(); staleConfirm.props.onClick()
  await page.settle()
  assert.equal(migrate.mock.callCount(), 1)
  assert.match(markup(page), /安全预检、导入与核验中/)
  assert.equal(select(page).props.disabled, true)
  await page.choose('other')
  assert.equal(select(page).props.value, 'old')
  pending.reject(new Error('isolated IPC failure'))
  await page.settle()
  assert.match(markup(page), /isolated IPC failure/)
  assert.equal(button(page, '转换旧会话').props.disabled, false)
})

test('确认后会话变为active或工作台忙碌，旧确认回调不能越过禁用边界', async (t) => {
  const page = mount(t)
  await page.settle(); await page.choose('old'); await page.click('转换旧会话')
  const first = button(page, '确认转换')
  await page.update({ activeId: 'old' })
  first.props.onClick(); await page.settle()
  assert.equal(page.calls.migrate.mock.callCount(), 0)
  assert.equal(dialog(page), undefined)
  await page.choose('other'); await page.click('转换旧会话')
  const second = button(page, '确认转换')
  await page.update({ busy: true }); second.props.onClick(); await page.settle()
  assert.equal(page.calls.migrate.mock.callCount(), 0)
})

test('revision刷新忽略过期会话列表响应，不将旧快照用于另一会话', async (t) => {
  const stale = deferred(), fresh = deferred()
  let count = 0
  const page = mount(t, { api: { listSessions: () => ++count === 1 ? stale.promise : fresh.promise } })
  await page.settle(); await page.update({ revision: 2 })
  fresh.resolve([row('other')]); await page.settle()
  stale.resolve([row('old')]); await page.settle()
  assert.deepEqual(nodes(select(page)).filter((n) => n.type === 'option').map((n) => n.props.value), ['', 'other'])
  await page.choose('other'); await page.click('转换旧会话'); await page.click('确认转换')
  assert.equal(button(page, '安全回滚').props.disabled, true, '后端返回其他 sessionId 的快照不授予当前会话回滚')
})

test('列表读取失败与已提交需审查结果可见，不误称成功或开启回滚', async (t) => {
  const page = mount(t, { api: { listSessions: async () => { throw new Error('list denied') } } })
  await page.settle()
  assert.match(markup(page), /list denied/)
  globalThis.window.api.listSessions = async () => [row('old')]
  globalThis.window.api.migratePiSession = async () => result({ ok: false, status: 'committed-needs-review', phase: 'verify', error: 'review required' })
  await page.update({ revision: 2 }); await page.choose('old'); await page.click('转换旧会话'); await page.click('确认转换')
  assert.match(markup(page), /已提交，需要检查/)
  assert.equal(page.props.onChanged.mock.callCount(), 1)
  assert.equal(button(page, '安全回滚').props.disabled, true)
})
