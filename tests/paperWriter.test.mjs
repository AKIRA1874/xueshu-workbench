/**
 * A-03 / B-01 / B-02 / B-03：论文写作对「不服从字数指令的模型」也守约。
 *
 * 假模型每个请求都往回灌一万多字，按句分片慢速输出——正文只能靠硬停收住，
 * 提示词里写什么「不要超过」都不管用。走的是真实的 writeSection → streamText → openStream。
 * 句子带编号、互不相同：这样「接缝去重」去掉的只可能是真正的重述。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installFakeModel, FAKE_MODEL } from './helpers/fakeModel.mjs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-writer-'))
process.env.XUESHU_DATA_ROOT = path.join(tmp, 'data')
process.env.XUESHU_DATA_DIR = path.join(tmp, 'data')
const fake = await installFakeModel()

const { DEFAULT_CONFIG } = await import('../src/main/config.ts')
const { writeSection, maxSectionCalls, gatherFacts } = await import('../src/main/paper.ts')
const { compileSectionBudget } = await import('../src/shared/sectionContract.ts')
const { countPlainChars } = await import('../src/shared/markup.ts')
const { joinResume, resumeDisplay, dedupeSeam } = await import('../src/shared/paperText.ts')

const cfg = { ...DEFAULT_CONFIG.llm, model: FAKE_MODEL.id }
const SENT = '本研究采用分层抽样的方法收集数据并据此检验假设'
let seq = 0
/** 下一句：内容互不相同，长度固定 28 字 */
const next = () => `${SENT}${String(++seq).padStart(4, '0')}。`
const prose = (n) => Array.from({ length: n }, next)
const resetSeq = () => {
  seq = 0
}

const makeDoc = (target, content = '', extra = {}) => ({
  id: 'p1',
  title: '测试论文',
  author: '',
  affiliation: '',
  abstract: '',
  keywords: [],
  lang: 'zh',
  templateId: '',
  refs: [],
  sections: [
    { id: 's1', title: '研究方法', level: 1, content, status: content ? 'draft' : 'todo', contract: { targetChars: target } },
    { id: 's2', title: '结论', level: 1, content: '', status: 'todo' }
  ],
  ...extra
})

/** 不服从指令的模型：不管提示词要多少，每次都灌 400 句（一万多字），每句一片 */
const firehose = (delayMs = 1) => ({ chunks: prose(400), delayMs })

/** 跑一节：收集流式增量与状态，返回结果与拼起来的流式文本 */
async function run(req, limits) {
  const streamed = []
  const statuses = []
  const res = await writeSection(cfg, req, new AbortController().signal, (t) => streamed.push(t), (s) => statuses.push(s), limits)
  return { res, streamed: streamed.join(''), statuses }
}

/** 正文里有没有同一句出现两次（按句切开后比较） */
const repeatedSentences = (text) => {
  const seen = new Set()
  const dup = new Set()
  for (const s of text.split(/(?<=[。！？])/)) {
    const key = s.trim()
    if (!key) continue
    if (seen.has(key)) dup.add(key)
    seen.add(key)
  }
  return [...dup]
}

test('B-01 / H-04 模型每次都灌一万字：20 节不同目标，每一节都落在 ±10% 内、完整句收尾，调用数不越上限', async () => {
  // 小目标逐片慢速输出（模拟真实的流式节奏，也演练「到上限就中止请求」）；大目标不分片间隔，省测试时间
  fake.responder = () => firehose(0)
  const targets = [200, 300, 400, 500, 600, 700, 800, 900, 1000, 1200, 1500, 1800, 2000, 2400, 3000, 3600, 4200, 5000, 6000, 8000]
  for (const target of targets) {
    resetSeq()
    const doc = makeDoc(target)
    const before = fake.requests.length
    const { res, streamed } = await run({ doc, sectionId: 's1', instruction: '', words: target })
    assert.equal(res.ok, true, `目标 ${target}：${res.error ?? ''}`)
    const n = countPlainChars(res.text)
    assert.ok(Math.abs(n - target) <= Math.round(target * 0.1), `目标 ${target}，实际 ${n}`)
    assert.ok(/[。！？]/.test(res.text.trim().slice(-1)), `目标 ${target}：停在完整句`)
    assert.equal(res.accept.ok, true, `目标 ${target}：验收通过 ${JSON.stringify(res.accept.issues)}`)
    assert.ok(res.text.startsWith(streamed), `目标 ${target}：流式显示的始终是最终正文的前缀`)
    assert.deepEqual(repeatedSentences(res.text), [], `目标 ${target}：没有重复句`)
    const made = fake.requests.length - before
    assert.ok(made <= maxSectionCalls(compileSectionBudget(target).blocks.length), `目标 ${target}：调用 ${made} 次`)
  }
})

