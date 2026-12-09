import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { Agent, runToolCall } from '@earendil-works/pi-agent-core'
import {
  AgentSession, SessionManager, SettingsManager, createExtensionRuntime, createSyntheticSourceInfo
} from '@earendil-works/pi-coding-agent'
import { createTaskResources } from '../src/main/taskResources.ts'
import { createPiTaskResourceLoader } from '../src/main/piTaskResources.ts'

async function fixture(t, options = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'task-resources-sdk-'))
  t.after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 4 }))
  const workspace = path.join(base, 'workspace')
  const put = async (relative, content) => {
    const file = path.join(base, relative)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, content)
    return file
  }
  const create = () => createTaskResources({ workspaceRoots: [workspace], userRoot: path.join(base, 'user'), internalRoot: path.join(base, 'internal'), ...options })
  return { base, workspace, put, create }
}
const trustOf = ({ id, entry, version, sha256 }) => ({ id, entry, version, sha256 })
const assistantMessage = {
  role: 'assistant', content: [], api: 'openai-completions', provider: 'offline', model: 'offline', stopReason: 'toolUse', timestamp: 124,
  usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
}
const runTool = (agent, name, args = {}) => runToolCall({ type: 'toolCall', id: 'sdk-boundary-call', name, arguments: args }, {
  tools: agent.state.tools, assistantMessage, context: { messages: agent.state.messages, tools: agent.state.tools },
  beforeToolCall: agent.beforeToolCall, afterToolCall: agent.afterToolCall
})

test('pinned coding-agent SDK accepts a complete managed ResourceLoader with official resource types', async (t) => {
  const packageFile = path.resolve(path.dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))), '..', 'package.json')
  assert.equal(JSON.parse(await fs.readFile(packageFile, 'utf8')).version, '1.7.0')
  const projectPackage = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(projectPackage.dependencies['@earendil-works/pi-coding-agent'], '1.7.0')
  const f = await fixture(t)
  const file = await f.put('workspace/.agents/skills/offline/SKILL.md', '---\ndescription: Offline instructions\nmetadata: {labels: [offline]}\n---\nDEFERRED_SKILL_BODY')
  await f.put('workspace/.agents/prompts/summary.md', '---\ndescription: Native template\nargument-hint: "<topic>"\n---\nSummary $1')
  const resources = await f.create()
  const loader = await createPiTaskResourceLoader(resources)
  for (const method of ['getExtensions', 'getSkills', 'getPrompts', 'getThemes', 'getAgentsFiles', 'getSystemPrompt', 'getSystemPromptSource', 'getAppendSystemPrompt', 'getAppendSystemPromptSources', 'extendResources', 'reload']) assert.equal(typeof loader[method], 'function', method)
  assert.deepEqual(loader.getExtensions().extensions, [], 'customTools assembly is the default; no duplicate tool extension')
  assert.equal(loader.getSkills().skills[0].filePath, file)
  assert.equal(loader.getSkills().skills[0].baseDir, path.dirname(file))
  assert.equal(loader.getSkills().skills[0].sourceInfo.scope, 'project')
  assert.equal(loader.getPrompts().prompts[0].content, 'Summary $1')
  assert.equal(loader.getPrompts().prompts[0].argumentHint, '<topic>')
  assert.doesNotMatch(JSON.stringify(resources.snapshot()), /DEFERRED_SKILL_BODY|Summary \$1/)
  assert.doesNotMatch(loader.getSkillAdvertisement(), /DEFERRED_SKILL_BODY/)
  assert.equal(await fs.stat(path.join(f.base, 'internal')).then(() => true, () => false), false)
})

