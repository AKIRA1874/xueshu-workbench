import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installFakeModel, seenText } from './helpers/fakeModel.mjs'
import { recoveryHistory, persistedRecovery, integrationForHandle, enableSdkRecovery } from './helpers/contextRecovery.mjs'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-overflow-resource-matrix-'))
process.env.XUESHU_DATA_ROOT = path.join(root, 'data')
process.env.XUESHU_DATA_DIR = path.join(root, 'data')
process.env.APPDATA = path.join(root, 'appdata')
const fake = await installFakeModel()
const originalFetch = globalThis.fetch
globalThis.fetch = () => { throw new Error('M06/M15 matrix forbids real network requests') }
const { DEFAULT_CONFIG } = await import('../src/main/config.ts')
const { ChatSession } = await import('../src/engine/session.ts')
const { createTaskResources } = await import('../src/main/taskResources.ts')
const { createPiTaskResourceLoader } = await import('../src/main/piTaskResources.ts')
const { ACADEMIC_CONTRACT_MARKER } = await import('../src/pi/academicSummary.ts')
const sessions = []
after(async () => {
  for (const session of sessions) await session.dispose()
  globalThis.fetch = originalFetch
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
})
const toolStep = (...calls) => ({ toolCalls: calls.map(([name, args]) => ({ name, args })), stopReason: 'toolUse' })
function summaryReply(context, contracts) {
  const last = context.messages.at(-1).content
  if (typeof last !== 'string' || !last.startsWith(ACADEMIC_CONTRACT_MARKER)) return null
  const contract = JSON.parse(last.slice(ACADEMIC_CONTRACT_MARKER.length).split('\nEND_HOST_ACADEMIC_SUMMARY_CONTRACT')[0])
  contracts.push(contract)
  return { text: JSON.stringify({ contract, narrative: [] }) }
}
async function fixture(id, extras = {}) {
  const workspace = path.join(root, id)
  await fs.mkdir(workspace, { recursive: true })
  fake.requests = []; fake.queue = []; fake.responder = null
  fake.model = { ...fake.model, contextWindow: 128000, input: ['text', 'image'] }
  const persistence = await persistedRecovery(process.env.XUESHU_DATA_ROOT, workspace, id,
    recoveryHistory(fake.model, '约束：保留 M06-M15 唯一来源；已经写入的内容禁止再次提交。'))
  const cfg = { ...DEFAULT_CONFIG, permission: 'full',
    llm: { ...DEFAULT_CONFIG.llm, vision: true, contextWindow: 128000, model: fake.model.id, apiKey: 'fixture-no-real-key' },
    workspace: { defaultRoot: workspace, roots: [workspace] },
    runtime: { ...DEFAULT_CONFIG.runtime, telemetry: false, tokenBudget: 2000000, maxTurns: 40 } }
  async function open(handle = persistence.handle, options = extras) {
    const done = [], tools = []
    const session = new ChatSession(cfg, {
      onDelta() {}, onToolStart: (info) => tools.push(info), onToolEnd() {}, onDone: (info) => done.push(info),
      onConfirm: async () => true
    }, () => {}, [], [workspace], id, options.tools ?? [], options.projectRules ?? '', options.advertisement ?? '',
    { ...integrationForHandle(handle), ...(options.loader ? { resourceLoader: options.loader } : {}) })
    sessions.push(session)
    const events = await enableSdkRecovery(session)
    session.high.settingsManager.applyOverrides({ compaction: { enabled: true, reserveTokens: 2048, keepRecentTokens: 1 }, retry: { enabled: false } })
    assert.equal(session.backend, 'pi-session-manager')
    assert.equal(session.high.manager.isPersisted(), true)
    return { session, done, tools, events }
  }
  return { ...persistence, workspace, cfg, open }
}
async function readRaw(session, entryId) {
  let offset = 0, text = '', pages = 0, hash
  for (;;) {
    const result = await session.executeApprovedTool('read_context_source', { entryId, offset, limit: 8000 })
    assert.notEqual(result.isError, true)
    const page = result.structuredContent
    assert.equal(page.entryId, entryId)
    hash ??= page.sha256
    assert.equal(page.sha256, hash)
    pages++
    text += page.content
    if (page.nextOffset === undefined) return { text, pages }
    offset = page.nextOffset
  }
}