test('B-01 调用次数到顶就停手：不再发请求，正文保留已写出的部分，验收里如实说明', async () => {
  resetSeq()
  fake.responder = () => firehose()
  const before = fake.requests.length
  const { res } = await run({ doc: makeDoc(600), sectionId: 's1', instruction: '', words: 600 }, { maxCalls: 2 })
  assert.equal(fake.requests.length - before, 2, '到顶之后一次都没多发')
  assert.equal(res.ok, true, '已经写出来的内容不丢')
  const n = countPlainChars(res.text)
  assert.ok(n > 0 && n < 540, `只保留到顶前写出的部分：${n}`)
  assert.ok(res.accept.issues.some((x) => x.includes('字数偏少')), `字数如实报告：${res.accept.issues.join('；')}`)
  assert.ok(res.accept.issues.some((x) => x.includes('调用上限') && x.includes('2 次')), `说明到顶原因：${res.accept.issues.join('；')}`)
  assert.equal(res.accept.ok, false, '不假装达标')
})

test('B-01 到点就收尾：后面的块不再写，验收里写明是超时收尾', async () => {
  resetSeq()
  fake.responder = () => ({ chunks: prose(400), delayMs: 8 })
  const { res } = await run({ doc: makeDoc(600), sectionId: 's1', instruction: '', words: 600 }, { deadlineMs: 80 })
  const n = countPlainChars(res.text)
  assert.ok(n > 0 && n < 540, `只写出到点前的部分：${n}`)
  assert.ok(res.accept.issues.some((x) => x.includes('写作超过')), `说明到点原因：${res.accept.issues.join('；')}`)
  assert.equal(res.accept.ok, false)
})

test('B-02 / A-03 续写：按「还差多少字」规划，只交出新增部分，原文一个字不动', async () => {
  resetSeq()
  const original = prose(3).join('')
  fake.responder = (prompt) => {
    assert.match(prompt, /只需新增约 120 字/, '提示词按剩余字数下达')
    assert.match(prompt, /本次新增的部分/)
    return firehose()
  }
  const { res, streamed } = await run({ doc: makeDoc(600, original), sectionId: 's1', instruction: '', words: 120, mode: 'resume' })
  assert.equal(res.ok, true, res.error)
  assert.equal(res.accept.target, 120, '验收按剩余字数，不按小节契约的 600')
  const n = countPlainChars(res.text)
  assert.ok(n >= 108 && n <= 132, `新增 ${n} 字`)
  assert.equal(res.text.startsWith(original), false, '交出的是新增部分，不是「原文+新增」')
  assert.equal(res.accept.ok, true, JSON.stringify(res.accept))
  // 界面只合并一次：原文 + 新增
  const merged = joinResume(original, res.text)
  assert.equal(countPlainChars(merged), countPlainChars(original) + n)
  assert.ok(merged.startsWith(original), '原文原样保留在最前面')
  assert.equal(dedupeSeam(original, res.text).removed, '', '新增部分开头没有重述原文结尾')
  assert.ok(streamed.length > 0 && res.text.startsWith(streamed), '流式期间显示的是新增部分的前缀')
})

test('B-02 续写字数同样受硬停约束：要 120 字，模型灌一万字也只收 132 字以内', async () => {
  resetSeq()
  fake.responder = () => firehose()
  const { res } = await run({ doc: makeDoc(600, prose(3).join('')), sectionId: 's1', instruction: '', words: 120, mode: 'resume' })
  assert.ok(countPlainChars(res.text) <= 132)
  assert.equal(res.accept.ok, true, JSON.stringify(res.accept))
})

