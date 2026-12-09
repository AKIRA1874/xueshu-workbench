/**
 * A-01 / A-06 / D-01 / D-02：用真实的 ChatSession + 假模型验证「会话不丢、崩溃后接得上、计量按请求」。
 *
 * 数据根与工作目录是分开的两个临时目录；落盘走真实的 store / taskStore / ledger，
 * 等价于主进程在运行期间做的事。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installFakeModel, until, seenText, FAKE_MODEL } from './helpers/fakeModel.mjs'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-chat-'))
process.env.XUESHU_DATA_ROOT = path.join(tmp, 'data')
process.env.XUESHU_DATA_DIR = path.join(tmp, 'data')
const workspace = path.join(tmp, 'workspace')
await fs.mkdir(workspace, { recursive: true })

const fake = await installFakeModel()

const { DEFAULT_CONFIG } = await import('../src/main/config.ts')
const { ChatSession } = await import('../src/engine/session.ts')
const { SessionLifecycle } = await import('../src/main/sessionLifecycle.ts')
const { installWriteGuard } = await import('../src/main/writeGuard.ts')
const store = await import('../src/main/store.ts')
const { recoverInterruptedRuns } = await import('../src/main/taskRuns.ts')
const { readUsageSummary } = await import('../src/pi/ledger.ts')
const { contextUsage } = await import('../src/shared/contextUsage.ts')
const { userTurnsOf } = await import('../src/shared/transcriptUi.ts')

installWriteGuard()

const cfg = {
  ...DEFAULT_CONFIG,
  permission: 'full',
  workspace: { defaultRoot: workspace, roots: [workspace] },
  runtime: { ...DEFAULT_CONFIG.runtime, telemetry: false }
}
const zeroUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } })

/** 主进程落盘会话时用的最小记录 */
const recordOf = (id, messages, ui = []) => ({
  id,
  title: '测试任务',
  project: '',
  projectId: '',
  workspaceDir: '',
  pinned: false,
  archived: false,
  createdAt: 1,
  updatedAt: Date.now(),
  lastMessageAt: Date.now(),
  messageCount: ui.length,
  messages,
  ui
})

/** 建一个会话：回调记下事件，模型历史每多一条就写进真实的会话文件（主进程的做法） */
async function openSession(sessionId, history = [], extraTools = [], onDelta = () => undefined) {
  const events = { done: [], transcript: 0, logs: [] }
  const s = new ChatSession(
    cfg,
    {
      onDelta,
      onToolStart: () => undefined,
      onToolEnd: () => undefined,
      onDone: (info) => events.done.push(info),
      onConfirm: async () => true,
      onTranscript: async (messages) => {
        events.transcript += 1
        await store.writeSession(recordOf(sessionId, messages))
      }
    },
    (line) => events.logs.push(line),
    history,
    undefined,
    sessionId,
    extraTools
  )
  await s.restoreTaskRun()
  return { s, events }
}

const nonSystem = (messages) => messages.filter((m) => m.role !== 'system')
const lastRequest = () => fake.requests[fake.requests.length - 1]

