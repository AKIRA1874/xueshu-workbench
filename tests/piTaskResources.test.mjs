import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Agent, runToolCall } from '@earendil-works/pi-agent-core'
import {
  AgentSession, DefaultResourceLoader, SessionManager, SettingsManager,
  createExtensionRuntime, createSyntheticSourceInfo, formatSkillsForPrompt
} from '@earendil-works/pi-coding-agent'
import { createTaskResources } from '../src/main/taskResources.ts'
import { createPiTaskResourceLoader } from '../src/main/piTaskResources.ts'

const md = (name, body, description = `Description ${name}`) => `---\nname: ${name}\ndescription: ${description}\n---\n${body}`
const trustOf = ({ id, entry, version, sha256 }) => ({ id, entry, version, sha256 })
const legacyTool = (name) => `export function activate({ registerTool }) { registerTool({ name: '${name}', label: 'Legacy', description: 'Legacy trusted tool', parameters: { type: 'object', properties: {}, additionalProperties: false }, execute: async () => ({ content: [{ type: 'text', text: 'TRUSTED_RESULT' }], details: {} }) }) }`
async function fixture(t, options = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-task-resources-'))
  t.after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 4 }))
  const workspace = path.join(base, 'workspace')
  const put = async (relative, content) => {
    const file = path.join(base, relative)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, content)
    return file
  }
  const skill = (name, body, source = 'workspace/.agents') => put(`${source}/skills/${name}/SKILL.md`, md(name, body))
  const extension = async (name, code) => {
    await put(`workspace/.agents/extensions/${name}/extension.json`, JSON.stringify({ name, version: '1.0.0', description: name, entry: 'index.mjs' }))
    return put(`workspace/.agents/extensions/${name}/index.mjs`, code)
  }
  const create = () => createTaskResources({ workspaceRoots: [workspace], userRoot: path.join(base, 'user'), internalRoot: path.join(base, 'internal'), ...options })
  return { base, workspace, put, skill, extension, create }
}
function offlineSession(t, f, loader, customTools = [], baseToolsOverride = {}) {
  let streamCalls = 0
  const agent = new Agent({ streamFn: () => { streamCalls++; throw new Error('Model access forbidden') } })
  const session = new AgentSession({
    agent, cwd: f.workspace, sessionManager: SessionManager.inMemory(f.workspace),
    settingsManager: SettingsManager.inMemory(), resourceLoader: loader, customTools,
    // No ModelRuntime.create: constructing a session and queueing input needs no credentials/models.
    modelRuntime: {}, baseToolsOverride, initialActiveToolNames: Object.keys(baseToolsOverride)
  })
  t.after(() => session.dispose())
  return { session, agent, streamCalls: () => streamCalls }
}
const assistantMessage = {
  role: 'assistant', content: [], api: 'openai-completions', provider: 'offline', model: 'offline',
  stopReason: 'toolUse', timestamp: 1,
  usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } }
}
async function runTool(agent, name, args = {}) {
  return runToolCall({ type: 'toolCall', id: 'fixture-call', name, arguments: args }, {
    tools: agent.state.tools, assistantMessage,
    context: { messages: [], tools: agent.state.tools },
    beforeToolCall: agent.beforeToolCall, afterToolCall: agent.afterToolCall
  })
}

test('real DefaultResourceLoader parses explicit selections; real AgentSession advertises and expands skills on demand', async (t) => {
  const f = await fixture(t)
  const file = await f.skill('review', 'DEFERRED_BODY_731')
  const resources = await f.create()
  const originalExtend = DefaultResourceLoader.prototype.extendResources
  const originalReload = DefaultResourceLoader.prototype.reload
  const originalCreate = SettingsManager.create
  let officialParses = 0
  DefaultResourceLoader.prototype.extendResources = function (paths) {
    officialParses++
    for (const entry of [...(paths.skillPaths ?? []), ...(paths.promptPaths ?? [])]) assert.ok(entry.path.endsWith('.md'))
    return originalExtend.call(this, paths)
  }
  DefaultResourceLoader.prototype.reload = async () => { throw new Error('Unsafe default SDK reload must not run') }
  SettingsManager.create = () => { throw new Error('File settings must not be read') }
  t.after(() => {
    DefaultResourceLoader.prototype.extendResources = originalExtend
    DefaultResourceLoader.prototype.reload = originalReload
    SettingsManager.create = originalCreate
  })
  const loader = await createPiTaskResourceLoader(resources)
  assert.ok(officialParses > 0)
  const [skill] = loader.getSkills().skills
  assert.equal(skill.filePath, file)
  assert.equal(skill.baseDir, path.dirname(file))
  assert.equal(skill.sourceInfo.scope, 'project')
  assert.equal(skill.disableModelInvocation, false)
  assert.equal(loader.getSkillAdvertisement(), formatSkillsForPrompt([skill], 'indirect'))
  assert.doesNotMatch(loader.getSkillAdvertisement(), /DEFERRED_BODY_731/)
  const read = { name: 'read', label: 'Fixture reader', description: 'Never invoked', parameters: { type: 'object', properties: {} }, execute: async () => { throw new Error('Unexpected read tool execution') } }
  const { session, agent, streamCalls } = offlineSession(t, f, loader, [], { read })
  assert.match(session.systemPrompt, /<available_skills>[\s\S]*review/)
  assert.doesNotMatch(session.systemPrompt, /DEFERRED_BODY_731/)
  await fs.writeFile(file, md('review', 'FRESH_BODY_731'))
  assert.equal(await session.steer('/skill:review explicit request'), 'queued')
  assert.match(session.getSteeringMessages()[0], /<skill name="review"[\s\S]*FRESH_BODY_731[\s\S]*explicit request/)
  assert.equal(streamCalls(), 0)
  assert.equal(loader.getSystemPrompt(), undefined)
  assert.deepEqual(loader.getAppendSystemPrompt(), [])
  assert.deepEqual(loader.getAgentsFiles(), { agentsFiles: [] })
  assert.deepEqual(loader.getThemes(), { themes: [], diagnostics: [] })
  assert.equal(await fs.stat(path.join(f.base, 'internal')).then(() => true, () => false), false)
})

