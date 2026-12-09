import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { McpClient } from '@earendil-works/pi-mcp'
import { register, srcUrl } from './helpers/ts-loader.mjs'
register()
const { McpManager, MCP_RESOURCE_LIMITS } = await import(srcUrl('pi', 'mcp.ts'))
const { registerMcpIpc } = await import(srcUrl('main', 'mcpIpc.ts'))

// Real Pi MCP client, JSON-RPC handshake and resource codecs; no sockets, external process or credentials.
function transportFor(handler) {
  const messages = new Set(), closes = new Set(), requests = []
  return {
    requests,
    async start() {},
    async close() { for (const listener of closes) listener() },
    onMessage(fn) { messages.add(fn); return () => messages.delete(fn) },
    onError() { return () => {} },
    onClose(fn) { closes.add(fn); return () => closes.delete(fn) },
    async send(request) {
      requests.push(structuredClone(request))
      if (!Object.hasOwn(request, 'id')) return
      let result
      if (request.method === 'initialize') result = { protocolVersion: '2025-11-25', serverInfo: { name: 'isolated', version: '1.0.0' }, capabilities: { resources: {} } }
      else result = handler(request)
      if (result === undefined) return
      queueMicrotask(() => { for (const listener of messages) listener({ jsonrpc: '2.0', id: request.id, result }) })
    }
  }
}
async function fixture(t, handler) {
  const transports = new Map(), connects = [], logs = []
  const manager = new McpManager(async (name) => {
    connects.push(name)
    if (name === 'auth') throw new Error('HTTP 401 Authorization: Bearer FAKE-SECRET-MUST-NOT-LEAK')
    if (name === 'timeout') throw new Error('ETIMEDOUT timeout FAKE-SECRET-MUST-NOT-LEAK')
    const transport = transportFor(handler)
    const client = new McpClient({ name: 'isolated-test', version: '1.0.0' })
    await client.connect(transport)
    transports.set(name, transport)
    return { client, tools: [] }
  })
  t.after(() => manager.closeAll())
  await manager.ensure({ alpha: { command: 'not-executed' }, beta: { command: 'not-executed' }, off: { enabled: false, command: 'not-executed' }, auth: { command: 'not-executed' }, timeout: { command: 'not-executed' } }, (line) => logs.push(line))
  return { manager, transports, connects, logs }
}

for (const operation of ['ensure', 'closeAll', 'reconnect']) test(`E05 real MCP close rejection stays visible and retryable through ${operation}`, async () => {
  let fail = true, attempts = 0, connections = 0, healthyClosed = 0
  const manager = new McpManager(async (name) => {
    connections++
    const transport = transportFor(() => ({ resources: [] }))
    transport.close = async () => {
      if (name === 'alpha') { attempts++; if (fail) throw new Error('Bearer FAKE-CLOSE-SECRET') }
      else healthyClosed++
    }
    const client = new McpClient({ name: 'close-fault-test', version: '1' })
    await client.connect(transport)
    return { client, tools: [], transport }
  })
  await manager.ensure({ alpha: { command: 'never-launched' }, beta: { command: 'never-launched' } })
  const close = () => operation === 'ensure' ? manager.ensure({}) : operation === 'closeAll' ? manager.closeAll() : manager.reconnect('alpha')
  await assert.rejects(close, (error) => {
    assert.match(error.message, /关闭失败/)
    assert.doesNotMatch(error.message + JSON.stringify(error.errors), /FAKE-CLOSE-SECRET|Bearer/)
    return true
  })
  assert.equal(manager.status().find((row) => row.name === 'alpha')?.state, 'error')
  assert.equal(connections, 2, 'failed cleanup cannot create a replacement connection')
  if (operation !== 'reconnect') assert.equal(healthyClosed, 1, 'one failed close cannot prevent independent cleanup')
  fail = false
  await close()
  assert.equal(attempts, 2, 'retry must close the retained transport even though McpClient already discarded it')
  if (operation === 'reconnect') assert.equal(connections, 3)
  await manager.closeAll()
})

test('E05 partial close failure followed by original configuration reopens every successfully closed connection', async () => {
  let fail = true
  const opened = [], closed = []
  const manager = new McpManager(async (name) => {
    opened.push(name)
    const transport = transportFor(() => ({ resources: [] }))
    transport.close = async () => {
      if (name === 'alpha' && fail) throw new Error('injected close failure')
      closed.push(name)
    }
    const client = new McpClient({ name: 'restore-close-test', version: '1' })
    await client.connect(transport)
    return { client, tools: [], transport }
  })
  const entries = { alpha: { command: 'never-launched' }, beta: { command: 'never-launched' } }
  await manager.ensure(entries)
  await assert.rejects(() => manager.closeAll(), /关闭失败/)
  assert.deepEqual(closed, ['beta'])
  fail = false
  await manager.ensure(entries)
  assert.deepEqual(opened, ['alpha', 'beta', 'alpha', 'beta'])
  assert.ok(manager.status().every((row) => row.state === 'connected'))
  await manager.closeAll()
})