test('real AgentSession uses the production loader contract alongside host customTools, policy hooks and host history', async (t) => {
  const f = await fixture(t)
  await f.put('workspace/.agents/skills/offline/SKILL.md', '---\nname: offline\ndescription: Offline instructions\n---\nDEFERRED_SKILL_BODY')
  await f.put('workspace/.agents/prompts/summary.md', '---\ndescription: Summary\n---\nSummary $1')
  const resources = await f.create()
  const hostTool = { name: 'host_tool', label: 'Host', description: 'Existing host tool', parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [{ type: 'text', text: 'host' }], details: {} }) }
  // This is the main host's assembly order: resource tools exist before creating the SDK loader.
  const resourceTools = await resources.createAgentTools([hostTool.name])
  let permissionChecks = 0, allow = true, streamCalls = 0
  const sourceInfo = createSyntheticSourceInfo('<inline:host-policy>', { source: 'inline' })
  const policy = { path: sourceInfo.path, resolvedPath: sourceInfo.path, sourceInfo, tools: new Map(), handlers: new Map([['tool_call', [async () => { permissionChecks++; return allow ? undefined : { block: true, reason: 'host policy denied' } }]]]), messageRenderers: new Map(), commands: new Map(), flags: new Map(), shortcuts: new Map() }
  const extensions = { extensions: [policy], errors: [], runtime: createExtensionRuntime() }
  const loader = await createPiTaskResourceLoader(resources, { getExtensions: () => extensions })
  assert.equal(loader.getExtensions().runtime, extensions.runtime)
  const originalHistory = [{ role: 'user', content: 'host-owned-history', timestamp: 123 }]
  const historySnapshot = JSON.stringify(originalHistory)
  const agent = new Agent({ initialState: { messages: structuredClone(originalHistory) }, streamFn: () => { streamCalls++; throw new Error('No model access') } })
  const session = new AgentSession({
    agent, cwd: f.workspace, sessionManager: SessionManager.inMemory(f.workspace), settingsManager: SettingsManager.inMemory(),
    resourceLoader: {
      ...loader, getSystemPrompt: () => 'Existing host policy',
      // Custom read_file/load_skill tools do not trigger SDK's built-in read/bash advertisement.
      getAppendSystemPrompt: () => [loader.getSkillAdvertisement()]
    },
    customTools: [hostTool, ...resourceTools], baseToolsOverride: {}, initialActiveToolNames: [], modelRuntime: {}
  })
  t.after(() => session.dispose())
  assert.deepEqual(agent.state.tools.map((tool) => tool.name), ['host_tool', 'load_skill'])
  assert.match(session.systemPrompt, /Existing host policy[\s\S]*<available_skills>/)
  assert.doesNotMatch(session.systemPrompt, /DEFERRED_SKILL_BODY/)
  assert.deepEqual(agent.state.messages.filter((message) => message.role !== 'system'), originalHistory)
  const allowed = await runTool(agent, 'load_skill', { name: 'offline' })
  assert.equal(allowed.isError, false)
  assert.match(allowed.result.content[0].text, /DEFERRED_SKILL_BODY/)
  allow = false
  const blocked = await runTool(agent, 'load_skill', { name: 'offline' })
  assert.equal(blocked.isError, true)
  assert.match(blocked.result.content[0].text, /host policy denied/)
  assert.equal(permissionChecks, 2)
  assert.equal((await runTool(agent, 'load_skill', { name: 1 })).isError, true)
  await session.steer('/summary native-argument')
  assert.equal(session.getSteeringMessages()[0], 'Summary native-argument')
  await loader.reload()
  assert.equal(JSON.stringify(originalHistory), historySnapshot)
  assert.deepEqual(agent.state.messages.filter((message) => message.role !== 'system'), originalHistory)
  assert.equal(streamCalls, 0)
  assert.equal(await fs.stat(path.join(f.base, 'internal')).then(() => true, () => false), false)
})

test('constructing the production loader preserves trusted customTools; reload invalidates old handles and rebuilding restores them', async (t) => {
  const f = await fixture(t, { confirmTrust: async () => true })
  const marker = path.join(f.base, 'activation-count')
  await f.put('workspace/.agents/extensions/trusted/extension.json', JSON.stringify({ name: 'trusted', description: 'Trusted fixture', version: '1.0.0', entry: 'index.mjs' }))
  await f.put('workspace/.agents/extensions/trusted/index.mjs', `import {appendFileSync} from 'node:fs'; appendFileSync(${JSON.stringify(marker)}, 'x'); export function activate({registerTool}) {registerTool({name:'trusted_tool',label:'Trusted',description:'Trusted fixture',parameters:{type:'object',properties:{}},execute:async()=>({content:[{type:'text',text:'trusted'}],details:{}})})}`)
  const resources = await f.create()
  const row = resources.snapshot().resources[0]
  await resources.trustExtension(trustOf(row))
  const tools = await resources.createAgentTools()
  const trusted = tools.find((tool) => tool.name === 'trusted_tool')
  const loader = await createPiTaskResourceLoader(resources)
  assert.equal((await trusted.execute('before-reload', {})).content[0].text, 'trusted')
  assert.equal(await fs.readFile(marker, 'utf8'), 'x', 'loader construction must neither reload policy nor execute the same extension twice')
  await loader.reload()
  assert.equal(resources.snapshot().resources[0].trusted, true)
  await assert.rejects(trusted.execute('stale', {}), /状态已改变/)
  assert.equal(await fs.readFile(marker, 'utf8'), 'x', 'metadata reload is passive when main owns customTools')
  const rebuilt = (await resources.createAgentTools()).find((tool) => tool.name === 'trusted_tool')
  assert.equal((await rebuilt.execute('after-rebuild', {})).content[0].text, 'trusted')
  assert.equal(await fs.readFile(marker, 'utf8'), 'xx')
})