test('M06 real SDK disk chain combines overflow, multiple tools, an image, a long result and an already committed write without replay', async () => {
  const f = await fixture('m06-combined')
  const committed = path.join(f.workspace, 'committed.txt')
  const source = path.join(f.workspace, 'long-source.txt')
  const image = path.join(f.workspace, 'pixel.png')
  const imageData = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV1sAAAAASUVORK5CYII='
  const longText = `${'background evidence '.repeat(1800)}M06-UNIQUE-MIDDLE-CONSTRAINT${' retained evidence'.repeat(1800)}`
  await fs.writeFile(source, longText)
  await fs.writeFile(image, Buffer.from(imageData, 'base64'))
  const h = await f.open()
  let conversation = 0, writes = 0
  const contracts = []
  const write = h.session.allTools.find((tool) => tool.name === 'write_file')
  const execute = write.execute.bind(write)
  write.execute = (...args) => { writes++; return execute(...args) }
  fake.responder = (_prompt, context) => {
    const summary = summaryReply(context, contracts)
    if (summary) return summary
    conversation++
    if (conversation === 1) return toolStep(['write_file', { path: committed, content: 'M06-COMMITTED-EXACTLY-ONCE' }])
    if (conversation === 2) return toolStep(['read_file', { path: source }], ['read_image', { path: image }])
    if (conversation === 3) return { error: 'maximum context length exceeded' }
    if (conversation === 4) return toolStep(['read_file', { path: committed }])
    return { text: 'M06 checked the committed file without replaying its write.' }
  }
  await h.session.prompt('目标：提交一次文稿，再综合长资料和图片核对；禁止重复提交。')
  assert.equal(conversation, 5)
  assert.equal(writes, 1)
  assert.equal(h.tools.filter((tool) => tool.name === 'write_file').length, 1)
  assert.equal(h.tools.filter((tool) => tool.name === 'read_file').length, 2)
  assert.equal(h.tools.filter((tool) => tool.name === 'read_image').length, 1)
  const overflowInput = fake.requests.filter((request) => !request.prompt.startsWith(ACADEMIC_CONTRACT_MARKER))[2]
  assert.match(seenText(overflowInput), /M06-UNIQUE-MIDDLE-CONSTRAINT/)
  assert.ok(overflowInput.messages.some((message) => message.role === 'toolResult' && message.content.some((part) => part.type === 'image' && part.data === imageData)))
  assert.ok(contracts.length >= 1 && contracts.length <= 2)
  assert.ok(contracts.some((contract) => contract.completedOperations.some((operation) => operation.name === 'write_file' && operation.status === 'reported-success')))
  assert.equal(h.events.filter((event) => event.type === 'compaction_start' && event.reason === 'overflow').length, 1)
  assert.equal(h.events.filter((event) => event.type === 'compaction_end' && event.reason === 'overflow' && event.result && event.willRetry).length, 1)
  assert.equal(h.events.filter((event) => event.type === 'agent_settled').length, 1)
  assert.equal(h.done[0].finishReason, 'stop')
  assert.equal(h.session.captureRuntimeState().budget.requests, fake.requests.length)
  assert.equal(h.session.captureRuntimeState().context, undefined)
  const entries = JSON.parse(JSON.stringify(h.session.high.manager.getEntries()))
  const longSource = entries.find((entry) => entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolName === 'read_file' && entry.message.content.some((part) => part.type === 'text' && part.text.includes('M06-UNIQUE-MIDDLE-CONSTRAINT')))
  const imageSource = entries.find((entry) => entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolName === 'read_image')
  assert.ok(longSource && imageSource)
  await h.session.dispose()
  const reopened = await f.store.open('m06-combined')
  assert.deepEqual(reopened.manager.getEntries(), entries)
  assert.equal(reopened.manager.getEntries().find((entry) => entry.id === imageSource.id).message.content.find((part) => part.type === 'image').data, imageData)
  const resumed = await f.open(reopened)
  const readback = await readRaw(resumed.session, longSource.id)
  assert.equal(readback.text, JSON.stringify(longSource.message))
  assert.ok(readback.pages > 4, 'the long raw result is paged after real disk reopen')
  assert.match(readback.text, /M06-UNIQUE-MIDDLE-CONSTRAINT/)
  fake.requests = []
  fake.responder = () => ({ text: 'M06 resumed from the persisted summary without another commit.' })
  await resumed.session.prompt('只报告已核验的结果，禁止再次写入。')
  assert.equal(fake.requests.length, 1)
  assert.match(seenText(fake.requests[0]), /M06-COMMITTED-EXACTLY-ONCE/)
  assert.equal(resumed.tools.filter((tool) => tool.name === 'write_file').length, 0)
  assert.equal(await fs.readFile(committed, 'utf8'), 'M06-COMMITTED-EXACTLY-ONCE')
  await resumed.session.dispose()
})

