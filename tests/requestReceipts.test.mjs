import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { register, mock, srcPath } from './helpers/ts-loader.mjs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-request-receipts-'))
process.env.XUESHU_DATA_ROOT = tmp
process.env.XUESHU_DATA_DIR = tmp
register()
// 不导入真实配置；每个 I/O 都只能进入本测试的临时目录。
mock(srcPath('main', 'config.ts'), `export const dataDir = () => ${JSON.stringify(tmp)};`)
const { recordUsageOnce, recordUsage, readUsageSummary, configurePricing } = await import('../src/pi/ledger.ts')
const { beginRequest, settleRequest, recoverPendingRequests } = await import('../src/pi/requestReceipts.ts')
after(() => fs.rm(tmp, { recursive: true, force: true }))

const intent = { sessionId: 'session-a', taskRunId: 'task-a', model: 'fake-model', provider: 'fake-provider', purpose: 'conversation', inputEstimate: 75 }
const usage = { input: 100, output: 20, cacheRead: 3, cacheWrite: 2, totalTokens: 125, cost: { total: 0.17, totalFromProvider: true } }
const rootFor = (name) => path.join(tmp, name)
const receiptFile = (r) => path.join(r.root, 'pi', 'requests', `${r.requestId}.json`)
const ledgerFile = (root) => path.join(root, 'pi', 'costs.jsonl')
const rows = async (root) => (await fs.readFile(ledgerFile(root), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line))
const entry = (requestId) => ({ requestId, task: 'conversation', purpose: 'conversation', attempt: 1, provider: intent.provider, model: intent.model, input: 10, output: 2, cacheRead: 0, cacheWrite: 0 })

configurePricing({ currency: 'CNY', inputPerMillion: 2, outputPerMillion: 6 })

test('strict ledger serializes concurrent duplicate IDs and persists deduplication across module reload', async () => {
  const root = rootFor('ledger-concurrent')
  const recorded = await Promise.all(Array.from({ length: 40 }, (_, i) => recordUsageOnce({ ...entry('same-id'), input: 10 + i }, { root })))
  assert.equal((await rows(root)).length, 1)
  assert.ok(recorded.every((row) => row.input === recorded[0].input))
  const reopened = await import(`../src/pi/ledger.ts?reopened=${Date.now()}`)
  assert.deepEqual(await reopened.recordUsageOnce({ ...entry('same-id'), input: 999 }, { root }), recorded[0])
  assert.equal((await rows(root)).length, 1)
  assert.equal(recorded[0].purpose, 'conversation')
  assert.equal(recorded[0].attempt, 1)
})

test('strict ledger rejects damaged data, invalid rows, and write failures; a failed queue can retry', async () => {
  const root = rootFor('ledger-corrupt')
  await fs.mkdir(path.dirname(ledgerFile(root)), { recursive: true })
  for (const bad of ['{"requestId":', 'null\n', '{}\n', `${JSON.stringify({ ...entry('bad'), at: 1, cost: 'oops', currency: 'CNY' })}\n`]) {
    await fs.writeFile(ledgerFile(root), bad)
    await assert.rejects(recordUsageOnce(entry('new'), { root }))
    assert.equal(await fs.readFile(ledgerFile(root), 'utf8'), bad)
  }
  await fs.rm(ledgerFile(root))
  await assert.rejects(recordUsageOnce(entry(''), { root }), /requestId/)
  await assert.rejects(recordUsageOnce({ ...entry('negative'), input: -1 }, { root }), /Invalid/)
  const broken = rootFor('ledger-blocked')
  await fs.writeFile(broken, 'not a directory')
  await assert.rejects(recordUsageOnce(entry('retry'), { root: broken }))
  await fs.rm(broken)
  await recordUsageOnce(entry('retry'), { root: broken })
  assert.equal((await rows(broken)).length, 1)
})

test('failed atomic ledger replacement preserves committed rows and rejects until a successful retry', async () => {
  const root = rootFor('ledger-atomic-failure')
  await recordUsageOnce(entry('committed'), { root })
  const before = await fs.readFile(ledgerFile(root), 'utf8')
  const originalRename = fs.rename
  try {
    fs.rename = async (source, target) => {
      if (target === ledgerFile(root)) throw new Error('ledger replacement failed')
      return originalRename(source, target)
    }
    await assert.rejects(recordUsageOnce(entry('uncommitted'), { root }), /ledger replacement failed/)
    assert.equal(await fs.readFile(ledgerFile(root), 'utf8'), before)
  } finally {
    fs.rename = originalRename
  }
  await recordUsageOnce(entry('uncommitted'), { root })
  assert.deepEqual((await rows(root)).map((row) => row.requestId), ['committed', 'uncommitted'])
})