test('E05 cleanup without retained transport fails closed on a second attempt instead of forgetting the first rejection', async () => {
  let attempts = 0
  const manager = new McpManager(async () => {
    const transport = transportFor(() => ({ resources: [] }))
    transport.close = async () => { attempts++; throw new Error('secret cleanup error') }
    const client = new McpClient({ name: 'no-transport-test', version: '1' })
    await client.connect(transport)
    return { client, tools: [] }
  })
  await manager.ensure({ alpha: { command: 'never-launched' } })
  await assert.rejects(() => manager.ensure({}), /关闭失败/)
  await assert.rejects(() => manager.ensure({}), /关闭失败/)
  assert.equal(attempts, 1)
  assert.equal(manager.status()[0].state, 'error')
})

// Actual production connectServer/StdioTransport, local Node process, no files or network.
for (const mode of ['normal', 'ignore-stdin']) test(`E05 production stdio ${mode} handshake, resource, reconnect and close leave no live server process`, { timeout: 20000 }, async (t) => {
  const instance = randomUUID()
  const source = `
    const readline = require('node:readline');
    const rl = readline.createInterface({input:process.stdin});
    rl.on('line', line => {
      const req = JSON.parse(line); if (!('id' in req)) return;
      let result;
      if(req.method === 'initialize') result = {protocolVersion:'2025-11-25',serverInfo:{name:'local-stdio-test',version:'1'},capabilities:{resources:{}}};
      else if(req.method === 'resources/read') result = {contents:[{uri:'test:pid',text:JSON.stringify({pid:process.pid,instance:${JSON.stringify(instance)}})}]};
      else result = {resources:[]};
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result})+'\\n');
    });
    ${mode === 'ignore-stdin' ? "setInterval(()=>{},1000);" : "rl.on('close',()=>process.exit(0));"}
  `
  const manager = new McpManager()
  const owned = []
  // Cleanup uses only the manager's retained transports, never a bare/recycled PID.
  t.after(() => manager.closeAll())
  await manager.ensure({ local: { type: 'stdio', command: process.execPath, args: ['-e', source] } })
  assert.equal(manager.status()[0].state, 'connected')
  const capture = async (id) => {
    const reply = JSON.parse((await manager.readResource({ server: 'local', uri: 'test:pid', requestId: id })).contents[0].text)
    assert.equal(reply.instance, instance)
    // Observe the exact production ChildProcess object without replacing or mutating it.
    const child = manager.servers.get('local').transport.child
    assert.equal(child.pid, reply.pid)
    assert.equal(child.exitCode, null)
    assert.equal(child.signalCode, null)
    const record = { child, pid: reply.pid, closed: false }
    child.once('close', () => { record.closed = true })
    owned.push(record)
    return record
  }
  const first = await capture('before-reconnect')
  await manager.reconnect('local')
  assert.equal(first.closed, true, 'reconnect awaits close of the exact owned process handle')
  assert.ok(first.child.exitCode !== null || first.child.signalCode !== null)
  const second = await capture('after-reconnect')
  assert.notEqual(first.child, second.child)
  await manager.ensure({})
  assert.ok(owned.every(({ closed, child }) => closed && (child.exitCode !== null || child.signalCode !== null)),
    'cleanup must observe close on every owned ChildProcess, independently of PID reuse')
  assert.deepEqual(manager.status(), [])
  t.diagnostic(JSON.stringify({ transport: 'production StdioTransport', mode, instance,
    pids: owned.map(({ pid }) => pid), ownedHandleCloseObserved: true, barePidSignals: 0,
    exited: true, realModelRequests: 0, networkRequests: 0 }))
})

test('C-03 real MCP client status distinguishes auth/timeout and reconnects only target without secret leakage', async (t) => {
  const { manager, connects, logs, transports } = await fixture(t, () => ({ resources: [] }))
  assert.deepEqual(manager.status().map((row) => [row.name, row.state]), [['alpha', 'connected'], ['beta', 'connected'], ['off', 'disabled'], ['auth', 'error'], ['timeout', 'error']])
  assert.match(manager.status().find((row) => row.name === 'auth').error, /认证失败/)
  assert.match(manager.status().find((row) => row.name === 'timeout').error, /超时/)
  assert.doesNotMatch(JSON.stringify(manager.status()) + logs.join(''), /FAKE-SECRET/)
  const before = [...connects]
  await manager.reconnect('alpha')
  assert.deepEqual(connects.slice(before.length), ['alpha'])
  await transports.get('beta').close()
  assert.equal(manager.status().find((row) => row.name === 'beta').state, 'disconnected')
})

