import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { register } from './helpers/ts-loader.mjs'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-connectivity-'))
process.env.XUESHU_DATA_ROOT = path.join(root, 'data')
process.env.XUESHU_DATA_DIR = path.join(root, 'data')
register()

const { DEFAULT_CONFIG, llmFor } = await import('../src/main/config.ts')
const { testConnection, testProviderConnection } = await import('../src/engine/connectivity.ts')
const { ChatSession } = await import('../src/engine/session.ts')
let mode = 'text'
const requests = []
const server = http.createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  const body = JSON.parse(raw)
  requests.push({ url: req.url, authorization: req.headers.authorization, body })
  if (mode === 'error' || (mode === 'nonstream-only' && body.stream)) {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'streaming is not supported by this test endpoint', type: 'invalid_request_error' } }))
    return
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const send = (choices, usage) => res.write(`data: ${JSON.stringify({
    id: 'connectivity-test', object: 'chat.completion.chunk', created: 1,
    model: body.model, choices, ...(usage ? { usage } : {})
  })}\n\n`)
  send([{ index: 0, delta: { role: 'assistant', content: mode === 'empty' ? '' : '接通' }, finish_reason: null }])
  send([{ index: 0, delta: {}, finish_reason: 'stop' }], { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 })
  res.end('data: [DONE]\n\n')
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const baseUrl = `http://127.0.0.1:${server.address().port}`
const provider = {
  id: 'draft-provider', name: '本地验收替身', apiFormat: 'openai', baseUrl,
  apiKey: 'connectivity-fixture-only', enabled: true,
  models: [{ id: 'draft-chat', label: 'Draft Chat', kind: 'chat', contextWindow: 32768, maxOutput: 4096,
    reasoning: false, tools: true, vision: false, enabled: true, source: 'manual', addedAt: 1 }]
}
const cfg = {
  ...structuredClone(DEFAULT_CONFIG),
  providers: [{ ...provider, id: 'saved-provider', baseUrl: 'http://127.0.0.1:9', apiKey: 'old-fixture-only' }],
  activeModel: { providerId: 'saved-provider', modelId: 'draft-chat' },
  runtime: { ...DEFAULT_CONFIG.runtime, thinkingLevel: 'off', transport: 'sse', sampling: '{"top_p":0.7}', telemetry: false }
}

test.beforeEach(() => { mode = 'text'; requests.length = 0 })
test.after(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await fs.rm(root, { recursive: true, force: true })
})

test('模型测速用真实流式解析与草稿端点/凭据，不回退到已保存模型', async () => {
  const original = structuredClone(cfg)
  const result = await testProviderConnection(cfg, provider, 'draft-chat')
  assert.equal(result.ok, true, result.message)
  assert.match(result.message, /流式文本通过.*接通/)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, '/v1/chat/completions')
  assert.equal(requests[0].body.stream, true)
  assert.equal(requests[0].body.model, 'draft-chat')
  assert.equal(requests[0].authorization, 'Bearer connectivity-fixture-only')
  assert.equal(requests[0].body.top_p, 0.7)
  assert.equal(requests[0].body.reasoning_effort, undefined, '普通模型不强发关闭思考参数')
  assert.deepEqual(cfg, original, '测速不保存或修改配置')
})

test('HTTP 200 但空文本不能显示接通', async () => {
  mode = 'empty'
  const result = await testProviderConnection(cfg, provider, 'draft-chat')
  assert.equal(result.ok, false)
  assert.match(result.message, /没有返回文本|empty|no.*content/i)
  assert.equal(requests.length, 1)
})

test('只支持非流式请求的端点不能通过对话流式测速', async () => {
  mode = 'nonstream-only'
  const result = await testProviderConnection(cfg, provider, 'draft-chat')
  assert.equal(result.ok, false)
  assert.match(result.message, /streaming is not supported/)
  assert.equal(requests[0].body.stream, true)
})

