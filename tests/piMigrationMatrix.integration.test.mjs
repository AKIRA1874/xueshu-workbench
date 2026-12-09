import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { register } from './helpers/ts-loader.mjs'
register()
const { Agent, runToolCall } = await import('@earendil-works/pi-agent-core')
const { AgentSession, SessionManager, SettingsManager } = await import('@earendil-works/pi-coding-agent')
const { McpClient } = await import('@earendil-works/pi-mcp')
const { createTaskResources } = await import('../src/main/taskResources.ts')
const { createPiTaskResourceLoader } = await import('../src/main/piTaskResources.ts')
const { createRunCodeTool } = await import('../src/pi/codemode.ts')
const { McpManager } = await import('../src/pi/mcp.ts')
const { createMcpResourceTools } = await import('../src/pi/mcpResourceTools.ts')
const { executePolicyToolCall } = await import('../src/engine/toolExecutor.ts')
const messageText = (result) => result.content.filter((entry) => entry.type === 'text').map((entry) => entry.text).join('\n')
const assistantMessage = { role: 'assistant', content: [], api: 'openai-completions', provider: 'offline', model: 'offline', stopReason: 'toolUse', timestamp: 1,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }
const trustOf = ({ id, entry, version, sha256 }) => ({ id, entry, version, sha256 })
async function temporary(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-matrix-integration-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }))
  return root
}
async function extension(root, name, code) {
  const directory = path.join(root, 'user/extensions', name)
  await fs.mkdir(directory, { recursive: true })
  await fs.writeFile(path.join(directory, 'extension.json'), JSON.stringify({ name, description: name, version: '1.0.0', entry: 'index.mjs' }))
  await fs.writeFile(path.join(directory, 'index.mjs'), code)
}
async function sdkSession(t, root, resources) {
  const tools = await resources.createAgentTools(), loader = await createPiTaskResourceLoader(resources)
  let modelCalls = 0
  const agent = new Agent({ streamFn: () => { modelCalls++; throw new Error('Matrix tool-only integration forbids model access') } })
  const session = new AgentSession({ agent, cwd: root, sessionManager: SessionManager.inMemory(root), settingsManager: SettingsManager.inMemory(),
    resourceLoader: loader, customTools: tools, baseToolsOverride: {}, initialActiveToolNames: [], modelRuntime: {} })
  t.after(() => session.dispose())
  const stats = { successful: 0, rejected: 0 }
  const call = async (name) => {
    const result = await runToolCall({ type: 'toolCall', id: randomUUID(), name, arguments: {} }, { tools: agent.state.tools, assistantMessage,
      context: { messages: agent.state.messages, tools: agent.state.tools }, beforeToolCall: agent.beforeToolCall, afterToolCall: agent.afterToolCall })
    if (result.isError) stats.rejected++; else stats.successful++
    return result
  }
  return { agent, call, stats, modelCalls: () => modelCalls }
}