test('B-03 接缝去重：续写开头把原文最后一句重说了一遍，去掉；块与块之间重述上一段结尾，去掉', async () => {
  // 续写：模型先把原文最后一句照抄一遍再往下写
  resetSeq()
  const originalSentences = prose(3)
  const original = originalSentences.join('')
  let first = true
  fake.responder = () => {
    if (first) {
      first = false
      return { chunks: [originalSentences[2], ...prose(400)], delayMs: 1 }
    }
    return firehose()
  }
  const resumeRes = await run({ doc: makeDoc(600, original), sectionId: 's1', instruction: '', words: 120, mode: 'resume' })
  const addition = resumeRes.res.text
  assert.equal(resumeRes.res.ok, true, resumeRes.res.error)
  const merged = joinResume(original, addition)
  assert.ok(merged.startsWith(original), '原文原样保留')
  assert.deepEqual(repeatedSentences(merged), [], '原文 + 新增里没有同一句出现两次')
  assert.equal(resumeRes.res.accept.ok, true, `重述的那一句不算进新增，字数仍然守约：${JSON.stringify(resumeRes.res.accept)}`)

  // 分块写作：每一段的开头都把「上一段结尾」的最后一句重说一遍
  resetSeq()
  fake.responder = (prompt) => {
    const tail = /上一段结尾：…([\s\S]*?)…\n/.exec(prompt)
    const restated = tail ? tail[1].split(/(?<=[。！？])/).filter((x) => x.trim()).at(-1) : ''
    return { chunks: [restated, ...prose(400)].filter(Boolean), delayMs: 1 }
  }
  const { res } = await run({ doc: makeDoc(600), sectionId: 's1', instruction: '', words: 600 })
  assert.equal(res.ok, true, res.error)
  assert.deepEqual(repeatedSentences(res.text), [], `重述的句子被去掉：${repeatedSentences(res.text).join(' / ')}`)
  const n = countPlainChars(res.text)
  assert.ok(Math.abs(n - 600) <= 60, `去掉重述后总字数仍然守约：${n}`)
  assert.equal(res.accept.ok, true, JSON.stringify(res.accept))
})

test('B-03 断在半句后续写，模型把这一句从头重说：结果里没有重复的半句', async () => {
  resetSeq()
  const dangling = '量化指标与定性判断之间建立可操作的转换机制，而'
  const answers = [
    // 第一块停在半句（模型输出被长度上限打断）
    { text: `评价体系需要兼顾效率与公平。${dangling}`, stopReason: 'length' },
    // 断点续写：模型没有接着写，而是把这一句从主语开始重说了一遍
    { text: `${dangling}定性材料需要逐条编码。` },
    // 之后补写
    { text: prose(3).join('') }
  ]
  fake.responder = () => answers.shift() ?? { text: prose(3).join('') }
  const { res } = await run({ doc: makeDoc(200), sectionId: 's1', instruction: '', words: 200 })
  assert.equal(res.ok, true, res.error)
  assert.equal(res.text.split('建立可操作的转换机制').length - 1, 1, `这一句只出现一次：${res.text}`)
  assert.ok(res.text.includes(`${dangling}定性材料需要逐条编码。`), '半句被接上，内容没有丢')
  assert.doesNotMatch(res.text, /转换机制，而量化指标/)
})

test('A-03 流式期间的正文永远是「原文 + 新增」：中途任何一次采样的长度都不会低于原长度', async () => {
  resetSeq()
  const original = prose(12).join('')
  fake.responder = () => firehose()
  const doc = makeDoc(600, original)
  const acc = { base: original, text: '' }
  const lengths = []
  const res = await writeSection(
    cfg,
    { doc, sectionId: 's1', instruction: '', words: 200, mode: 'resume' },
    new AbortController().signal,
    (t) => {
      acc.text += t
      lengths.push(countPlainChars(resumeDisplay(acc)))
    }
  )
  assert.equal(res.ok, true, res.error)
  assert.ok(lengths.length > 3)
  assert.ok(Math.min(...lengths) >= countPlainChars(original), `最短的一次采样 ${Math.min(...lengths)} 不低于原文 ${countPlainChars(original)}`)
  assert.equal(Math.max(...lengths), countPlainChars(resumeDisplay(acc)), '只增不减')
  const final = joinResume(original, res.text)
  assert.equal(countPlainChars(final), countPlainChars(original) + countPlainChars(res.text), '收尾只合并一次')
})

