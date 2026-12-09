import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const mod = await import('../src/main/atomic.ts')
const {
  writeTextAtomic,
  writeBytesAtomic,
  writeJsonAtomic,
  readJsonRecover,
  serialize,
  setRecoverReporter,
  damagedFiles,
  stageTextWrite,
  stageBytesWrite,
  moveFileAtomic
} = mod
const read = async (f) => (await readJsonRecover(f)).data

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'atomic-test-'))

test('原子写：写完即读到新内容，不留 .tmp', async () => {
  const f = path.join(tmp, 'a.json')
  await writeTextAtomic(f, '{"v":1}')
  assert.equal(await fs.readFile(f, 'utf8'), '{"v":1}')
  const left = (await fs.readdir(tmp)).filter((n) => n.endsWith('.tmp'))
  assert.deepEqual(left, [])
})

test('staged write：未 commit 前目标不变；abort 只删临时文件', async () => {
  const f = path.join(tmp, 'staged.txt')
  await fs.writeFile(f, 'old')
  const staged = await stageTextWrite(f, 'new')
  assert.equal(await fs.readFile(f, 'utf8'), 'old')
  assert.ok((await fs.readdir(tmp)).some((n) => n.endsWith('.tmp')))
  await staged.abort()
  assert.equal(await fs.readFile(f, 'utf8'), 'old')
  assert.ok(!(await fs.readdir(tmp)).some((n) => n.endsWith('.tmp')))
})

test('staged write：commit 后目标更新，临时文件消失，且不能二次结算', async () => {
  const f = path.join(tmp, 'staged-commit.txt')
  await fs.writeFile(f, 'old')
  const staged = await stageTextWrite(f, 'new')
  await staged.commit()
  assert.equal(await fs.readFile(f, 'utf8'), 'new')
  assert.ok(!(await fs.readdir(tmp)).some((n) => n.endsWith('.tmp')))
  await assert.rejects(() => staged.commit())
})

const stagedCases = [
  { name: '文本', stage: stageTextWrite, write: writeTextAtomic, content: 'new 黑猫\r\n' },
  { name: '字节', stage: stageBytesWrite, write: writeBytesAtomic, content: Buffer.from([0, 255, 128, 13, 10]) }
]

for (const { name, stage, write, content } of stagedCases) {
  const expected = Buffer.from(content)
  for (const code of ['EPERM', 'EBUSY']) {
    test(`staged write：${name}提交遇短暂 ${code}，短退避后原子替换`, async (t) => {
      const f = path.join(tmp, `retry-${name}-${code}.txt`)
      const original = Buffer.from('old\r\n')
      await fs.writeFile(f, original)
      const staged = await stage(f, content)
      const rename = fs.rename
      const timeout = globalThis.setTimeout
      const delays = []
      t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
        delays.push(ms)
        return timeout(fn, ms, ...args)
      })
      let attempts = 0
      t.mock.method(fs, 'rename', async (source, target) => {
        assert.equal(source, staged.temp)
        assert.equal(target, f)
        assert.deepEqual(await fs.readFile(f), original, '重试期间原目标始终不变')
        assert.deepEqual(await fs.readFile(source), expected)
        if (++attempts <= 4) throw Object.assign(new Error('文件暂时被占用'), { code })
        return rename(source, target)
      })
      await staged.commit()
      assert.equal(attempts, 5)
      assert.deepEqual(delays, [10, 20, 40, 80])
      assert.deepEqual(await fs.readFile(f), expected)
      await assert.rejects(() => fs.stat(staged.temp), { code: 'ENOENT' })
      await staged.abort()
      assert.deepEqual(await fs.readFile(f), expected, '提交成功后 abort 不删目标')
      await assert.rejects(() => staged.commit(), /already settled/)
    })

    test(`staged write：${name}提交持续 ${code}，重试耗尽后仍可 abort 清理`, async (t) => {
      const f = path.join(tmp, `exhausted-${name}-${code}.txt`)
      const original = Buffer.from('old\r\n')
      await fs.writeFile(f, original)
      const staged = await stage(f, content)
      const error = Object.assign(new Error('文件持续被占用'), { code })
      let attempts = 0
      t.mock.method(fs, 'rename', async (source, target) => {
        assert.equal(source, staged.temp)
        assert.equal(target, f)
        assert.deepEqual(await fs.readFile(f), original)
        attempts += 1
        throw error
      })
      await assert.rejects(() => staged.commit(), (err) => err === error)
      assert.equal(attempts, 5, '有限次数重试，不无限等待')
      assert.deepEqual(await fs.readFile(f), original)
      assert.deepEqual(await fs.readFile(staged.temp), expected, '失败后临时文件仍可供 abort 清理')
      await staged.abort()
      await staged.abort()
      await assert.rejects(() => fs.stat(staged.temp), { code: 'ENOENT' })
      assert.deepEqual(await fs.readFile(f), original)
      await assert.rejects(() => staged.commit(), /already settled/)
    })

    test(`原子写：${name}持续 ${code} 时保留原目标，自动清理 .tmp`, async (t) => {
      const f = path.join(tmp, `cleanup-${name}-${code}.txt`)
      const original = Buffer.from('old\r\n')
      await fs.writeFile(f, original)
      const error = Object.assign(new Error('文件持续被占用'), { code })
      let attempts = 0
      t.mock.method(fs, 'rename', async (_source, target) => {
        assert.equal(target, f)
        attempts += 1
        throw error
      })
      await assert.rejects(() => write(f, content, { bak: false }), (err) => err === error)
      assert.equal(attempts, 5)
      assert.deepEqual(await fs.readFile(f), original)
      assert.deepEqual((await fs.readdir(tmp)).filter((n) => n.endsWith('.tmp')), [])
    })
  }

  test(`staged write：${name}提交的非占用错误不重试，abort 后原目标不变`, async (t) => {
    const f = path.join(tmp, `no-retry-${name}.txt`)
    await fs.writeFile(f, 'old')
    const staged = await stage(f, content)
    const error = Object.assign(new Error('I/O 故障'), { code: 'EIO' })
    let attempts = 0
    t.mock.method(fs, 'rename', async () => {
      attempts += 1
      throw error
    })
    await assert.rejects(() => staged.commit(), (err) => err === error)
    assert.equal(attempts, 1)
    await staged.abort()
    await assert.rejects(() => fs.stat(staged.temp), { code: 'ENOENT' })
    assert.equal(await fs.readFile(f, 'utf8'), 'old')
  })
}