test('old recordUsage/readUsageSummary callers remain compatible and share strict ledger serialization', async () => {
  await Promise.all([recordUsage(entry('legacy')), recordUsageOnce(entry('strict-default'))])
  const summary = await readUsageSummary()
  assert.equal(summary.total.calls, 2)
  assert.equal(summary.total.input, 20)
  assert.equal(summary.byTask[0].task, 'conversation')
  const root = rootFor('mixed')
  await Promise.all(Array.from({ length: 20 }, (_, i) => i % 2
    ? recordUsage(entry(`legacy-${i}`), { root }) : recordUsageOnce(entry(`strict-${i}`), { root })))
  assert.equal((await rows(root)).length, 20)
  const blocked = rootFor('legacy-blocked')
  await fs.writeFile(blocked, 'x')
  await recordUsage(entry('best-effort'), { root: blocked })
})

test('begin persists a separate pending intent before returning and whitelists fields', async () => {
  const root = rootFor('begin')
  const receipt = await beginRequest({ ...intent, attempt: 2, apiKey: 'secret-api-key', headers: { authorization: 'secret-header' } }, { root })
  const raw = await fs.readFile(receiptFile(receipt), 'utf8')
  const disk = JSON.parse(raw)
  assert.equal(disk.status, 'pending')
  assert.equal(disk.requestId, receipt.requestId)
  assert.equal(disk.attempt, 2)
  assert.equal(disk.root, undefined)
  assert.doesNotMatch(raw, /secret|apiKey|authorization/)
  await assert.rejects(fs.readFile(ledgerFile(root)), { code: 'ENOENT' })
  const next = await beginRequest(intent, { root })
  assert.notEqual(next.requestId, receipt.requestId, 'each actual retry needs its own intent')
  const blocked = rootFor('begin-blocked')
  await fs.writeFile(blocked, 'x')
  await assert.rejects(beginRequest(intent, { root: blocked }))
})

test('concurrent message/usage settlement records once, preserves provider usage, and omits sensitive message contents', async () => {
  const root = rootFor('settle')
  const receipt = await beginRequest(intent, { root })
  const message = { usage, stopReason: 'stop', content: [{ text: 'secret-message' }], errorMessage: 'api_key=secret-key', apiKey: 'secret-api-key' }
  const settled = await Promise.all(Array.from({ length: 25 }, (_, i) => settleRequest(receipt, i % 2 ? message : usage)))
  const recorded = await rows(root)
  assert.equal(recorded.length, 1)
  assert.equal(recorded[0].input, 100)
  assert.equal(recorded[0].output, 20)
  assert.equal(recorded[0].costFromProvider, 0.17)
  assert.equal(recorded[0].cost, 0.00033)
  assert.equal(recorded[0].estimated, false)
  assert.equal(recorded[0].incomplete, undefined)
  assert.ok(settled.every((r) => r.status === 'settled' && r.usage.requestId === receipt.requestId))
  assert.doesNotMatch(await fs.readFile(receiptFile(receipt), 'utf8'), /secret-message|secret-key|secret-api-key/)
  assert.doesNotMatch(await fs.readFile(ledgerFile(root), 'utf8'), /secret-message|secret-key|secret-api-key/)
})