test('B-01 长句模型：句子里 300 字不见句号，照样不超过上限，结尾不留半句', async () => {
  // 每 10 个字一片，一句 240 多字才出现句号：块的上限里找不到句末标点，只能硬切再补
  resetSeq()
  const longSentence = `${'本研究采用分层抽样的方法，'.repeat(20)}据此检验假设。`
  fake.responder = () => ({ chunks: longSentence.match(/.{1,10}/g).concat(prose(60)), delayMs: 1 })
  const { res, streamed } = await run({ doc: makeDoc(200), sectionId: 's1', instruction: '', words: 200 })
  assert.equal(res.ok, true, res.error)
  const n = countPlainChars(res.text)
  assert.ok(n <= 220, `不超过契约上限：${n}`)
  assert.ok(/[。！？]/.test(res.text.trim().slice(-1)), '结尾是完整句，没有半句')
  assert.ok(n >= 100, `不是靠把正文砍空来达标的：${n}`)
})

test('模型每次只肯写一句：不硬凑、不假装达标，字数偏少如实报告，写出来的照常保存', async () => {
  resetSeq()
  fake.responder = () => ({ text: next() })
  const before = fake.requests.length
  const { res } = await run({ doc: makeDoc(200), sectionId: 's1', instruction: '', words: 200 })
  assert.equal(res.ok, true, res.error)
  assert.ok(countPlainChars(res.text) >= 100, `写出来的都保留：${countPlainChars(res.text)}`)
  assert.equal(res.accept.ok, false)
  assert.ok(res.accept.issues.some((x) => x.includes('字数偏少')), res.accept.issues.join('；'))
  assert.ok(fake.requests.length - before <= 8, `补写有度：${fake.requests.length - before} 次`)
})

test('拒写的模型：每块补一次要求后不再追着要，调用有上限', async () => {
  fake.responder = () => ({ text: '材料不足，无法撰写这一节。' })
  const before = fake.requests.length
  const { res } = await run({ doc: makeDoc(600), sectionId: 's1', instruction: '', words: 600 })
  const made = fake.requests.length - before
  assert.ok(made <= maxSectionCalls(3), `调用 ${made} 次`)
  assert.equal(res.ok === false || res.accept?.ok === false, true, '不假装达标')
})

test('中途停止：立刻返回，不再发请求，正文不落盘', async () => {
  resetSeq()
  fake.responder = () => ({ chunks: prose(400), delayMs: 5 })
  const ac = new AbortController()
  const statuses = []
  let calls = 0
  const started = fake.requests.length
  const p = writeSection(cfg, { doc: makeDoc(2000), sectionId: 's1', instruction: '', words: 2000 }, ac.signal, () => undefined, (s) => {
    statuses.push(s)
    if (++calls === 1) setTimeout(() => ac.abort(), 30)
  })
  const res = await p
  assert.equal(res.ok, false)
  assert.equal(res.error, '已停止')
  assert.equal(res.text, undefined)
  const after = fake.requests.length
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(fake.requests.length, after, '停止之后没有再发请求')
})

test('B-05 本节挂载素材进入取材轮和正文轮，未挂资料不混入提示词', async (t) => {
  // 这里只验来源注入，不经 saveSnippet → ensureDataDir 触发真实旧目录迁移。
  // 同时在实际读取前拦截越界 I/O，避免未来夹具回归后读到用户资料。
  const blockedReads = []
  for (const method of ['readFile', 'readdir', 'copyFile']) {
    const original = fs[method]
    t.mock.method(fs, method, async (file, ...args) => {
      const relative = path.relative(tmp, path.resolve(String(file)))
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        blockedReads.push({ method, file: String(file) })
        throw new Error('B-05 测试拒绝读取隔离根外的文件')
      }
      return original(file, ...args)
    })
  }
  const attached = { id: 'b05-attached', kind: 'data', projectId: 'b05-test', text: '隔离调研样本为312家机构，相关系数0.14。', original: 'The survey includes 312 institutions.', source: { docName: '测试调查' } }
  const unattached = { id: 'b05-unattached', kind: 'data', projectId: 'b05-test', text: '未挂载资料：另一组样本为999家。', source: { docName: '无关调查' } }
  const dataRoot = path.join(tmp, 'data')
  const markerDir = path.join(dataRoot, '.legacy-merged')
  const markerSnapshot = async () => Promise.all((await fs.readdir(markerDir)).sort().map(async (name) => [name, await fs.readFile(path.join(markerDir, name), 'utf8')]))
  const markersBefore = await markerSnapshot()
  await fs.mkdir(dataRoot, { recursive: true })
  await fs.writeFile(path.join(dataRoot, 'snippets.json'), JSON.stringify([attached, unattached]), { flag: 'wx' })
  const doc = makeDoc(200, '', { projectId: 'b05-test' })
  doc.sections[0].sources = [{ snippetId: attached.id }]
  const assertEvidence = (context) => {
    const prompt = `${context.systemPrompt}\n${JSON.stringify(context.messages)}`
    assert.ok(prompt.includes(attached.text), '取材和正文请求必须真正读到所挂资料，不能只看到标题或著录')
    assert.ok(prompt.includes(attached.original), '原文一起注入以便核对')
    assert.ok(!prompt.includes('未挂载资料'), '只使用本节挂载的来源')
  }
  fake.responder = (_prompt, context) => {
    assertEvidence(context)
    return { text: '- 样本312家机构，相关系数0.14。' }
  }
  const facts = await gatherFacts(cfg, doc, 's1', new AbortController().signal)
  assert.equal(facts.ok, true, facts.error)
  assert.deepEqual(facts.cards, ['样本312家机构，相关系数0.14。'])
  doc.sections[0].facts = facts.cards
  resetSeq()
  fake.responder = (_prompt, context) => { assertEvidence(context); return firehose(0) }
  const { res } = await run({ doc, sectionId: 's1', words: 200, instruction: '' })
  assert.equal(res.ok, true, res.error)
  assert.deepEqual(blockedReads, [], '来源注入只读取本测试隔离数据')
  assert.deepEqual(await markerSnapshot(), markersBefore, '共享 helper 的 legacy 屏蔽标记不得被迁移改写')
})