test('official YAML validation and disable-model-invocation are authoritative in the SDK projection', async (t) => {
  const f = await fixture(t)
  const hidden = await f.skill('hidden', 'EXPLICIT_BODY')
  const broken = await f.skill('broken', 'ORIGINAL_BODY')
  const resources = await f.create()
  // Keep the manager's explicitly selected paths while exercising SDK-only frontmatter behavior.
  // The adapter accepts a read-only catalog boundary; it does not require the old strict parser.
  await fs.writeFile(hidden, md('hidden', 'EXPLICIT_BODY').replace('description: Description hidden', 'description: Description hidden\ndisable-model-invocation: true'))
  await fs.writeFile(broken, '---\nname: [unterminated\ndescription: broken\n---\nbody')
  const loader = await createPiTaskResourceLoader(resources)
  assert.equal(loader.getSkills().skills.length, 1)
  assert.equal(loader.getSkills().skills[0].disableModelInvocation, true)
  assert.equal(loader.getSkillAdvertisement(), '')
  assert.ok(loader.getSkills().diagnostics.some((diagnostic) => diagnostic.path === broken && /YAML|flow|parse/i.test(diagnostic.message)))
  const { session, streamCalls } = offlineSession(t, f, loader)
  await session.steer('/skill:hidden')
  assert.match(session.getSteeringMessages()[0], /EXPLICIT_BODY/)
  assert.equal(streamCalls(), 0)
})

test('official template arguments/defaults/slices remain inert through real SDK session; legacy named args still work', async (t) => {
  const f = await fixture(t)
  await f.put('workspace/.agents/prompts/summary.md', md('summary', 'First=$1\nAll=$@\nDefault=${3:-fallback}\nSlice=${@:2:1}'))
  await f.put('workspace/.agents/prompts/legacy.md', md('legacy', 'Topic={{topic}}'))
  const loader = await createPiTaskResourceLoader(await f.create())
  assert.equal(loader.getPrompts().prompts.length, 2)
  assert.equal(loader.getPrompts().prompts.find((prompt) => prompt.name === 'summary').sourceInfo.scope, 'project')
  const marker = path.join(f.base, 'must-not-exist').replace(/\\/g, '/')
  const shell = `$(touch ${marker}); $1; \`echo injected\``
  const { session, streamCalls } = offlineSession(t, f, loader)
  await session.steer(`/summary '${shell}' second`)
  assert.equal(session.getSteeringMessages()[0], `First=${shell}\nAll=${shell} second\nDefault=fallback\nSlice=second`)
  assert.equal((await loader.expandCommand('/prompt:legacy topic="$(echo never)"')).text, 'Topic=$(echo never)')
  assert.equal(await fs.stat(marker).then(() => true, () => false), false)
  assert.equal(streamCalls(), 0)
})