test('M15 long project rules and on-demand skill body coexist in one actual provider request and survive SDK overflow plus disk reopen', async () => {
  const f = await fixture('m15-combined')
  const rulesFile = path.join(f.workspace, 'AGENTS.md')
  const rules = `M15-PROJECT-RULE-HEAD\n${'project policy '.repeat(230)}\nM15-PROJECT-RULE-MIDDLE\n${'bounded policy '.repeat(500)}\nM15-OUTSIDE-RULE-CAP`
  const skillFile = path.join(f.workspace, '.agents', 'skills', 'matrix-review', 'SKILL.md')
  const skillBody = `M15-DEFERRED-SKILL-BODY\n约束：必须核对 M15-SKILL-UNIQUE-LIMIT。\n${'用原始材料核对记录。'.repeat(300)}`
  await fs.mkdir(path.dirname(skillFile), { recursive: true })
  await fs.writeFile(rulesFile, rules)
  await fs.writeFile(skillFile, `---\nname: matrix-review\ndescription: Review controlled matrix evidence\n---\n${skillBody}`)
  const resources = await createTaskResources({ workspaceRoots: [f.workspace], userRoot: path.join(root, 'empty-user'), internalRoot: path.join(root, 'resources') })
  const resourceTools = await resources.createAgentTools()
  const loader = await createPiTaskResourceLoader(resources)
  const extras = { tools: resourceTools, loader, projectRules: await fs.readFile(rulesFile, 'utf8'), advertisement: loader.getSkillAdvertisement() }
  assert.match(extras.advertisement, /matrix-review/)
  assert.doesNotMatch(extras.advertisement, /M15-DEFERRED-SKILL-BODY/)
  const h = await f.open(undefined, extras)
  const contracts = []
  let conversation = 0
  fake.responder = (_prompt, context) => {
    const summary = summaryReply(context, contracts)
    if (summary) return summary
    conversation++
    if (conversation === 1) return toolStep(['load_skill', { name: 'matrix-review' }])
    if (conversation === 2) return { error: 'maximum context length exceeded' }
    return { text: 'M15 project policy and selected skill were both applied.' }
  }
  await h.session.prompt('目标：按当前项目规则与 matrix-review 技能核验资料。')
  assert.equal(conversation, 3)
  const requests = fake.requests.filter((request) => !request.prompt.startsWith(ACADEMIC_CONTRACT_MARKER))
  assert.match(seenText(requests[0]), /M15-PROJECT-RULE-HEAD/)
  assert.match(seenText(requests[0]), /M15-PROJECT-RULE-MIDDLE/)
  assert.doesNotMatch(seenText(requests[0]), /M15-DEFERRED-SKILL-BODY|M15-OUTSIDE-RULE-CAP/)
  const combined = seenText(requests[1])
  assert.match(combined, /M15-PROJECT-RULE-HEAD/)
  assert.match(combined, /M15-PROJECT-RULE-MIDDLE/)
  assert.match(combined, /M15-DEFERRED-SKILL-BODY/)
  assert.match(combined, /M15-SKILL-UNIQUE-LIMIT/)
  assert.match(combined, /<available_skills>/)
  assert.equal(h.tools.filter((tool) => tool.name === 'load_skill').length, 1)
  assert.ok(contracts.length >= 1 && contracts.length <= 2)
  assert.equal(h.events.filter((event) => event.type === 'compaction_end' && event.reason === 'overflow' && event.result).length, 1)
  assert.equal(h.events.filter((event) => event.type === 'agent_settled').length, 1)
  assert.equal(h.done[0].finishReason, 'stop')
  const entries = JSON.parse(JSON.stringify(h.session.high.manager.getEntries()))
  const loadedSkill = entries.find((entry) => entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolName === 'load_skill')
  assert.ok(loadedSkill)
  await h.session.dispose()
  const reopened = await f.store.open('m15-combined')
  assert.deepEqual(reopened.manager.getEntries(), entries)
  const resumed = await f.open(reopened, extras)
  assert.equal((await readRaw(resumed.session, loadedSkill.id)).text, JSON.stringify(loadedSkill.message))
  fake.requests = []
  fake.responder = () => ({ text: 'M15 continued from disk with project rules and skill evidence.' })
  await resumed.session.prompt('继续核验，不重复加载已读技能。')
  assert.equal(fake.requests.length, 1)
  assert.match(seenText(fake.requests[0]), /M15-PROJECT-RULE-MIDDLE/)
  assert.match(seenText(fake.requests[0]), /M15-DEFERRED-SKILL-BODY/)
  assert.equal(resumed.tools.filter((tool) => tool.name === 'load_skill').length, 0)
  await resumed.session.dispose()
})