test('A-01 外观类设置不重建会话；思考档热切换；模型变更用同一份历史与同一个会话 id 重建', async () => {
  fake.queue = []
  const history = [
    { role: 'user', content: '暗号是「青鸟-7」，记住它', timestamp: 1 },
    { role: 'assistant', content: [{ type: 'text', text: '记住了。' }], api: FAKE_MODEL.api, provider: FAKE_MODEL.provider, model: FAKE_MODEL.id, usage: zeroUsage(), stopReason: 'stop', timestamp: 2 }
  ]
  const { s } = await openSession('s-a01', history)
  assert.equal(nonSystem(s.messages).length, 2)

  const rebuilt = []
  const lifecycle = new SessionLifecycle(async (next, h, sid, carry) => {
    rebuilt.push({ sid, history: h, carry })
    const r = await openSession(sid, h)
    r.s.adoptRuntimeState(carry)
    return r.s
  })

  const appearance = { ...cfg, ui: { ...cfg.ui, theme: 'light', fontScale: 1.2 } }
  const r1 = await lifecycle.applyConfig({ prev: cfg, next: appearance, session: s, activeId: 's-a01', busy: false })
  assert.equal(r1.action, 'keep')
  assert.equal(r1.session, s, '外观类设置不动会话对象')

  const thinking = { ...cfg, defaults: { ...cfg.defaults, chat: { ...cfg.defaults.chat, thinking: 'high' } } }
  const r2 = await lifecycle.applyConfig({ prev: cfg, next: thinking, session: s, activeId: 's-a01', busy: false })
  assert.equal(r2.action, 'hot')
  assert.equal(r2.session, s)
  assert.equal(rebuilt.length, 0, 'keep / hot 都不重建')

  // 模型变了：重建，但会话 id、历史、运行状态都是原来那份
  s.setToolEnabled('run_code', false)
  const modelCfg = { ...cfg, defaults: { ...cfg.defaults, chat: { ...cfg.defaults.chat, providerId: 'p1', modelId: 'm1' } } }
  const r3 = await lifecycle.applyConfig({ prev: cfg, next: modelCfg, session: s, activeId: 's-a01', busy: false })
  assert.equal(r3.action, 'rebuild')
  assert.equal(rebuilt.length, 1)
  assert.equal(rebuilt[0].sid, 's-a01', '重建用的是同一个会话 id')
  const s2 = r3.session
  assert.notEqual(s2, s)
  assert.deepEqual(nonSystem(s2.messages), history, '模型历史原样带过去')
  assert.deepEqual(s2.captureRuntimeState(), { disabledTools: ['run_code'] }, '停用过的工具跟着带过去')

  // 追问上一轮：模型这次请求里能看到上一轮的暗号
  fake.queue.push({ text: '暗号是 青鸟-7' })
  await s2.prompt('上一轮的暗号是什么？只回答暗号')
  assert.equal(fake.requests.length, 1)
  assert.match(seenText(lastRequest()), /暗号是「青鸟-7」，记住它/)

  // 落盘后列表里仍然只有这一条会话，界面消息与模型历史的轮次一致
  const ui = [
    { id: 'u1', role: 'user', content: '暗号是「青鸟-7」，记住它', tools: [] },
    { id: 'a1', role: 'assistant', content: '记住了。', tools: [] },
    { id: 'u2', role: 'user', content: '上一轮的暗号是什么？只回答暗号', tools: [] },
    { id: 'a2', role: 'assistant', content: '暗号是 青鸟-7', tools: [] }
  ]
  await store.writeSession(recordOf('s-a01', s2.messages, ui))
  const list = await store.listSessions()
  assert.equal(list.filter((x) => x.id.startsWith('s-a01')).length, 1, '保存设置不会多出一条会话')
  const saved = await store.readSession('s-a01')
  assert.equal(userTurnsOf(saved.ui), nonSystem(saved.messages).filter((m) => m.role === 'user').length)
})

test('A-01 运行中保存设置：先记下，这一轮结束后再重建，历史里包含刚跑完的这一轮', async () => {
  fake.queue = [{ toolCalls: [{ name: 'list_dir', args: { path: workspace } }] }, { text: '好了' }]
  const { s, events } = await openSession('s-a01-busy')
  const rebuilt = []
  const lifecycle = new SessionLifecycle(async (next, h, sid) => {
    rebuilt.push(h)
    return (await openSession(sid, h)).s
  })
  void s.prompt('列一下目录').catch(() => undefined)
  await until(() => fake.requests.length >= 2, { label: '第一步请求' })
  const modelCfg = { ...cfg, runtime: { ...cfg.runtime, maxTurns: 12 } }
  const r = await lifecycle.applyConfig({ prev: cfg, next: modelCfg, session: s, activeId: 's-a01-busy', busy: () => true })
  assert.equal(r.action, 'deferred')
  assert.equal(r.session, s, '运行中不换会话对象')
  await until(() => events.done.length >= 1, { label: '这一轮结束' })
  const after = await lifecycle.applyPending({ session: s, activeId: 's-a01-busy' })
  assert.equal(after.action, 'rebuild')
  const text = JSON.stringify(rebuilt[0])
  assert.ok(text.includes('列一下目录') && text.includes('好了'), '重建带上的历史包含刚跑完的这一轮')
})

