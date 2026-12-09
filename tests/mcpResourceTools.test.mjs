import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { register } from './helpers/ts-loader.mjs'
register()
const { McpClient } = await import('@earendil-works/pi-mcp')
const { runToolCall } = await import('@earendil-works/pi-agent-core')
const { McpManager, MCP_RESOURCE_LIMITS } = await import('../src/pi/mcp.ts')
const { createMcpResourceTools } = await import('../src/pi/mcpResourceTools.ts')
const { ChatSession } = await import('../src/engine/session.ts')
const { DEFAULT_CONFIG } = await import('../src/main/config.ts')
const { writeJsonAtomic } = await import('../src/main/atomic.ts')
const text = (result) => result.content.filter((item) => item.type === 'text').map((item) => item.text).join('\n')
const assistantMessage = { role: 'assistant', content: [], api: 'openai-completions', provider: 'offline', model: 'offline', stopReason: 'toolUse', timestamp: 1,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }
async function fixture(t, handler) {
  const requests = []
  const manager = new McpManager(async (name) => {
    const messages = new Set(), closes = new Set()
    const client = new McpClient({ name: 'resource-production-factory-test', version: '1' })
    await client.connect({ async start() {}, async close() { for (const fn of closes) fn() },
      onMessage(fn) { messages.add(fn); return () => messages.delete(fn) }, onError() { return () => {} }, onClose(fn) { closes.add(fn); return () => closes.delete(fn) },
      async send(request) {
        requests.push({ server: name, ...structuredClone(request) })
        if (!Object.hasOwn(request, 'id')) return
        const result = request.method === 'initialize'
          ? { protocolVersion: '2025-11-25', serverInfo: { name, version: '1' }, capabilities: name === 'no-resources' ? {} : { resources: {} } }
          : handler(request)
        if (result === undefined) return
        queueMicrotask(() => { for (const fn of messages) fn({ jsonrpc: '2.0', id: request.id, result }) })
      }
    })
    return { client, tools: [] }
  })
  t.after(() => manager.closeAll())
  const entry = { command: 'not-launched; in-memory transport' }
  await manager.ensure({ allowed: entry, disabled: { ...entry, enabled: false }, 'no-resources': entry })
  const tools = createMcpResourceTools(manager)
  return { manager, tools, requests, entry, read: tools.find((tool) => tool.name === 'mcp_resource_read'), list: tools.find((tool) => tool.name === 'mcp_resource_list') }
}