test('M16 timed-out trusted activation and revoked SDK handles cannot poison another live real AgentSession', async (t) => {
  const root = await temporary(t), aRoot = path.join(root, 'A'), bRoot = path.join(root, 'B')
  const healthy = (marker) => `export function activate({registerTool}) {registerTool({name:'healthy_read',label:'Healthy',description:'fixture readonly',readOnly:true,replay:'safe',parameters:{type:'object',properties:{}},execute:async()=>({content:[{type:'text',text:${JSON.stringify(marker)}}],details:{origin:${JSON.stringify(marker)}}})})}`
  await extension(aRoot, 'hang', `export async function activate({registerTool}) {registerTool({name:'partial_never_usable',label:'Partial',description:'partial',parameters:{type:'object',properties:{}},execute:async()=>({content:[]})}); await new Promise(()=>{})}`)
  await extension(aRoot, 'healthy', healthy('A-REAL-SDK'))
  await extension(bRoot, 'healthy', healthy('B-REAL-SDK'))
  const create = async (directory) => {
    await fs.mkdir(path.join(directory, 'workspace'), { recursive: true })
    const resources = await createTaskResources({ workspaceRoots: [path.join(directory, 'workspace')], userRoot: path.join(directory, 'user'), internalRoot: path.join(directory, 'internal'), extensionTimeoutMs: 20, confirmTrust: async () => true })
    for (const row of resources.snapshot().resources) await resources.trustExtension(trustOf(row))
    return resources
  }
  const bResources = await create(bRoot), b = await sdkSession(t, bRoot, bResources)
  assert.match(messageText((await b.call('healthy_read')).result), /B-REAL-SDK/)
  const aResources = await create(aRoot), a = await sdkSession(t, aRoot, aResources)
  assert.ok(aResources.snapshot().issues.some((issue) => /超时/.test(issue.message)))
  assert.ok(!a.agent.state.tools.some((tool) => tool.name === 'partial_never_usable'))
  assert.equal((await a.call('partial_never_usable')).isError, true)
  assert.match(messageText((await a.call('healthy_read')).result), /A-REAL-SDK/)
  const afterTimeout = await b.call('healthy_read')
  assert.equal(afterTimeout.isError, false)
  assert.equal(afterTimeout.result.details.origin, 'B-REAL-SDK')
  const healthyRow = aResources.snapshot().resources.find((row) => row.name === 'healthy')
  await aResources.setEnabled(healthyRow.id, false)
  const stale = await a.call('healthy_read')
  assert.equal(stale.isError, true)
  assert.match(messageText(stale.result), /状态已改变/)
  assert.equal((await b.call('healthy_read')).result.details.origin, 'B-REAL-SDK')
  assert.equal(a.modelCalls() + b.modelCalls(), 0)
  t.diagnostic(JSON.stringify({ piMatrix: { scenario: 'M-16', mode: 'tool-only', realModelRequests: 0, substituteRequests: 0,
    successfulSDKToolExecutions: a.stats.successful + b.stats.successful, rejectedSDKCalls: a.stats.rejected + b.stats.rejected, secondSessionSurvivedTimeoutAndRevocation: true, timeoutIssues: aResources.snapshot().issues.filter((issue) => /超时/.test(issue.message)).length } }))
})

// Only transport is substituted. The real McpClient decodes every JSON-RPC reply;
// production McpManager enforces resource limits/slots, and production QuickJS and
// policy executor perform nested calls. The resource adapter comes from the same
// production factory installed by buildSession; resources remain untrusted data.
function transportFor(handler) {
  const messages = new Set(), closes = new Set(), requests = []
  return { requests, async start() {}, async close() { for (const fn of closes) fn() },
    onMessage(fn) { messages.add(fn); return () => messages.delete(fn) }, onError() { return () => {} }, onClose(fn) { closes.add(fn); return () => closes.delete(fn) },
    async send(request) {
      requests.push(structuredClone(request))
      if (!Object.hasOwn(request, 'id')) return
      const value = request.method === 'initialize' ? { protocolVersion: '2025-11-25', serverInfo: { name: 'matrix-memory-transport', version: '1' }, capabilities: { resources: {} } } : handler(request)
      if (value === undefined) return
      const response = value.fixtureError ? { error: { code: -32000, message: value.fixtureError } } : { result: value }
      queueMicrotask(() => { for (const fn of messages) fn({ jsonrpc: '2.0', id: request.id, ...response }) })
    }
  }
}

