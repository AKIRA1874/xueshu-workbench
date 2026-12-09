import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Agent } from '@earendil-works/pi-agent-core'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { createHighLevelSession } from '../src/pi/highLevelSession.ts'
import { createPiSessionStore } from '../src/main/piSessionStore.ts'

const cwd = process.cwd()
const model = {
  id: 'offline-usage-fixture', name: 'Offline usage fixture', provider: 'isolated-usage-test',
  api: 'openai-completions', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 1024,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
}
const counters = (input = 2, output = 3, cacheRead = 5, cacheWrite = 7) => ({ input, output, cacheRead, cacheWrite })
const usage = (input = 2, output = 3, cacheRead = 5, cacheWrite = 7) => ({
  ...counters(input, output, cacheRead, cacheWrite), totalTokens: input + output + cacheRead + cacheWrite,
  cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
})
const user = (text = 'fixture question') => ({ role: 'user', content: text, timestamp: 1 })
const assistant = (value) => ({
  role: 'assistant', content: [{ type: 'text', text: 'fixture answer' }],
  api: model.api, provider: model.provider, model: model.id, stopReason: 'stop', timestamp: 2,
  ...(value === undefined ? {} : { usage: value }),
})
const toolResult = (value) => ({
  role: 'toolResult', toolCallId: 'fixture-call', toolName: 'offline_tool',
  content: [{ type: 'text', text: 'fixture result' }], isError: false, timestamp: 3,
  ...(value === undefined ? {} : { usage: value }),
})
async function session(t, manager, workdir = cwd) {
  const agent = new Agent({
    initialState: { model, tools: [], systemPrompt: 'Offline statistics test' },
    streamFn: () => { assert.fail('Reading usage must never contact a model') },
  })
  const high = await createHighLevelSession({
    agent, cwd: workdir, sessionManager: manager, tools: [],
    settings: { compaction: { enabled: false }, retry: { enabled: false } },
  })
  t.after(() => high.dispose())
  assert.ok(high.manager instanceof SessionManager)
  return high
}
function freeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return
  Object.freeze(value)
  for (const item of Object.values(value)) freeze(item)
}
function completeTree(manager, partialInactive = false) {
  manager.appendMessage({ ...user(), usage: usage(10000, 10000, 10000, 10000) }) // SDK ignores user usage.
  const base = manager.appendMessage(assistant(usage(11, 7, 3, 2)))
  manager.appendMessage(user('inactive question'))
  manager.appendMessage(assistant(usage(23, 13, 5, 4)))
  manager.appendMessage(toolResult(usage(9, 4, 2, 1)))
  manager.appendMessage(toolResult())
  if (partialInactive) manager.appendMessage(assistant())
  manager.appendCompaction('inactive compaction', base, 200, undefined, false, usage(17, 5, 4, 3))
  const inactive = manager.appendUsage('inactive-attempt', model.provider, model.id, usage(19, 11, 7, 5))
  manager.branchWithSummary(base, 'retained branch summary', undefined, false, usage(29, 17, 11, 7))
  manager.appendMessage(user('active question'))
  const active = manager.appendMessage(assistant(usage(31, 19, 13, 11)))
  manager.appendUsage('active-attempt', model.provider, model.id, usage(37, 23, 17, 13))
  manager.appendCompaction('active compaction', active, 250, undefined, false, usage(41, 29, 19, 17))
  manager.appendCustomEntry('host-metadata', { usage: usage(10000, 10000, 10000, 10000) })
  assert.ok(!manager.getBranch().some((entry) => entry.id === inactive.id))
  return counters(217, 128, 81, 63)
}

for (const partialInactive of [false, true]) {
  test(`${partialInactive ? 'partial inactive history fallback' : 'complete official SDK statistics'} includes every charged entry across branches and compaction`, async (t) => {
    const manager = SessionManager.inMemory(cwd)
    const expected = completeTree(manager, partialInactive)
    const high = await session(t, manager)
    const before = structuredClone(manager.getEntries())
    const leaf = manager.getLeafId()
    freeze(manager.getEntries())
    const nativeStats = t.mock.method(high, 'getStats') // Calls the real SDK, recording delegation.
    if (!partialInactive) {
      assert.deepEqual(high.sdk.getSessionStats().tokens, { ...expected, total: 489 })
    }
    const actual = high.getUsageTotals()
    assert.deepEqual(actual, expected)
    assert.equal(nativeStats.mock.calls.length, partialInactive ? 0 : 1)
    actual.input = 999999
    assert.deepEqual(high.getUsageTotals(), expected, 'result must be a detached four-field value')
    assert.deepEqual(manager.getEntries(), before)
    assert.equal(manager.getLeafId(), leaf)
  })
}

