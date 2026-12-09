/**
 * D-02：论文、翻译走的是 openStream（非 Agent 链路），每一次模型请求都要进账本。
 * 以前记账写在 yield 之后，而这两条链路拿到终止事件就 break，记账永远执行不到。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installFakeModel, until, FAKE_MODEL } from './helpers/fakeModel.mjs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-ledger-'))
process.env.XUESHU_DATA_ROOT = path.join(tmp, 'data')
process.env.XUESHU_DATA_DIR = path.join(tmp, 'data')
const fake = await installFakeModel()

const { openStream } = await import('../src/pi/stream.ts')
const { readUsageSummary } = await import('../src/pi/ledger.ts')
const { DEFAULT_CONFIG } = await import('../src/main/config.ts')

const cfg = { ...DEFAULT_CONFIG.llm, model: FAKE_MODEL.id }
const taskCalls = async (task) => (await readUsageSummary()).byTask.find((x) => x.task === task)?.calls ?? 0

/** 论文与翻译消费流的方式：收到 done 就 break */
async function paperStyleRequest(task) {
  let text = ''
  for await (const event of openStream({ cfg, task, messages: [{ role: 'user', content: '写一段' }] })) {
    if (event.type === 'text_delta') text += event.delta ?? ''
    if (event.type === 'done' || event.type === 'error') break
  }
  return text
}

test('论文链路：调用方收到 done 就 break，账本仍然每次请求记一笔', async () => {
  fake.queue = [{ text: '一' }, { text: '二' }, { text: '三' }]
  const before = await taskCalls('paper')
  for (let i = 0; i < 3; i += 1) await paperStyleRequest('paper')
  assert.equal(fake.requests.length, 3)
  assert.equal((await taskCalls('paper')) - before, 3, '账本调用数 = 真实请求数')
})

test('翻译链路同样记账；调用方中途抛错不再读流时，这次请求也记上并标成不完整', async () => {
  fake.queue = [{ text: '译文' }, { error: '上游 503' }]
  const before = await taskCalls('translate')
  await paperStyleRequest('translate')
  // 第二次：调用方在 error 事件上抛错（翻译链路的真实写法）
  await assert.rejects(async () => {
    for await (const event of openStream({ cfg, task: 'translate', messages: [{ role: 'user', content: '译一段' }] })) {
      if (event.type === 'error') throw new Error(event.error?.errorMessage ?? '模型请求失败')
    }
  })
  assert.equal((await taskCalls('translate')) - before, 2)
  const raw = await fs.readFile(path.join(tmp, 'data', 'pi', 'costs.jsonl'), 'utf8')
  const rows = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l))
  assert.equal(rows.filter((r) => r.task === 'translate').length, 2)
})

test('请求发出去后被中止（拿不到用量）：记一笔不完整的账，调用数不漏', async () => {
  const { writeTextAtomic } = await import('../src/main/atomic.ts')
  await writeTextAtomic(path.join(tmp, 'marker.txt'), 'x', { bak: false })
  const before = (await readUsageSummary()).total.calls
  // 模型永远不回；调用方读了一条非终止事件后就不读了
  fake.queue = [{ text: '很长的一段', slow: true }]
  const stream = openStream({ cfg, task: 'paper', messages: [{ role: 'user', content: '写' }] })
  for await (const event of stream) {
    if (event.type === 'text_delta') break
  }
  // 调用方不再读流时，记账在生成器收尾处异步完成
  await until(async () => (await readUsageSummary()).total.calls > before, { label: '不完整的账落盘' })
  const raw = await fs.readFile(path.join(tmp, 'data', 'pi', 'costs.jsonl'), 'utf8')
  const last = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l)).at(-1)
  assert.equal(last.incomplete, true)
})

test.after(() => fs.rm(tmp, { recursive: true, force: true }))