test('M17 real MCP resources through a readonly host tool into QuickJS preserve sources and reject failed cancelled or disconnected commits', { timeout: 15000 }, async (t) => {
  const rows = Array.from({ length: 6 }, (_, index) => ({ uri: `mem:source-${index}`, amount: index + 1, raw: 'large raw evidence '.repeat(200) }))
  let hangEntered, transports = [], nestedExecutions = 0, policyChecks = 0, committed = 0, state = {}
  const manager = new McpManager(async () => {
    const transport = transportFor((request) => {
      if (request.method !== 'resources/read') return { resources: rows.map(({ uri }) => ({ uri, name: uri })) }
      const uri = request.params.uri
      if (uri === 'mem:hang') { hangEntered?.(); return undefined }
      if (uri === 'mem:fail') return { fixtureError: 'injected MCP resource failure' }
      const row = rows.find((entry) => entry.uri === uri)
      if (!row) return { fixtureError: 'unknown resource' }
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(row) }] }
    })
    transports.push(transport)
    const client = new McpClient({ name: 'matrix-real-client', version: '1' })
    await client.connect(transport)
    return { client, tools: [] }
  })
  t.after(() => manager.closeAll())
  await manager.ensure({ matrix: { command: 'never-executed; injected in-memory transport' } })
  assert.equal(manager.status()[0].state, 'connected')
  const resource = createMcpResourceTools(manager).find((tool) => tool.name === 'mcp_resource_read')
  assert.ok(resource, 'M17 must use the production resource factory')
  const plain = []
  for (const row of rows) plain.push(await resource.execute(randomUUID(), { server: 'matrix', uri: row.uri }))
  const expected = { total: rows.reduce((sum, row) => sum + row.amount, 0), sources: rows.map((row) => row.uri), untrusted: true }
  const run = createRunCodeTool([resource], false, {
    getStore: () => structuredClone(state), commitStore: (next) => { state = next; committed++ },
    execute: (name, args, signal, id) => {
      nestedExecutions++
      return executePolicyToolCall({ type: 'toolCall', name, arguments: args, id }, { tools: [resource], assistantMessage,
        context: { messages: [], tools: [resource] }, signal, beforeToolCall: async () => { policyChecks++ } })
    }
  })
  const result = await run.execute('matrix-mcp-batch', { code: `let total=0,sources=[],untrusted=true;for(let i=0;i<6;i++){const r=await tools.mcp_resource_read({server:'matrix',uri:'mem:source-'+i});const c=r.details.contents[0];const body=JSON.parse(c.text);if(body.uri!==c.uri)throw new Error('source mismatch');sources.push(c.uri);total+=body.amount;untrusted=untrusted&&r.details.untrusted}store('verifiedTotal',total);text({total,sources,untrusted})` })
  assert.equal(result.isError, false, messageText(result))
  assert.deepEqual(JSON.parse(messageText(result)), expected)
  assert.deepEqual(plain.map((entry) => entry.details.contents[0].uri), expected.sources)
  assert.equal(state.verifiedTotal, 21)
  assert.equal(committed, 1)
  assert.equal(nestedExecutions, 6)
  assert.equal(policyChecks, 6)
  assert.ok(messageText(result).length < plain.map(messageText).join('').length / 20)
  const failed = await run.execute('matrix-mcp-error', { code: `store('verifiedTotal',999);try{await tools.mcp_resource_read({server:'matrix',uri:'mem:fail'})}catch(e){text(String(e))}return 'caught'` })
  assert.equal(failed.isError, true)
  assert.match(messageText(failed), /injected MCP resource failure/)
  assert.equal(committed, 1)
  assert.equal(state.verifiedTotal, 21)
  for (const mode of ['cancel', 'disconnect']) {
    const entered = new Promise((resolve) => { hangEntered = resolve }), controller = new AbortController()
    const pending = run.execute(`matrix-mcp-${mode}`, { code: `store('verifiedTotal',1000);await tools.mcp_resource_read({server:'matrix',uri:'mem:hang'});return 'must not commit'` }, controller.signal)
    await entered
    if (mode === 'cancel') controller.abort()
    else await manager.reconnect('matrix')
    const rejected = await pending
    assert.equal(rejected.isError, true, mode)
    assert.equal(state.verifiedTotal, 21, mode)
    assert.equal(committed, 1, mode)
  }
  const recovered = await resource.execute('after-disconnect', { server: 'matrix', uri: rows[0].uri })
  assert.equal(recovered.details.contents[0].uri, rows[0].uri)
  assert.equal(manager.status()[0].state, 'connected')
  t.diagnostic(JSON.stringify({ piMatrix: { scenario: 'M-17', mode: 'tool-only', realModelRequests: 0, substituteRequests: 0,
    sources: expected.sources, total: state.verifiedTotal, successfulVMCommits: committed, nestedExecutions, policyChecks,
    jsonRpcResourceRequests: transports.flatMap((transport) => transport.requests).filter((request) => request.method === 'resources/read').length,
    ordinaryChars: plain.map(messageText).join('').length, aggregateChars: messageText(result).length,
    transport: 'in-memory substitute; real McpClient/McpManager/policy/QuickJS' } }))
})