test('A-06 实际分片中止：只完成一次 abort，不暴露取消异常，暂停后可原任务续跑', async () => {
  fake.queue = [
    { chunks: ['已输出的片段。', '不应再输出的片段。'], delayMs: 20 },
    { text: '从断点继续完成。' }
  ]
  const deltas = []
  const { s, events } = await openSession('s-a06-abort', [], [], (text) => {
    deltas.push(text)
    // 确认真实 text_delta 已到达再触发用户停止，不用不会响应取消的 hang 夹具。
    if (deltas.length === 1) s.abort()
  })
  const { getTask } = await import('../src/main/taskRuns.ts')
  await s.prompt('分片写一段话，停止后从断点继续')
  await s.waitForIdle()
  const paused = s.currentRun
  assert.equal(events.done.length, 1, '停止只产生一次完成事件')
  assert.equal(events.done[0].finishReason, 'abort')
  assert.equal(events.done[0].error, undefined, '用户可见完成事件不暴露取消异常')
  assert.equal(events.done[0].text, '已输出的片段。')
  assert.deepEqual(deltas, ['已输出的片段。'])
  assert.equal(s.messages.at(-1).stopReason, 'aborted', '底层确实用 aborted 错误消息结束')
  assert.ok(s.messages.at(-1).errorMessage, '保留底层取消诊断，不靠空错误蒙混过关')
  assert.equal(paused.status, 'paused')
  assert.equal(paused.error, undefined)
  assert.ok(!events.logs.some((line) => /任务状态拒绝|prompt 异常/.test(line)), events.logs.join('\n'))
  await until(async () => (await getTask(paused.id))?.status === 'paused', { label: '中止任务暂停落盘' })
  assert.equal((await getTask(paused.id)).eventCount, paused.eventCount)

  await s.continueRun()
  assert.equal(s.currentRun.id, paused.id, '继续使用同一任务，不另建任务')
  assert.equal(s.currentRun.status, 'done')
  assert.deepEqual(events.done.map((d) => [d.finishReason, d.error, d.text]), [
    ['abort', undefined, '已输出的片段。'],
    ['stop', undefined, '从断点继续完成。']
  ])
  assert.ok(!events.logs.some((line) => /任务状态拒绝|续写异常/.test(line)), events.logs.join('\n'))
  await until(async () => (await getTask(paused.id))?.status === 'done', { label: '中止后续跑完成落盘' })
})

test('结束原因：ChatSession 真实模型错误仍以 error 完成并保留错误信息', async () => {
  fake.queue = [{ error: '网络断开' }]
  const { s, events } = await openSession('s-real-error')
  await s.prompt('这次模拟真实请求失败')
  assert.equal(events.done.length, 1)
  assert.equal(events.done[0].finishReason, 'error')
  assert.equal(events.done[0].error, '网络断开')
  assert.equal(s.currentRun.status, 'failed')
  assert.equal(s.currentRun.error, '网络断开')
})

test('A-06 运行中被强杀：重启后点「继续」，模型拿得到原始请求与工具结果，已完成的步骤不重跑', async () => {
  const file = path.join(workspace, 'a06.txt')
  fake.queue = [{ toolCalls: [{ name: 'write_file', args: { path: file, content: '青鸟7' } }] }, { hang: true }, { text: '已经写好了。' }]
  const before = fake.requests.length
  const first = await openSession('s-a06')
  void first.s.prompt(`把暗号写进 ${file}`).catch(() => undefined)
  await until(() => fake.requests.length >= before + 2, { label: '第二步请求（工具已执行完）' })
  // 工具结果一落地就在盘上——不用等整轮结束
  await until(async () => JSON.stringify((await store.readSession('s-a06'))?.messages ?? []).includes('toolResult'), { label: '工具结果落盘' })
  assert.equal(first.events.done.length, 0, '这一轮还没结束')
  // 进程在这里被强杀：会话对象直接丢弃，没有任何收尾
  await recoverInterruptedRuns()

  const persisted = (await store.readSession('s-a06')).messages
  assert.ok(JSON.stringify(persisted).includes('把暗号写进'), '原始请求在盘上')
  assert.ok(JSON.stringify(persisted).includes('已写入'), '工具结果在盘上')

  const restarted = await openSession('s-a06', persisted)
  assert.equal(restarted.s.currentRun?.status, 'paused', '任务恢复为暂停，界面据此给出「继续」')
  await restarted.s.continueRun()
  assert.equal(fake.requests.length, before + 3, '续跑只多发一次请求')
  const seen = seenText(lastRequest())
  assert.match(seen, /把暗号写进/)
  assert.match(seen, /toolResult: 已写入/, '模型看到的是上一步的真实结果，不必重做')
  assert.deepEqual(
    restarted.events.done.map((d) => [d.finishReason, d.text]),
    [['stop', '已经写好了。']]
  )
  assert.equal(restarted.s.currentRun.status, 'done')
  assert.equal(restarted.s.currentRun.steps.filter((x) => x.tool === 'write_file').length, 1, '已完成的步骤没有再执行一次')
  assert.deepEqual(restarted.events.done.map((d) => d.finishReason), ['stop'])
  assert.equal(await fs.readFile(file, 'utf8'), '青鸟7')
})