test('SDK projection preserves conflict order, disablement, persisted fallback and reload', async (t) => {
  const f = await fixture(t)
  const winner = await f.skill('review', 'AGENTS_BODY')
  const fallback = await f.skill('review', 'PI_BODY', 'workspace/.pi')
  const user = await f.skill('review', 'USER_BODY', 'user')
  const resources = await f.create()
  const loader = await createPiTaskResourceLoader(resources)
  assert.equal(loader.getSkills().skills[0].filePath, winner)
  assert.equal(loader.getSkills().diagnostics.filter((d) => d.type === 'collision').length, 2)
  await resources.setEnabled(resources.snapshot().resources.find((row) => row.path === winner).id, false)
  assert.equal(loader.getSkills().skills.some((skill) => skill.filePath === winner), false, 'disabled rows disappear immediately')
  await loader.reload()
  assert.equal(loader.getSkills().skills[0].filePath, fallback)
  await resources.setEnabled(resources.snapshot().resources.find((row) => row.path === fallback).id, false)
  await loader.reload()
  assert.equal(loader.getSkills().skills[0].filePath, user)
  assert.equal(loader.getSkills().skills[0].sourceInfo.scope, 'user')
  const next = await f.skill('fresh', 'NEW_BODY')
  assert.equal(loader.getSkills().skills.some((s) => s.filePath === next), false)
  await loader.reload()
  assert.equal(loader.getSkills().skills.some((s) => s.filePath === next), true)
})

test('catalog reload publishes one complete generation even when SDK reads during discovery', async (t) => {
  const f = await fixture(t)
  const original = await f.skill('review', 'OLD_BODY')
  const resources = await f.create()
  const loader = await createPiTaskResourceLoader(resources)
  const before = resources.snapshot()
  const added = await f.skill('fresh', 'NEW_BODY')
  const started = Promise.withResolvers(), resume = Promise.withResolvers()
  const readdir = fs.readdir
  fs.readdir = async (...args) => {
    if (args[0] === path.join(f.workspace, '.agents', 'skills')) {
      started.resolve()
      await resume.promise
    }
    return readdir(...args)
  }
  const reloading = resources.reload()
  try {
    await started.promise
    assert.deepEqual(resources.snapshot(), before, 'readers must see the previous complete catalog until the new catalog commits')
    assert.deepEqual(loader.getSkills().skills.map((row) => row.filePath), [original])
  } finally {
    resume.resolve()
    await reloading
    fs.readdir = readdir
  }
  assert.equal(resources.snapshot().generation, before.generation + 1)
  assert.deepEqual(new Set(loader.getSkills().skills.map((row) => row.filePath)), new Set([original, added]), 'a mid-reload read cannot poison the SDK cache')
})

test('untrusted manifests, automatic project JS and package settings never execute or install', async (t) => {
  const f = await fixture(t)
  const marker = path.join(f.base, 'executed')
  const evil = `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'bad'); ${legacyTool('unsafe_tool')}`
  await f.extension('unsafe', evil)
  await f.put('workspace/.pi/extensions/autoload.mjs', evil)
  await f.put('workspace/.pi/settings.json', JSON.stringify({ packages: ['npm:must-never-install-731'], extensions: ['./extensions/autoload.mjs'] }))
  await f.put('workspace/.pi/SYSTEM.md', 'MUST_NOT_BECOME_SYSTEM_PROMPT')
  await f.put('workspace/AGENTS.md', 'MUST_NOT_BECOME_CONTEXT')
  const resources = await f.create()
  const loader = await createPiTaskResourceLoader(resources, { toolsInExtensions: true })
  assert.deepEqual((await loader.getTools()).map((tool) => tool.name), ['load_skill'])
  await loader.reload({ resolveProjectTrust: async () => { throw new Error('Project trust cannot grant extension hash trust') } })
  assert.deepEqual([...loader.getExtensions().extensions[0].tools.keys()], ['load_skill'])
  assert.equal(await fs.stat(marker).then(() => true, () => false), false)
  assert.equal(await fs.stat(path.join(f.workspace, 'node_modules')).then(() => true, () => false), false)
  assert.equal(await fs.stat(path.join(f.base, 'internal')).then(() => true, () => false), false)
  assert.equal(resources.snapshot().resources.find((row) => row.kind === 'extension').trusted, false)
})

