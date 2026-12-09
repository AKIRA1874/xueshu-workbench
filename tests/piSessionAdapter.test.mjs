import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installFakeModel, until, seenText, FAKE_MODEL } from './helpers/fakeModel.mjs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-pi-adapter-'))
process.env.XUESHU_DATA_ROOT = path.join(tmp, 'data')
process.env.XUESHU_DATA_DIR = path.join(tmp, 'data')
const workspace = path.join(tmp, 'workspace')
await fs.mkdir(workspace, { recursive: true })
const fake = await installFakeModel()
const { ChatSession } = await import('../src/engine/session.ts')
const { DEFAULT_CONFIG } = await import('../src/main/config.ts')
const store = await import('../src/main/store.ts')
const { createTaskResources } = await import('../src/main/taskResources.ts')
const { readUsageSummary } = await import('../src/pi/ledger.ts')
const cfg = { ...DEFAULT_CONFIG, permission: 'confirm', workspace: { roots: [workspace], defaultRoot: workspace }, runtime: { ...DEFAULT_CONFIG.runtime, telemetry: false, tokenBudget: 100000, maxTurns: 100 } }

test('legacy-store compatibility uses the real high-level runtime for send/tool/approval/stop/restore/model/usage', { timeout: 20000 }, async (t) => {
  t.after(async () => { await s?.waitForIdle(); await s?.runPersistChain; await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) })
  const skillDir = path.join(workspace, '.agents', 'skills', 'local')
  await fs.mkdir(skillDir, { recursive: true })
  await fs.writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: local\ndescription: local skill metadata\n---\nONLY-LOAD-EXPLICITLY-391')
  const resources = await createTaskResources({ workspaceRoots: [workspace], userRoot: path.join(tmp, 'resources'), internalRoot: path.join(tmp, 'internal') })
  const extraTools = await resources.createAgentTools()
  const approvals = [], done = [], modelIds = []
  let allow = true, state = {}, s
  const actualStream = fake.stream
  fake.stream = (model, context, options) => { modelIds.push(model.id); return actualStream(model, context, options) }
  const sid = 'f01-single-authority'
  const record = (messages) => ({ id: sid, title: 'adapter experiment', project: '', projectId: '', workspaceDir: workspace, pinned: false, archived: false, createdAt: 1, updatedAt: Date.now(), lastMessageAt: Date.now(), messageCount: messages.length, messages, ui: [], runtimeState: state })
  const callbacks = {
    onDelta: () => undefined, onToolStart: () => undefined, onToolEnd: () => undefined,
    onDone: (event) => done.push(event),
    onConfirm: async (event) => { approvals.push(structuredClone(event)); return allow },
    onTranscript: async (messages) => { state = s.captureRuntimeState(); await store.writeSession(record(messages)) }
  }
  s = new ChatSession(cfg, callbacks, () => undefined, [], [workspace], sid, extraTools, resources.advertisement())
  fake.queue = [{ toolCalls: [{ name: 'write_file', args: { path: 'approved.txt', content: 'APPROVED-PREVIEW-391' } }] }, { text: 'saved' }]
  await s.prompt('write approved file')
  assert.equal(await fs.readFile(path.join(workspace, 'approved.txt'), 'utf8'), 'APPROVED-PREVIEW-391')
  assert.equal(approvals[0].args.content, 'APPROVED-PREVIEW-391')
  assert.doesNotMatch(seenText(fake.requests[0]), /ONLY-LOAD-EXPLICITLY-391/)
  assert.equal(fake.requests.length, 2)
  assert.ok(s.currentRun.steps.some((step) => step.tool === 'write_file'))
  allow = false
  fake.queue = [{ toolCalls: [{ name: 'write_file', args: { path: 'denied.txt', content: 'DENIED' } }] }, { text: 'denied correctly' }]
  await s.prompt('write denied file')
  await assert.rejects(() => fs.stat(path.join(workspace, 'denied.txt')), { code: 'ENOENT' })
  allow = true
  fake.queue = [{ toolCalls: [{ name: 'load_skill', args: { name: 'local' } }] }, { text: 'skill loaded' }]
  await s.prompt('load local skill')
  assert.match(seenText(fake.requests.at(-1)), /ONLY-LOAD-EXPLICITLY-391/)
  fake.queue = [{ chunks: ['before-stop', '-late-should-not-complete'], delayMs: 200 }]
  const streaming = s.prompt('stop and resume this task')
  await until(() => fake.requests.length === 7, { label: 'stop experiment request' })
  s.abort(); await streaming
  assert.equal(done.at(-1).finishReason, 'abort')
  const originalHistory = structuredClone(s.messages)
  const saved = await store.readSession(sid)
  assert.ok(saved.messages.length >= originalHistory.length)
  const runtime = s.captureRuntimeState()
  const restored = new ChatSession(cfg, callbacks, () => undefined, saved.messages, [workspace], sid, extraTools, resources.advertisement())
  s = restored
  restored.adoptRuntimeState(runtime)
  await restored.restoreTaskRun()
  await restored.setModel({ ...FAKE_MODEL, id: 'fake-switched-model' })
  fake.queue = [{ text: 'restored with original evidence' }]
  await restored.continueRun()
  assert.equal(modelIds.at(-1), 'fake-switched-model')
  assert.match(seenText(fake.requests.at(-1)), /APPROVED-PREVIEW-391/)
  assert.equal(await fs.readFile(path.join(workspace, 'approved.txt'), 'utf8'), 'APPROVED-PREVIEW-391')
  assert.equal(fake.requests.length, 8)
  const summary = await readUsageSummary()
  assert.ok(JSON.stringify(summary).includes('input'))
  assert.equal(restored.high.sdk.constructor.name, 'AgentSession')
  assert.equal(restored.backend, 'legacy', 'only the legacy transcript persistence path remains in this compatibility scenario')
  console.log('PI_LEGACY_COMPATIBILITY real AgentSession + in-memory SessionManager; legacy host transcript persistence, TaskRun and request accounting exercised; disk production authority is tested separately')
  console.log(`F01_ADAPTER_FACTS requests=${fake.requests.length} approvals=${approvals.length} model=${modelIds.at(-1)} transcript=${restored.messages.length} savedFile=APPROVED-PREVIEW-391 deniedFile=absent`)
})