test('missing usage is explicitly estimated/incomplete; catalog costs are never passed off as billed costs', async () => {
  const root = rootFor('estimates')
  const estimated = await settleRequest(await beginRequest(intent, { root }))
  assert.equal(estimated.usage.input, 75)
  assert.equal(estimated.usage.output, 0)
  assert.equal(estimated.usage.estimated, true)
  assert.equal(estimated.usage.incomplete, true)
  assert.equal(estimated.usage.costFromProvider, undefined)
  assert.equal(estimated.usage.cost, 0.00015)
  const empty = await settleRequest(await beginRequest({ ...intent, inputEstimate: undefined }, { root }), { usage: {} })
  assert.equal(empty.usage.input, 0)
  assert.equal(empty.usage.cost, 0)
  assert.equal(empty.usage.estimated, true)
  const catalog = await settleRequest(await beginRequest(intent, { root }), { ...usage, cost: { total: 99 } })
  assert.equal(catalog.usage.costFromProvider, undefined)
  assert.equal(catalog.usage.estimated, false)
  const explicit = await settleRequest(await beginRequest(intent, { root }), { ...usage, cost: { total: 0.25 } }, { costFromProvider: 0.25 })
  assert.equal(explicit.usage.costFromProvider, 0.25, 'caller-confirmed legacy authority cost remains available without the new SDK flag')
  const zero = await settleRequest(await beginRequest(intent, { root }), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
  assert.equal(zero.usage.input, 0, 'explicit zero usage must not be replaced with an input estimate')
  assert.equal(zero.usage.estimated, false)
})

test('ledger failure rejects settlement and leaves intent pending; corruption never counts as settlement', async () => {
  const root = rootFor('settle-failure')
  const receipt = await beginRequest(intent, { root })
  await fs.mkdir(ledgerFile(root))
  await assert.rejects(settleRequest(receipt, usage))
  assert.equal(JSON.parse(await fs.readFile(receiptFile(receipt), 'utf8')).status, 'pending')
  await fs.rm(ledgerFile(root), { recursive: true })
  await fs.writeFile(ledgerFile(root), '{broken')
  await assert.rejects(settleRequest(receipt, usage))
  assert.equal(JSON.parse(await fs.readFile(receiptFile(receipt), 'utf8')).status, 'pending')
  await fs.rm(ledgerFile(root))
  await assert.rejects(settleRequest(receipt, { input: NaN }), /Invalid/)
  assert.equal((await settleRequest(receipt, usage)).status, 'settled')
  const corrupt = await beginRequest(intent, { root })
  await fs.writeFile(receiptFile(corrupt), '{}')
  await assert.rejects(settleRequest(corrupt, usage), /Invalid/)
  await assert.rejects(recoverPendingRequests({ root }), /Invalid/)
  assert.equal((await rows(root)).length, 1)
})

test('crash after ledger commit before receipt commit rejects then recovers without charging or downgrading usage twice', async () => {
  const root = rootFor('crash-window')
  const receipt = await beginRequest(intent, { root })
  const originalRename = fs.rename
  try {
    fs.rename = async (source, target) => {
      if (target === receiptFile(receipt)) throw new Error('simulated crash after ledger commit')
      return originalRename(source, target)
    }
    await assert.rejects(settleRequest(receipt, usage), /simulated crash/)
  } finally {
    fs.rename = originalRename
  }
  assert.equal((await rows(root)).length, 1)
  assert.equal(JSON.parse(await fs.readFile(receiptFile(receipt), 'utf8')).status, 'pending')
  const recovered = await recoverPendingRequests({ root, sessionId: intent.sessionId, taskRunId: intent.taskRunId })
  assert.equal(recovered.length, 1)
  assert.equal(recovered[0].usage.input, 100)
  assert.equal(recovered[0].usage.estimated, false)
  assert.equal(recovered[0].usage.incomplete, undefined)
  assert.equal(recovered[0].usage.costFromProvider, 0.17)
  assert.equal((await rows(root)).length, 1)
  assert.deepEqual(await recoverPendingRequests({ root }), [])
})

test('actual process reopen recovers pending requests by session/task once without contacting any model', async () => {
  const root = rootFor('process-reopen')
  const loaderUrl = new URL('./helpers/ts-loader.mjs', import.meta.url).href
  const receiptsUrl = new URL('../src/pi/requestReceipts.ts', import.meta.url).href
  const script = `
    import { register, mock, srcPath } from ${JSON.stringify(loaderUrl)};
    const root = process.argv[1];
    register();
    mock(srcPath('main', 'config.ts'), 'export const dataDir = () => { throw new Error("real data forbidden") };');
    const { beginRequest } = await import(${JSON.stringify(receiptsUrl)});
    const receipt = await beginRequest(${JSON.stringify(intent)}, { root });
    process.stdout.write(JSON.stringify({ requestId: receipt.requestId }));
  `
  const child = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '--eval', script, root], { encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  const { requestId } = JSON.parse(child.stdout)
  const otherTask = await beginRequest({ ...intent, taskRunId: 'task-b' }, { root })
  const otherSession = await beginRequest({ ...intent, sessionId: 'session-b' }, { root })
  const recovered = await Promise.all(Array.from({ length: 5 }, () => recoverPendingRequests({ root, sessionId: 'session-a', taskRunId: 'task-a' })))
  assert.ok(recovered.flat().some((r) => r.requestId === requestId))
  assert.equal((await rows(root)).length, 1)
  const [row] = await rows(root)
  assert.equal(row.requestId, requestId)
  assert.equal(row.incomplete, true)
  assert.equal(row.estimated, true)
  assert.equal(row.input, 75)
  assert.equal(JSON.parse(await fs.readFile(receiptFile(otherTask), 'utf8')).status, 'pending')
  assert.equal(JSON.parse(await fs.readFile(receiptFile(otherSession), 'utf8')).status, 'pending')
  assert.deepEqual(await recoverPendingRequests({ root, sessionId: 'session-a', taskRunId: 'task-a' }), [])
})
