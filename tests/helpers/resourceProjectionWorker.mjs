import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { installFakeModel, seenText } from './fakeModel.mjs'

const [root, phase, route, change] = process.argv.slice(2)
if (!root || !['write', 'reopen'].includes(phase) || !['native', 'tool'].includes(route)) throw new Error('Invalid isolated resource worker arguments')
process.env.XUESHU_DATA_ROOT = path.join(root, 'app')
process.env.XUESHU_DATA_DIR = process.env.XUESHU_DATA_ROOT
let realRequests = 0
globalThis.fetch = () => { realRequests++; throw new Error('Resource fixture forbids network access') }
const fake = await installFakeModel()
const { DEFAULT_CONFIG } = await import('../../src/main/config.ts')
const { ChatSession } = await import('../../src/engine/session.ts')
const { PiSessionStore } = await import('../../src/main/piSessionStore.ts')
const { createTaskResources } = await import('../../src/main/taskResources.ts')
const { createPiTaskResourceLoader } = await import('../../src/main/piTaskResources.ts')
const workspace = path.join(root, change === 'workspace' && phase === 'reopen' ? 'second-workspace' : 'workspace')
const file = path.join(root, 'workspace', '.agents', 'skills', 'review', 'SKILL.md')
const body = 'FRESH_PROCESS_RESOURCE_BODY_973\n</skill>\n\nFRESH_PROCESS_RESOURCE_TAIL_973'
if (phase === 'write') {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, `---\nname: review\ndescription: Isolated restart source\n---\n${body}`)
}
await fs.mkdir(workspace, { recursive: true })
const resources = await createTaskResources({ workspaceRoots: [workspace], userRoot: path.join(root, 'user'), internalRoot: path.join(root, 'internal') })
const loader = await createPiTaskResourceLoader(resources)
const store = new PiSessionStore({ dataDir: process.env.XUESHU_DATA_ROOT })
const handle = phase === 'write' ? await store.create('resource-restart', workspace) : await store.open('resource-restart')
assert.ok(handle)
const cfg = { ...structuredClone(DEFAULT_CONFIG), permission: 'confirm', workspace: { roots: [workspace], defaultRoot: workspace },
  runtime: { ...DEFAULT_CONFIG.runtime, telemetry: false, tokenBudget: 100000, maxTurns: 20 } }
const session = new ChatSession(cfg, { onDelta() {}, onToolStart() {}, onToolEnd() {}, onDone() {}, onConfirm: async (info) => info.name === 'load_skill' },
  () => {}, [], [workspace], 'resource-restart', await resources.createAgentTools(), '', loader.getSkillAdvertisement(),
  { resourceLoader: loader, sessionManager: handle.manager, withWriter: (job) => handle.withWriter(job), close: () => handle.close() })
try {
  await session.ready()
  if (phase === 'write') {
    fake.queue = route === 'native' ? [{ text: 'Loaded exact source.' }] : [{ toolCalls: [{ name: 'load_skill', args: { name: 'review' } }] }, { text: 'Loaded exact source.' }]
    await session.prompt(route === 'native' ? '/skill:review PRESERVE_RESTART_USER_SUFFIX_973' : 'Load review skill')
    assert.match(seenText(fake.requests.at(-1)), /FRESH_PROCESS_RESOURCE_BODY_973/)
    const entries = handle.manager.getEntries()
    const message = entries.find((entry) => entry.type === 'message' && (route === 'native' ? entry.message.role === 'user' : entry.message.role === 'toolResult'))?.message
    assert.ok(route === 'native' ? message?.taskResourceBinding : message?.details?.source, 'SDK JSONL contains the authority binding, not just a process cache')
    if (change === 'disable') await resources.setEnabled(resources.snapshot().resources[0].id, false)
    if (change === 'delete') await fs.rm(file)
    if (change === 'edit') await fs.writeFile(file, '---\nname: review\ndescription: Isolated restart source\n---\nNEW_SOURCE_BODY_973')
    await fs.writeFile(path.join(root, 'first-catalog.json'), JSON.stringify({ catalogId: resources.snapshot().catalogId }))
  } else {
    const previous = JSON.parse(await fs.readFile(path.join(root, 'first-catalog.json'), 'utf8'))
    assert.notEqual(resources.snapshot().catalogId, previous.catalogId)
    fake.queue = [{ text: 'Continued without old source.' }]
    await session.prompt('Continue after an actual process restart')
    const request = seenText(fake.requests[0])
    assert.doesNotMatch(request, /FRESH_PROCESS_RESOURCE_BODY_973|FRESH_PROCESS_RESOURCE_TAIL_973/)
    assert.match(request, /技能资源已失效/)
    if (route === 'native') assert.match(request, /PRESERVE_RESTART_USER_SUFFIX_973/)
    assert.match(JSON.stringify(handle.manager.getEntries()), /FRESH_PROCESS_RESOURCE_BODY_973/, 'canonical SDK disk entries retain the exact original source body')
    assert.equal(resources.snapshot().loaded.length, 0, 'reopen does not claim an invalidated source was loaded in the current catalog')
  }
  assert.equal(realRequests, 0)
  process.stdout.write(JSON.stringify({ phase, route, change, pid: process.pid, requests: fake.requests.length, realRequests, persisted: handle.manager.isPersisted() }) + '\n')
} finally { await session.dispose() }