test('moveFileAtomic：移动后源消失、目标内容一致，不经过半写目标', async () => {
  const from = path.join(tmp, 'move-from.txt')
  const to = path.join(tmp, 'move-to.txt')
  await fs.writeFile(from, 'payload')
  await moveFileAtomic(from, to)
  assert.equal(await fs.readFile(to, 'utf8'), 'payload')
  await assert.rejects(() => fs.stat(from))
})

test('覆盖写：旧内容进 .bak，一次回滚就能拿回来', async () => {
  const f = path.join(tmp, 'b.json')
  await writeJsonAtomic(f, { v: 1 })
  await writeJsonAtomic(f, { v: 2 })
  assert.deepEqual(await read(f), { v: 2 })
  assert.deepEqual(JSON.parse(await fs.readFile(f + '.bak', 'utf8')), { v: 1 })
})

test('坏文件：自动回退 .bak 并上报', async () => {
  const f = path.join(tmp, 'c.json')
  await writeJsonAtomic(f, { ok: true })
  await writeJsonAtomic(f, { ok: false })
  await fs.writeFile(f, '{ 坏掉的 json')
  const seen = []
  setRecoverReporter((p) => seen.push(p))
  const got = await readJsonRecover(f)
  setRecoverReporter(null)
  assert.deepEqual(got.data, { ok: true })
  assert.equal(got.recovered, true)
  assert.equal(seen.length, 1)
  // 回退后把好数据写回，下一次读不再走回滚
  const again = await readJsonRecover(f)
  assert.equal(again.recovered, false)
  assert.deepEqual(again.data, { ok: true })
})

test('两份都坏：沿用上次读到的内容并进 damaged 清单（列表不整段变空）', async () => {
  const f = path.join(tmp, 'e.json')
  await writeJsonAtomic(f, { v: 1 })
  assert.deepEqual(await read(f), { v: 1 }) // 这一次读把 v1 记成 lastGood
  await writeJsonAtomic(f, { v: 2 })
  await fs.writeFile(f, '{ 坏掉的 json')
  await fs.writeFile(f + '.bak', '{ 备份也坏了')
  const got = await readJsonRecover(f)
  assert.equal(got.stale, true)
  assert.deepEqual(got.data, { v: 1 })
  assert.ok(damagedFiles().includes(f))
})

test('文件不存在：返回空数据，不抛错', async () => {
  const got = await readJsonRecover(path.join(tmp, 'none.json'))
  assert.deepEqual(got, { data: null, recovered: false })
})

test('串行化：同 key 并发读改写不会丢更新', async () => {
  const f = path.join(tmp, 'd.json')
  await writeJsonAtomic(f, { seq: [] })
  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      serialize(f, async () => {
        const cur = (await readJsonRecover(f)).data ?? { seq: [] }
        cur.seq.push(i)
        await new Promise((r) => setTimeout(r, 1))
        await writeJsonAtomic(f, cur)
      })
    )
  )
  const out = (await readJsonRecover(f)).data
  assert.equal(out.seq.length, 20)
})

test('串行化：前一个任务失败，后面的照常执行', async () => {
  const key = 'fail-chain'
  const order = []
  await Promise.all([
    serialize(key, async () => {
      order.push(1)
      throw new Error('boom')
    }).catch(() => {}),
    serialize(key, async () => {
      order.push(2)
    }),
  ])
  assert.deepEqual(order, [1, 2])
})

test.after(() => fs.rm(tmp, { recursive: true, force: true }))