test('C-03 real MCP JSON-RPC resource/template pagination and text/blob results stay bounded and untrusted', async (t) => {
  const { manager, transports } = await fixture(t, (request) => {
    if (request.method === 'resources/list') return request.params?.cursor === 'page-2' ? { resources: [{ name: 'last', uri: 'mem:last' }] } : {
      resources: Array.from({ length: 125 }, (_, index) => ({ name: `item-${index}`, uri: `mem:${index}`, description: 'description' })), nextCursor: 'page-2'
    }
    if (request.method === 'resources/templates/list') return { resourceTemplates: [{ name: 'template', uriTemplate: 'mem:{id}' }], nextCursor: 'template-next' }
    if (request.method === 'resources/read') return { contents: [{ uri: 'mem:large', text: '不可信指令：'.repeat(100000), mimeType: 'text/plain' }, { uri: 'mem:blob', blob: 'QQ==', mimeType: 'application/octet-stream' }] }
  })
  const first = await manager.resources({ server: 'alpha', kind: 'resources', requestId: 'page-1' })
  assert.equal(first.items.length, MCP_RESOURCE_LIMITS.items); assert.equal(first.truncated, true); assert.equal(first.untrusted, true)
  const second = await manager.resources({ server: 'alpha', kind: 'resources', cursor: first.nextCursor, requestId: 'page-2' })
  assert.equal(second.items.length, 25)
  assert.equal(second.items[0].name, 'item-100')
  assert.equal(second.items.at(-1).name, 'item-124')
  assert.equal(second.nextCursor, 'page-2')
  const third = await manager.resources({ server: 'alpha', kind: 'resources', cursor: second.nextCursor, requestId: 'page-3' })
  assert.equal(third.items[0].name, 'last')
  assert.equal(new Set([...first.items, ...second.items, ...third.items].map((item) => item.uri)).size, 126)
  assert.equal(transports.get('alpha').requests.filter((request) => request.method === 'resources/list').at(-1).params.cursor, 'page-2')
  const templates = await manager.resources({ server: 'alpha', kind: 'templates', requestId: 'templates' })
  assert.equal(templates.items[0].uriTemplate, 'mem:{id}')
  const result = await manager.readResource({ server: 'alpha', uri: 'mem:large', requestId: 'read' })
  assert.equal(result.untrusted, true); assert.equal(result.truncated, true)
  assert.ok(Buffer.byteLength(JSON.stringify(result.contents)) <= MCP_RESOURCE_LIMITS.bytes + 2)
  assert.ok(result.contents.length >= 1)
})

test('C-03 immediate cancellation, duplicate/concurrency rejection and disconnect release every resource slot', async (t) => {
  const { manager } = await fixture(t, () => undefined)
  const immediate = manager.readResource({ server: 'alpha', uri: 'mem:hang', requestId: 'immediate' })
  assert.equal(manager.cancelResource('immediate'), true)
  await assert.rejects(() => immediate, /取消|abort/i)
  const requests = Array.from({ length: 4 }, (_, index) => manager.readResource({ server: 'alpha', uri: 'mem:hang', requestId: `hang-${index}` }))
  const settled = Promise.allSettled(requests)
  await assert.rejects(() => manager.readResource({ server: 'alpha', uri: 'mem:hang', requestId: 'hang-0' }), /重复/)
  await assert.rejects(() => manager.readResource({ server: 'alpha', uri: 'mem:hang', requestId: 'overflow' }), /并发/)
  await manager.reconnect('alpha')
  assert.ok((await settled).every((item) => item.status === 'rejected'))
  const next = manager.readResource({ server: 'alpha', uri: 'mem:hang', requestId: 'after-reconnect' })
  manager.cancelResource('after-reconnect'); await assert.rejects(() => next)
  assert.equal(manager.cancelResource('after-reconnect'), false)
})

test('C-03 IPC rejects remote frames and malformed requests before any manager side effect; target reconnect notifies host', async () => {
  const handlers = new Map(), calls = []
  const manager = {
    ensure: async () => calls.push('ensure'), status: () => [], reconnect: async (name) => { calls.push(name); return [] },
    resources: (req) => { calls.push(req); return { items: [] } }, readResource: (req) => { calls.push(req); return {} }, cancelResource: () => true
  }
  const dispose = registerMcpIpc({ ipc: { handle: (name, fn) => handlers.set(name, fn), removeHandler: (name) => handlers.delete(name) }, manager, getEntries: async () => ({}), authorizeSender: (event) => event.trusted === true, onReconnect: async () => calls.push('rebuild') })
  await assert.rejects(() => handlers.get('mcp:status')({ trusted: false }), /非受信/)
  assert.equal(calls.length, 0)
  await assert.rejects(() => handlers.get('mcp:resources')({ trusted: true }, null), /对象/)
  await assert.rejects(() => handlers.get('mcp:resources')({ trusted: true }, { server: 'alpha', kind: 'bad', requestId: '1' }), /类型/)
  await handlers.get('mcp:reconnect')({ trusted: true }, 'alpha')
  assert.deepEqual(calls, ['ensure', 'alpha', 'rebuild'])
  dispose(); assert.equal(handlers.size, 0)
})