test('流式请求失败保留可见的上游错误', async () => {
  mode = 'error'
  const result = await testConnection({
    ...DEFAULT_CONFIG.llm, baseUrl, apiFormat: 'openai', apiKey: provider.apiKey,
    model: 'draft-chat', reasoning: false, thinking: 'off'
  }, cfg.runtime)
  assert.equal(result.ok, false)
  assert.match(result.error, /streaming is not supported/)
  assert.equal(result.text, '')
})

test('草稿缺少端点或模型时明确失败，不请求任何默认模型', async () => {
  assert.equal((await testProviderConnection(cfg, { ...provider, baseUrl: '' }, 'draft-chat')).ok, false)
  assert.equal((await testProviderConnection(cfg, provider, '')).ok, false)
  const missing = await testProviderConnection(cfg, provider, 'missing-chat')
  assert.equal(missing.ok, false)
  assert.match(missing.message, /不在当前供应商/)
  assert.equal(requests.length, 0)
})

test('更改同一供应商草稿的模型和密钥会更新实际请求', async () => {
  const changed = { ...provider, apiKey: 'changed-fixture-only', models: [{ ...provider.models[0], id: 'changed-chat' }] }
  assert.equal((await testProviderConnection(cfg, provider, 'draft-chat')).ok, true)
  const result = await testProviderConnection(cfg, changed, 'changed-chat')
  assert.equal(result.ok, true, result.message)
  assert.equal(requests.length, 2)
  assert.equal(requests[1].body.model, 'changed-chat')
  assert.equal(requests[1].authorization, 'Bearer changed-fixture-only')
})

test('测速按聊天模型的推理能力发送思考档，不退回临时模型默认能力', async () => {
  const reasoningProvider = { ...provider, models: [{ ...provider.models[0], reasoning: true, reasoningDialect: 'openai' }] }
  const thinkingCfg = { ...cfg, runtime: { ...cfg.runtime, thinkingLevel: 'high' } }
  const result = await testProviderConnection(thinkingCfg, reasoningProvider, 'draft-chat')
  assert.equal(result.ok, true, result.message)
  assert.equal(requests[0].body.reasoning_effort, 'high')
  const noDialect = { ...reasoningProvider, models: [{ ...reasoningProvider.models[0], reasoningDialect: 'none' }] }
  assert.equal((await testProviderConnection(thinkingCfg, noDialect, 'draft-chat')).ok, true)
  assert.equal(requests[1].body.reasoning_effort, undefined)
})

test('同一端点测速后，真实 ChatSession 也能用对应模型与凭据返回文本', async () => {
  const sessionCfg = {
    ...structuredClone(cfg), providers: [provider],
    activeModel: { providerId: provider.id, modelId: 'draft-chat' },
    workspace: { defaultRoot: root, roots: [root] }
  }
  sessionCfg.llm = llmFor(sessionCfg, sessionCfg.activeModel)
  const check = await testProviderConnection(sessionCfg, provider, 'draft-chat')
  assert.equal(check.ok, true, check.message)
  let text = ''
  const completed = []
  const session = new ChatSession(sessionCfg, {
    onDelta: (chunk) => { text += chunk },
    onToolStart: () => undefined,
    onToolEnd: () => undefined,
    onDone: (info) => completed.push(info),
    onConfirm: async () => false
  }, () => undefined)
  await session.prompt('只回复接通，不要调用工具')
  await session.runPersistChain
  assert.equal(text, '接通')
  assert.equal(completed.length, 1)
  assert.equal(completed[0].error, undefined)
  assert.equal(requests.length, 2)
  assert.ok(requests.every((request) => request.body.stream === true))
  assert.equal(requests[1].body.model, requests[0].body.model)
  assert.equal(requests[1].authorization, requests[0].authorization)
  assert.equal(requests[1].body.top_p, requests[0].body.top_p)
})