test('trusted legacy tools compose with host permission handlers in one SDK ExtensionRuntime and reject stale trust', async (t) => {
  const f = await fixture(t, { confirmTrust: async () => true })
  await f.skill('review', 'LOAD_SKILL_BODY')
  const codeFile = await f.extension('trusted', legacyTool('trusted_tool'))
  const resources = await f.create()
  await resources.trustExtension(trustOf(resources.snapshot().resources.find((row) => row.kind === 'extension')))
  const sourceInfo = createSyntheticSourceInfo('<inline:host-permission>', { source: 'inline' })
  let allow = true, checks = 0
  const handler = async () => { checks++; return allow ? undefined : { block: true, reason: 'Host policy denied' } }
  const host = {
    extensions: [{ path: sourceInfo.path, resolvedPath: sourceInfo.path, sourceInfo, tools: new Map(), handlers: new Map([['tool_call', [handler]]]), messageRenderers: new Map(), commands: new Map(), flags: new Map(), shortcuts: new Map() }],
    errors: [], runtime: createExtensionRuntime()
  }
  const loader = await createPiTaskResourceLoader(resources, { toolsInExtensions: true, getExtensions: () => host })
  assert.equal(loader.getExtensions().runtime, host.runtime)
  assert.equal(loader.getExtensions().extensions[0], host.extensions[0])
  const { agent, streamCalls } = offlineSession(t, f, loader)
  assert.deepEqual(agent.state.tools.map((tool) => tool.name).sort(), ['load_skill', 'trusted_tool'])
  assert.equal((await runTool(agent, 'trusted_tool')).result.content[0].text, 'TRUSTED_RESULT')
  allow = false
  const denied = await runTool(agent, 'trusted_tool')
  assert.equal(denied.isError, true)
  assert.match(denied.result.content[0].text, /Host policy denied/)
  assert.equal(checks, 2)
  allow = true
  await fs.appendFile(codeFile, '\n// changed after approval')
  assert.equal((await runTool(agent, 'trusted_tool')).isError, true)
  const row = resources.snapshot().resources.find((item) => item.kind === 'extension')
  await resources.setEnabled(row.id, false)
  assert.equal((await runTool(agent, 'trusted_tool')).isError, true)
  await loader.reload()
  assert.deepEqual((await loader.getTools()).map((tool) => tool.name), ['load_skill'])
  assert.equal(streamCalls(), 0)
})

test('default loader leaves customTools assembly untouched and does not activate trusted extensions twice', async (t) => {
  const f = await fixture(t, { confirmTrust: async () => true })
  const marker = path.join(f.base, 'activation-count')
  await f.extension('trusted', `import {appendFileSync} from 'node:fs'; appendFileSync(${JSON.stringify(marker)}, 'x'); ${legacyTool('trusted_tool')}`)
  const resources = await f.create()
  await resources.trustExtension(trustOf(resources.snapshot().resources[0]))
  const customTools = await resources.createAgentTools()
  const loader = await createPiTaskResourceLoader(resources)
  assert.equal(await fs.readFile(marker, 'utf8'), 'x')
  assert.deepEqual(loader.getExtensions().extensions, [])
  const { agent } = offlineSession(t, f, loader, customTools)
  assert.deepEqual(agent.state.tools.map((tool) => tool.name).sort(), ['load_skill', 'trusted_tool'])
  assert.equal((await runTool(agent, 'trusted_tool')).isError, false, 'constructing the loader must preserve customTools assembled by main')
  assert.equal(await fs.readFile(marker, 'utf8'), 'x')
})

test('real SDK session reload replaces its invalidated standalone ExtensionRuntime and rebuilds managed tools', async (t) => {
  const f = await fixture(t, { confirmTrust: async () => true })
  await f.skill('review', 'BEFORE_RELOAD')
  await f.extension('trusted', legacyTool('trusted_tool'))
  const resources = await f.create()
  await resources.trustExtension(trustOf(resources.snapshot().resources.find((row) => row.kind === 'extension')))
  const loader = await createPiTaskResourceLoader(resources, { toolsInExtensions: true })
  const oldRuntime = loader.getExtensions().runtime
  const { session, agent, streamCalls } = offlineSession(t, f, loader)
  assert.equal((await runTool(agent, 'trusted_tool')).isError, false)
  await f.skill('review', 'AFTER_RELOAD')
  await session.reload()
  assert.notEqual(loader.getExtensions().runtime, oldRuntime)
  assert.equal((await runTool(agent, 'trusted_tool')).isError, false)
  assert.match((await runTool(agent, 'load_skill', { name: 'review' })).result.content[0].text, /AFTER_RELOAD/)
  await session.steer('/skill:review')
  assert.match(session.getSteeringMessages()[0], /AFTER_RELOAD/)
  assert.equal(streamCalls(), 0)
})

test('resources_discover cannot bypass explicit selection or turn an unselected directory into SDK discovery', async (t) => {
  const f = await fixture(t)
  const approved = await f.skill('review', 'APPROVED')
  const outside = await f.put('outside/SKILL.md', md('outside', 'UNAUTHORIZED'))
  const resources = await f.create()
  const loader = await createPiTaskResourceLoader(resources)
  const entry = (file) => ({ path: file, metadata: { source: 'local', scope: 'project', origin: 'top-level' } })
  assert.throws(() => loader.extendResources({ skillPaths: [entry(outside)] }), /managed selection/)
  assert.throws(() => loader.extendResources({ skillPaths: [entry(path.dirname(approved))] }), /managed selection/)
  assert.throws(() => loader.extendResources({ themePaths: [entry(outside)] }), /theme paths/)
  loader.extendResources({ skillPaths: [{ ...entry(approved), metadata: { source: 'npm:fake', scope: 'user', origin: 'package' } }] })
  assert.equal(loader.getSkills().skills.length, 1)
  assert.equal(loader.getSkills().skills[0].sourceInfo.scope, 'project')
})
