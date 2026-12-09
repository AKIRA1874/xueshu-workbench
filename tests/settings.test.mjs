import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { register, srcUrl } from './helpers/ts-loader.mjs'
import { installBrowserGlobals } from './helpers/test-env.mjs'

register()
installBrowserGlobals()

const { default: App } = await import(srcUrl('renderer', 'src', 'App.tsx'))
const { default: ProvidersPane } = await import(srcUrl('renderer', 'src', 'ProvidersPane.tsx'))

function host(Component, props = {}, initialStates = {}) {
  const slots = []
  let cursor = 0
  let stateNumber = 0
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const hooks = {
    useState(initial) {
      const i = cursor++
      const state = stateNumber++
      if (!(i in slots)) slots[i] = state in initialStates ? initialStates[state] : typeof initial === 'function' ? initial() : initial
      return [slots[i], (value) => { slots[i] = typeof value === 'function' ? value(slots[i]) : value }]
    },
    useRef(initial) { const i = cursor++; return slots[i] ??= { current: initial } },
    useMemo(fn) { return fn() },
    useCallback(fn) { return fn },
    useEffect() {},
    useLayoutEffect() {}
  }
  return () => {
    cursor = 0
    stateNumber = 0
    const previous = internals.H
    internals.H = hooks
    try { return Component(props) } finally { internals.H = previous }
  }
}

function nodes(tree, predicate) {
  if (tree == null || typeof tree === 'boolean') return []
  if (Array.isArray(tree)) return tree.flatMap((child) => nodes(child, predicate))
  if (!React.isValidElement(tree)) return []
  return [...(predicate(tree) ? [tree] : []), ...nodes(tree.props.children, predicate)]
}
const text = (node) => node == null || typeof node === 'boolean' ? '' : Array.isArray(node) ? node.map(text).join('') : React.isValidElement(node) ? text(node.props.children) : String(node)
const component = (tree, name) => nodes(tree, (e) => typeof e.type === 'function' && e.type.name === name)[0]
const button = (tree, label) => nodes(tree, (e) => e.type === 'button' && text(e) === label)[0]
const tick = () => new Promise((resolve) => setImmediate(resolve))

function config() {
  return {
    version: 3,
    llm: { baseUrl: '', apiKey: '', model: '', temperature: 0.7, maxTokens: 4096, contextWindow: 128000, apiFormat: 'openai' },
    providers: [{
      id: 'p1', name: 'Test', baseUrl: 'http://127.0.0.1:1/v1', apiFormat: 'openai', apiKey: '', enabled: true,
      models: [{ id: 'm1', label: 'm1', kind: 'chat', enabled: true, source: 'manual', addedAt: 1, contextWindow: 128000, maxOutput: 4096, vision: false, tools: true, reasoning: false }]
    }],
    activeModel: { providerId: 'p1', modelId: 'm1' },
    defaults: {
      chat: { providerId: 'p1', modelId: 'm1' }, translate: { providerId: '', modelId: '' },
      paper: { providerId: '', modelId: '' }, vision: { providerId: '', modelId: '' }
    },
    permission: 'full', pricing: { currency: 'CNY', inputPerMillion: 0, outputPerMillion: 0 },
    workspace: { defaultRoot: '', roots: [] }, project: '', translateConcurrency: 3,
    translate: { target: '中文', style: 'academic', exportFormat: 'dual' }, paper: { words: 600, exportStyle: 'gbt' },
    ui: { sidebarWidth: 264, fontScale: 1.12, theme: 'dark' },
    runtime: {
      thinkingLevel: 'medium', cacheRetention: 'short', transport: 'auto', sampling: '{}', samplingByThinking: '{}',
      maxTurns: 30, tokenBudget: 2000000, steeringMode: 'one-at-a-time', followUpMode: 'one-at-a-time',
      telemetry: true, cacheWarming: false, headers: '', remoteMode: false, remoteUrl: '', remoteToken: ''
    },
    media: {}, video: { mode: 'text', seconds: 5, size: '720P', aspectRatio: '16:9' }, mcpServers: {}, network: { proxyUrl: '' }
  }
}

test('设置在700ms自动保存前通过侧栏返回会等待最后草稿写盘', async () => {
  const cfg = config()
  let resolveSave
  const calls = []
  window.api = {
    saveConfig: (patch) => {
      calls.push(patch)
      return new Promise((resolve) => { resolveSave = () => resolve({ ...cfg, ...patch, network: { ...cfg.network, ...patch.network } }) })
    }
  }
  const render = host(App, {}, { 1: cfg })
  button(render(), '设置').props.onClick()
  let tree = render()
  const settings = component(tree, 'SettingsView')
  settings.props.onChange({ ...cfg, network: { proxyUrl: 'http://draft' } })
  tree = render()
  const leaving = component(tree, 'SettingsView').props.onBack()
  await tick()
  assert.equal(calls.length, 1)
  assert.ok(component(render(), 'SettingsView'), '写盘未完成时仍停留在设置页')
  resolveSave()
  assert.equal(await leaving, undefined)
  assert.equal(component(render(), 'SettingsView'), undefined)
  assert.equal(calls[0].network.proxyUrl, 'http://draft')
})

test('配置写盘失败时返回被阻止且错误可见、草稿不丢', async () => {
  const cfg = config()
  window.api = { saveConfig: async () => { throw new Error('disk is busy') } }
  const render = host(App, {}, { 1: cfg })
  button(render(), '设置').props.onClick()
  let tree = render()
  component(tree, 'SettingsView').props.onChange({ ...cfg, network: { proxyUrl: 'http://keep-me' } })
  tree = render()
  const leaving = component(tree, 'SettingsView').props.onBack()
  assert.equal(await leaving, undefined)
  tree = render()
  const settings = component(tree, 'SettingsView')
  assert.ok(settings, '失败时仍停留在设置页')
  assert.match(settings.props.saveError, /disk is busy/)
  assert.equal(settings.props.cfg.network.proxyUrl, 'http://keep-me')
})

test('供应商测速显示流式文本验证与后端 message，异常结束后按钮恢复', async () => {
  let cfg = config()
  let response = { ok: false, ms: 23, message: 'HTTP 401：令牌无效', error: '旧错误不应优先' }
  window.api = { testProviderModel: async () => response }
  const render = host(ProvidersPane, { get cfg() { return cfg }, onChange: (next) => { cfg = next } })
  let tree = render()
  let ping = button(tree, '测速')
  await ping.props.onClick()
  tree = render()
  assert.match(text(tree), /流式文本验证失败/)
  assert.match(text(tree), /HTTP 401：令牌无效/)
  assert.doesNotMatch(text(tree), /旧错误不应优先/)
  assert.equal(button(tree, '测速').props.disabled, false)

  response = { ok: true, ms: 7, message: '文本流已收到' }
  await button(tree, '测速').props.onClick()
  tree = render()
  assert.match(text(tree), /流式文本验证通过/)
  assert.doesNotMatch(text(tree), /完整聊天|工具都可用/)

  window.api.testProviderModel = async () => { throw new Error('连接被拒绝') }
  await button(tree, '测速').props.onClick()
  tree = render()
  assert.match(text(tree), /连接被拒绝/)
  assert.equal(button(tree, '测速').props.disabled, false)
})