for (const missing of ['usage', 'cost']) {
  test(`valid legacy import missing assistant ${missing} reopens with finite totals and unchanged history bytes`, async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), `heimao-pi-usage-${missing}-`))
    t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 25 }))
    const workdir = path.join(root, 'workspace')
    await fs.mkdir(workdir)
    const partial = assistant(missing === 'usage' ? undefined : { ...counters(11, 13, 17, 19), totalTokens: 60 })
    const messages = [user(), partial, assistant(usage())]
    const sourcePath = path.join(root, 'legacy-source.json')
    await fs.writeFile(sourcePath, `${JSON.stringify({ formatVersion: 2, messages }, null, 2)}\n`)
    const store = createPiSessionStore({ dataDir: path.join(root, 'data') })
    const handle = await store.importLegacy({ sid: `missing-${missing}`, cwd: workdir, messages, sourcePath })
    t.after(() => handle.close())
    assert.equal(handle.manifest.import.status, 'complete')
    const files = [sourcePath, handle.sessionFile, store.paths(`missing-${missing}`).originalFile, store.paths(`missing-${missing}`).manifestFile]
    const bytesBefore = await Promise.all(files.map((file) => fs.readFile(file)))
    const high = await session(t, handle.manager, workdir)
    const entriesBefore = structuredClone(handle.manager.getEntries())
    const leaf = handle.manager.getLeafId()
    const expected = missing === 'usage' ? counters() : counters(13, 16, 22, 26)
    assert.throws(() => high.getStats(), TypeError, 'fixture reproduces the official SDK partial-format failure')
    const nativeStats = t.mock.method(high, 'getStats')
    assert.deepEqual(high.getUsageTotals(), expected)
    assert.equal(nativeStats.mock.calls.length, 0, 'known partial format must be selected without a catch-all retry')
    const reopened = SessionManager.open(handle.sessionFile, path.dirname(handle.sessionFile))
    const reopenedHigh = await session(t, reopened, workdir)
    assert.deepEqual(reopenedHigh.getUsageTotals(), expected)
    assert.deepEqual(handle.manager.getEntries(), entriesBefore)
    assert.deepEqual(reopened.getEntries(), entriesBefore)
    assert.equal(handle.manager.getLeafId(), leaf)
    assert.deepEqual(await Promise.all(files.map((file) => fs.readFile(file))), bytesBefore)
  })
}

test('partial usage from assistant, tool result, compaction, branch summary and standalone usage keeps valid fields only', async (t) => {
  const manager = SessionManager.inMemory(cwd)
  const base = manager.appendMessage(user())
  manager.appendMessage(assistant({ input: 11, output: undefined, cacheRead: NaN, cacheWrite: -1 }))
  manager.appendMessage(toolResult({ input: '99', output: 7, cacheRead: 3, cacheWrite: Infinity, cost: {} }))
  manager.appendCompaction('partial compaction', base, 100, undefined, false,
    { input: 5, output: null, cacheRead: 2, cacheWrite: 4, cost: null })
  const inactive = manager.appendUsage('partial-attempt', model.provider, model.id,
    { input: -1, output: 13, cacheRead: '2', cacheWrite: 6 })
  manager.branchWithSummary(base, 'partial branch summary', undefined, false,
    { input: 17, output: 19, cacheRead: 23, cacheWrite: 29 })
  manager.appendMessage(assistant(usage(31, 37, 41, 43)))
  assert.ok(!manager.getBranch().some((entry) => entry.id === inactive.id))
  const high = await session(t, manager)
  const before = structuredClone(manager.getEntries())
  freeze(manager.getEntries())
  assert.deepEqual(high.getUsageTotals(), counters(64, 76, 69, 82))
  assert.deepEqual(manager.getEntries(), before, 'NaN/Infinity and absent fields stay unchanged in the original entries')
})