test('A-06 执行工具途中被强杀：续跑前先核实那一步做没做，模型看到的是核实结论', async () => {
  const doneFile = path.join(workspace, 'did.txt')
  const notFile = path.join(workspace, 'did-not.txt')
  await fs.writeFile(doneFile, '写好了')
  const messages = [
    { role: 'user', content: '把两句话分别写进两个文件', timestamp: 1 },
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'c1', name: 'write_file', arguments: { path: doneFile, content: '写好了' } },
        { type: 'toolCall', id: 'c2', name: 'write_file', arguments: { path: notFile, content: '没写成' } },
        { type: 'toolCall', id: 'c3', name: 'search_text', arguments: { path: workspace, pattern: 'x' } }
      ],
      api: FAKE_MODEL.api,
      provider: FAKE_MODEL.provider,
      model: FAKE_MODEL.id,
      usage: zeroUsage(),
      stopReason: 'stop',
      timestamp: 2
    }
  ]
  await store.writeSession(recordOf('s-a06-dangling', messages))
  fake.queue = [{ text: '收到。' }]
  const before = fake.requests.length
  const { s } = await openSession('s-a06-dangling', messages)
  await s.continueRun()
  assert.equal(fake.requests.length, before + 1, '续跑没有被「上一条是助手消息」卡住')
  const seen = seenText(lastRequest())
  assert.match(seen, /把两句话分别写进两个文件/)
  assert.match(seen, /这一步已经完成/)
  assert.match(seen, /这一步没有生效/)
  assert.match(seen, /结果不确定/, '没法自动核对的步骤不替模型下结论')
  assert.equal(await fs.access(notFile).then(() => false, () => true), true, '核实只看不写')
  const onDisk = JSON.stringify((await store.readSession('s-a06-dangling')).messages)
  assert.ok(onDisk.includes('【系统核实】'), '核实结论补进了模型历史并落盘')
})

test('D-01 上下文占用按最后一次请求的规模算，不按整轮累加', async () => {
  const dirTool = { toolCalls: [{ name: 'list_dir', args: { path: workspace } }] }
  fake.queue = [dirTool, dirTool, dirTool, { text: '好' }]
  const before = fake.requests.length
  const { s, events } = await openSession('s-d01')
  await s.prompt('列三次目录')
  assert.equal(fake.requests.length, before + 4)
  const done = events.done.at(-1)
  assert.equal(done.usage.input, 480, '计费口径仍是整轮累加')
  assert.equal(done.usage.lastRequest.input, 120)
  const full = contextUsage(done.usage, FAKE_MODEL.contextWindow)
  const single = contextUsage(done.usage.lastRequest, FAKE_MODEL.contextWindow)
  assert.equal(full.promptTokens, single.promptTokens)
  assert.equal(full.percent, single.percent)
})

test('D-02 账本的调用数等于真实的模型请求数', async () => {
  fake.queue = [{ toolCalls: [{ name: 'list_dir', args: { path: workspace } }] }, { text: '好' }]
  // 前面的用例留下的是异步的账本写入：先等账本不再变化再取基线
  for (;;) {
    const a = (await readUsageSummary()).total.calls
    await sleep(60)
    if ((await readUsageSummary()).total.calls === a) break
  }
  const before = (await readUsageSummary()).total.calls
  const requestsBefore = fake.requests.length
  const { s, events } = await openSession('s-d02')
  await s.prompt('再列一次目录')
  const made = fake.requests.length - requestsBefore
  assert.equal(made, 2)
  await until(async () => (await readUsageSummary()).total.calls - before >= made, { label: '按请求记账落盘' })
  await sleep(60)
  const after = (await readUsageSummary()).total.calls
  assert.equal(after - before, made)
  assert.equal(events.done.length, 1)
})