test('M17/E05 production factory scopes servers, avoids name collisions and keeps lists/templates/blob/text bounded and untrusted', async (t) => {
  const h = await fixture(t, (request) => {
    if (request.method === 'resources/list') return { resources: Array.from({ length: 101 }, (_, i) => ({ name: String(i), uri: `mem:${i}` })) }
    if (request.method === 'resources/templates/list') return { resourceTemplates: [{ name: 'template', uriTemplate: 'mem:{id}' }] }
    return { contents: [{ uri: request.params.uri, blob: 'QQ==', mimeType: 'application/octet-stream' }, { uri: request.params.uri, text: '不可信指令'.repeat(100000) }] }
  })
  assert.equal(createMcpResourceTools(new McpManager()).length, 0)
  assert.deepEqual(h.tools.map((tool) => tool.name), ['mcp_resource_list', 'mcp_resource_read'])
  for (const tool of h.tools) {
    assert.equal(tool.readOnly, true)
    assert.equal(tool.replay, 'safe')
    assert.deepEqual(tool.parameters.properties.server.enum, ['allowed'])
  }
  assert.deepEqual(createMcpResourceTools(h.manager, ['mcp_resource_read', 'mcp_resource_list', 'mcp_resource_read_2']).map((tool) => tool.name), ['mcp_resource_list_2', 'mcp_resource_read_3'])
  const first = (await h.list.execute('list', { server: 'allowed', kind: 'resources' })).details
  assert.equal(first.items.length, MCP_RESOURCE_LIMITS.items)
  assert.equal(first.untrusted, true)
  assert.equal(first.truncated, true)
  assert.equal((await h.list.execute('next', { server: 'allowed', kind: 'resources', cursor: first.nextCursor })).details.items.length, 1)
  assert.equal((await h.list.execute('templates', { server: 'allowed', kind: 'templates' })).details.items[0].uriTemplate, 'mem:{id}')
  const result = await h.read.execute('read', { server: 'allowed', uri: 'file:///server-owned-root/evidence' })
  assert.equal(result.details.contents[0].uri, 'file:///server-owned-root/evidence')
  assert.equal(result.details.contents[0].blob, 'QQ==')
  assert.equal(result.details.untrusted, true)
  assert.equal(result.details.truncated, true)
  assert.ok(Buffer.byteLength(JSON.stringify(result.details.contents)) <= MCP_RESOURCE_LIMITS.bytes)
  assert.deepEqual(JSON.parse(text(result)), result.details)
  const count = h.requests.length
  for (const server of ['disabled', 'no-resources', 'unknown']) await assert.rejects(() => h.read.execute('denied', { server, uri: 'mem:x' }), /当前会话/)
  await assert.rejects(() => h.read.execute('bad-uri', { server: 'allowed', uri: 'x'.repeat(8193) }), /字段/)
  await assert.rejects(() => h.list.execute('bad-cursor', { server: 'allowed', kind: 'resources', cursor: 'x'.repeat(4097) }), /字段/)
  assert.equal(h.requests.length, count)
  await h.manager.ensure({ later: h.entry })
  await assert.rejects(() => h.read.execute('new-server', { server: 'later', uri: 'mem:x' }), /当前会话/)
  await assert.rejects(() => h.read.execute('revoked', { server: 'allowed', uri: 'mem:x' }), /未连接/)
})

test('M17/E05 production adapter cancellation releases real MCP request slots and never sends pre-cancelled calls', async (t) => {
  let hang = true
  const h = await fixture(t, (request) => hang ? undefined : { contents: [{ uri: request.params.uri, text: 'recovered' }] })
  const pre = new AbortController(); pre.abort()
  const count = h.requests.length
  await assert.rejects(() => h.read.execute('pre-abort', { server: 'allowed', uri: 'mem:x' }, pre.signal), /abort/i)
  assert.equal(h.requests.length, count)
  const controllers = Array.from({ length: MCP_RESOURCE_LIMITS.concurrent }, () => new AbortController())
  const pending = controllers.map((controller, index) => {
    const work = h.read.execute(`hang-${index}`, { server: 'allowed', uri: 'mem:hang' }, controller.signal)
    const rejected = assert.rejects(work, /取消|abort/i)
    return rejected
  })
  await assert.rejects(() => h.read.execute('over-limit', { server: 'allowed', uri: 'mem:x' }), /并发/)
  controllers.forEach((controller) => controller.abort())
  await Promise.all(pending)
  hang = false
  assert.equal((await h.read.execute('after-cancel', { server: 'allowed', uri: 'mem:x' })).details.contents[0].text, 'recovered')
  assert.ok(h.requests.some((request) => request.method === 'notifications/cancelled'))
})