test('incomplete, invalid and nonfinite usage is detected per record without coercion or all-or-nothing loss', async (t) => {
  const cases = [
    ...Object.keys(counters()).map((key) => {
      const partial = usage()
      delete partial[key]
      return { label: `missing ${key}`, partial, expected: { ...counters(), [key]: 0 } }
    }),
    { label: 'string, boolean, null and object counters', partial: { ...usage(), input: '100', output: true, cacheRead: null, cacheWrite: { value: 100 } }, expected: counters(0, 0, 0, 0) },
    { label: 'NaN and positive/negative Infinity', partial: { ...usage(), input: NaN, output: Infinity, cacheRead: -Infinity }, expected: counters(0, 0, 0, 7) },
    { label: 'negative and array counters', partial: { ...usage(), input: -100, output: [] }, expected: counters(0, 0, 5, 7) },
    { label: 'missing cost.total', partial: { ...usage(), cost: {} }, expected: counters() },
    { label: 'null cost', partial: { ...usage(), cost: null }, expected: counters() },
    { label: 'nonfinite cost.total', partial: { ...usage(), cost: { total: NaN } }, expected: counters() },
    { label: 'null usage', partial: null, expected: counters(0, 0, 0, 0) },
    { label: 'string usage', partial: 'legacy unknown', expected: counters(0, 0, 0, 0) },
    { label: 'array usage', partial: [], expected: counters(0, 0, 0, 0) },
    { label: 'empty usage', partial: {}, expected: counters(0, 0, 0, 0) },
  ]
  for (const { label, partial, expected } of cases) {
    await t.test(label, async (t) => {
      const manager = SessionManager.inMemory(cwd)
      manager.appendMessage(user())
      manager.appendMessage(assistant(partial))
      manager.appendMessage(assistant(usage(101, 103, 107, 109)))
      const high = await session(t, manager)
      const before = structuredClone(manager.getEntries())
      const nativeStats = t.mock.method(high, 'getStats')
      const actual = high.getUsageTotals()
      assert.deepEqual(actual, counters(expected.input + 101, expected.output + 103, expected.cacheRead + 107, expected.cacheWrite + 109))
      assert.ok(Object.values(actual).every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0))
      assert.equal(nativeStats.mock.calls.length, 0, 'partial detection is independent of whether SDK happens to throw')
      assert.deepEqual(manager.getEntries(), before)
    })
  }
})

test('absent optional tool/summary usage is an ordinary SDK history, and empty totals still delegate', async (t) => {
  const manager = SessionManager.inMemory(cwd)
  const high = await session(t, manager)
  const nativeStats = t.mock.method(high, 'getStats')
  assert.deepEqual(high.getUsageTotals(), counters(0, 0, 0, 0))
  const base = manager.appendMessage(user())
  manager.appendMessage(assistant(usage()))
  manager.appendMessage(toolResult())
  manager.appendCompaction('summary without reported usage', base, 30)
  manager.branchWithSummary(base, 'branch without reported usage')
  high.rebuildContext()
  assert.deepEqual(high.getUsageTotals(), counters())
  assert.equal(nativeStats.mock.calls.length, 2)
})

test('unrelated SDK errors propagate unchanged instead of being mistaken for legacy usage failures', async (t) => {
  const manager = SessionManager.inMemory(cwd)
  manager.appendMessage(user())
  manager.appendMessage(assistant(usage()))
  const high = await session(t, manager)
  const failure = new TypeError('SDK context projection failed')
  t.mock.method(high.sdk, 'getContextUsage', () => { throw failure })
  assert.throws(() => high.getUsageTotals(), (error) => error === failure)
})

test('history read errors propagate even when partial records exist', async (t) => {
  const manager = SessionManager.inMemory(cwd)
  manager.appendMessage(user())
  manager.appendMessage(assistant())
  const high = await session(t, manager)
  const failure = new Error('SDK history unavailable')
  t.mock.method(manager, 'getEntries', () => { throw failure })
  assert.throws(() => high.getUsageTotals(), (error) => error === failure)
})