test('F-01 ChatSession 实际创建与工具结束链路在截断前持久化引用，失败结果不关联', async () => {
  const results = [
    { text: JSON.stringify({ body: '长结果'.repeat(200), paperId: 'same' }) },
    { text: '结构化译文结果', structuredContent: { docId: 'same' } },
    { text: '{"paperId":"failed"}', isError: true },
    { text: '{"ok":false,"paperId":"refused"}' },
    { text: '{"id":"generic"}' },
    { text: '{"paperId":"blocked"}', structuredContent: { ok: false } }
  ]
  const tools = ['paper_create', 'doc_create', 'failed_lookup', 'refused_lookup', 'lookup', 'blocked_lookup'].map((name, i) => ({
    name, label: name, description: '测试工具，无真实文稿写入', parameters: { type: 'object', properties: {} },
    execute: async () => {
      const { text, ...rest } = results[i]
      return { content: [{ type: 'text', text }], ...rest }
    }
  }))
  fake.queue = [{ toolCalls: tools.map((tool) => ({ name: tool.name, args: {} })) }, { text: '测试结束' }]
  const { s, events } = await openSession('s-f01-refs', [], tools)
  await s.prompt('验证完整结果关联')
  const run = s.currentRun
  assert.equal(run.status, 'done', JSON.stringify(events))
  assert.equal(run.sessionId, 's-f01-refs')
  assert.equal(run.steps[0].detail.length, 300)
  assert.throws(() => JSON.parse(run.steps[0].detail))
  assert.deepEqual(run.documentRefs, [
    { type: 'paper', id: 'same', role: 'artifact' },
    { type: 'doc', id: 'same', role: 'artifact' }
  ])
  const { TaskRunStore } = await import('../src/main/taskStore.ts')
  const reopened = new TaskRunStore(path.join(tmp, 'data', 'tasks'))
  await until(async () => {
    assert.ok(!events.logs.some((line) => line.startsWith('任务账落盘失败')), events.logs.join('\n'))
    return (await reopened.get(run.id))?.status === 'done'
  }, { label: '文稿引用任务落盘' })
  assert.deepEqual((await reopened.get(run.id)).documentRefs, run.documentRefs)
})

test('F-01 TaskRunStore 跨实例读写同一快照串行，读取未释放时最终引用保存必须排队', async (t) => {
  const { TaskRunStore } = await import('../src/main/taskStore.ts')
  const root = path.join(tmp, 'data', 'snapshot-contention')
  const writer = new TaskRunStore(root)
  const reader = new TaskRunStore(root)
  const run = { id: 'snapshot-contention', sessionId: 's-f01-contention', status: 'running', documentRefs: [] }
  await writer.save(run)
  const file = path.join(root, `${run.id}.json`)
  const readFile = fs.readFile
  const mkdir = fs.mkdir
  let releaseRead
  let enterRead
  let readPending = false
  const entered = new Promise((resolve) => { enterRead = resolve })
  const released = new Promise((resolve) => { releaseRead = resolve })
  t.mock.method(fs, 'readFile', async (target, ...args) => {
    if (target !== file) return readFile(target, ...args)
    readPending = true
    enterRead()
    try { await released; return await readFile(target, ...args) }
    finally { readPending = false }
  })
  t.mock.method(fs, 'mkdir', async (target, ...args) => {
    if (target === root) assert.equal(readPending, false, '读取仍占用同一路径时不能开始快照替换')
    return mkdir(target, ...args)
  })
  const reading = reader.get(run.id)
  await entered
  const completed = { ...run, status: 'done', documentRefs: [{ type: 'paper', id: 'saved', role: 'artifact' }] }
  const saving = writer.save(completed)
  releaseRead()
  const [previous] = await Promise.all([reading, saving])
  assert.deepEqual(previous, run)
  assert.deepEqual(await reader.get(run.id), completed)
  const { serialize } = await import('../src/main/atomic.ts')
  await serialize(file, async () => {
    await writer.save(completed)
    assert.deepEqual(await reader.get(run.id), completed, '同 key 外层锁内重入不会自锁')
  })
})

test.after(() => fs.rm(tmp, { recursive: true, force: true }))