test('F-04 paper accounting failure cannot become partial success, including a block-limit stop', async () => {
  for (const output of ['short', 'block-limit']) {
    resetSeq()
    fake.responder = () => output === 'short' ? { text: '已收到但尚未结算的正文。' } : firehose(0)
    const ledgerFile = path.join(tmp, 'data', 'pi', 'costs.jsonl')
    await fs.mkdir(path.dirname(ledgerFile), { recursive: true })
    const saved = await fs.readFile(ledgerFile).catch(() => undefined)
    await fs.rm(ledgerFile, { force: true })
    await fs.mkdir(ledgerFile)
    const before = fake.requests.length
    try {
      const { res } = await run({ doc: makeDoc(200), sectionId: 's1', instruction: '', words: 200 })
      assert.equal(res.ok, false, output)
      assert.match(res.error, /预算或费用持久化失败/)
      const sent = fake.requests.length - before
      assert.ok(sent <= (output === 'short' ? 1 : 2), 'only the current block and an already-started prefetch may reach the provider')
      assert.equal(res.text, undefined)
    } finally {
      await fs.rm(ledgerFile, { recursive: true, force: true })
      if (saved) await fs.writeFile(ledgerFile, saved)
    }
  }
})

test('F-04 inner paper timeout aborts then waits for the actual iterator cleanup instead of racing it', { timeout: 10000 }, async (t) => {
  const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done }); return { promise, resolve } }
  const started = deferred(), draining = deferred(), drain = deferred(), timers = []
  const original = fake.stream
  const realTimeout = globalThis.setTimeout
  let pending, settled = false
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay >= 15000) { timers.push({ callback, delay }); return {} }
    return realTimeout(callback, delay, ...args)
  })
  fake.stream = (_model, _context, options) => (async function* () {
    started.resolve()
    await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }))
    try { yield { type: 'error', reason: 'aborted', error: { errorMessage: 'fixture timeout aborted' } } }
    finally { draining.resolve(); await drain.promise }
  })()
  t.after(async () => { drain.resolve(); await pending; fake.stream = original })
  pending = gatherFacts(cfg, makeDoc(200), 's1', new AbortController().signal)
    .then((result) => { settled = true; return result })
  await started.promise
  // Advance the operation deadline too, so its ordinary no-text retry is not eligible.
  const expiredAt = Date.now() + 180001
  t.mock.method(Date, 'now', () => expiredAt)
  // Fire both the deadline and any legacy hard guard without waiting several minutes.
  for (const timer of timers) timer.callback()
  await draining.promise
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(settled, false, 'an aborted request is still running until provider cleanup and accounting finish')
  drain.resolve()
  const result = await pending
  assert.equal(result.ok, false)
  assert.match(result.error, /超时|超过/)
})

test.after(() => fs.rm(tmp, { recursive: true, force: true }))