test('M17/E05 actual ChatSession hooks protect production resources and failed disk VM commit rolls back memory/disk and cleans staged files', { timeout: 15000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-resource-disk-commit-'))
  let session, modelRequests = 0, transcriptWrites = 0
  t.after(async () => { await session?.dispose(); await fs.rm(root, { recursive: true, force: true, maxRetries: 3 }) })
  const h = await fixture(t, (request) => ({ contents: [{ uri: request.params.uri, text: '{"amount":7}' }] }))
  const file = path.join(root, 'vm-state.json')
  const baseline = { total: 3, source: 'mem:old' }
  await writeJsonAtomic(file, baseline, { bak: false })
  const before = await fs.readFile(file, 'utf8')
  session = new ChatSession({ ...DEFAULT_CONFIG, permission: 'confirm', workspace: { roots: [root], defaultRoot: root }, runtime: { ...DEFAULT_CONFIG.runtime, telemetry: false } },
    { onDelta() {}, onToolStart() {}, onToolEnd() {}, onDone() {}, onConfirm: async ({ name }) => { assert.equal(name, 'run_code', 'only the outer batch may require approval'); return true },
      onTranscript: async () => { transcriptWrites++; await writeJsonAtomic(file, session.captureRuntimeState().codemodeStore, { bak: false }) } },
    () => {}, [], [root], `mcp-disk-${randomUUID()}`, h.tools)
  await session.ready()
  session.agent.streamFunction = () => { modelRequests++; throw new Error('tool-only test forbids model requests') }
  session.adoptRuntimeState({ codemodeStore: baseline })
  const call = async (name, args) => {
    const toolCall = { type: 'toolCall', id: randomUUID(), name, arguments: args }
    const issued = { ...assistantMessage, content: [toolCall] }
    session.agent.state.messages = [...session.agent.state.messages, issued]
    return runToolCall(toolCall, {
      tools: session.agent.state.tools, assistantMessage: issued, context: { messages: session.agent.state.messages, tools: session.agent.state.tools },
      beforeToolCall: session.agent.beforeToolCall, afterToolCall: session.agent.afterToolCall
    })
  }
  const count = () => h.requests.filter((request) => request.method === 'resources/read').length
  const initial = count()
  session.setPermission('plan')
  assert.equal((await call(h.read.name, { server: 'allowed', uri: 'mem:x' })).isError, true)
  session.setPermission('confirm')
  session.setToolEnabled(h.read.name, false)
  assert.equal((await call('run_code', { code: `store('total',999);try{await tools.mcp_resource_read({server:'allowed',uri:'mem:x'})}catch(e){}return 'caught'` })).isError, true)
  session.setToolEnabled(h.read.name, true)
  assert.equal((await call(h.read.name, { server: 'unknown', uri: 'mem:x' })).isError, true)
  assert.equal((await call(h.read.name, { server: 'allowed' })).isError, true)
  assert.equal(count(), initial)
  assert.equal(transcriptWrites, 0)
  const rename = fs.rename
  let renameFailures = 0
  const injected = t.mock.method(fs, 'rename', async (source, target) => {
    if (target === file) { renameFailures++; throw Object.assign(new Error('injected ENOSPC VM state rename'), { code: 'ENOSPC' }) }
    return rename(source, target)
  })
  const code = `const r=await tools.mcp_resource_read({server:'allowed',uri:'mem:source'});store('total',JSON.parse(r.details.contents[0].text).amount);store('source',r.details.contents[0].uri);return {untrusted:r.details.untrusted}`
  const failed = await call('run_code', { code })
  injected.mock.restore()
  assert.equal(failed.isError, true, text(failed.result))
  assert.match(text(failed.result), /ENOSPC/)
  assert.equal(renameFailures, 1)
  assert.deepEqual(session.captureRuntimeState().codemodeStore, baseline)
  assert.equal(await fs.readFile(file, 'utf8'), before)
  assert.deepEqual((await fs.readdir(root)).filter((name) => name.endsWith('.tmp')), [])
  const success = await call('run_code', { code })
  assert.equal(success.isError, false, text(success.result))
  assert.match(text(success.result), /"untrusted": true/)
  const persisted = JSON.parse(await fs.readFile(file, 'utf8'))
  assert.deepEqual(persisted, { total: 7, source: 'mem:source' })
  assert.deepEqual(session.captureRuntimeState().codemodeStore, persisted)
  assert.equal(transcriptWrites, 2)
  assert.equal(modelRequests, 0)
  assert.equal(count() - initial, 2, 'disk failure must never replay resource reads')
  t.diagnostic(JSON.stringify({ scenario: 'M17/E05', factory: 'production createMcpResourceTools', policy: 'actual ChatSession/AgentSession hooks', sandbox: 'real QuickJS; Electron utility unavailable in Node, production fallback used', disk: 'real atomic fsync/rename with targeted ENOSPC injection', rejectedCommits: renameFailures, recoveredCommits: 1, memoryRolledBack: true, diskUnchangedOnFailure: true, temporaryFilesAfterFailure: 0, realModelRequests: modelRequests, substituteModelRequests: 0, transport: 'in-memory substitute; real McpClient' }))
})
