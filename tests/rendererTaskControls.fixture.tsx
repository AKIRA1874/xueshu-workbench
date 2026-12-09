import React from 'react'
import { createRoot } from 'react-dom/client'
import App from '../src/renderer/src/App'
import '../src/renderer/src/styles.css'

// Deterministic browser fixture: no Electron, disk persistence, credentials or model calls.
const calls: unknown[][] = []
const base = { id: 'A', title: '资料核验任务', projectId: '', project: 'X:/isolated', workspaceDir: 'X:/isolated', model: { providerId: 'fixture', modelId: 'test-model' }, usage: { input: 0, output: 0 }, resumeAvailable: true }
let ui = [{ id: 'u1', role: 'user', content: '核验公开样例资料', tools: [] }, { id: 'a1', role: 'assistant', content: '已完成样例读取，可从现场继续。', tools: [] }]
let queue: { id: string; kind: string; text: string; status: string; at: number }[] = []
let listener: (event: unknown) => void = () => {}
const run = { id: 'run-A', sessionId: 'A', title: base.title, prompt: '核验公开样例资料并整理证据', status: 'paused', steps: [], createdAt: 1, updatedAt: 1, stepSeq: 0, eventCount: 0 }
const cfg = {
  version: 1, providers: [{ id: 'fixture', name: '隔离模型替身', enabled: true, models: [{ id: 'test-model', label: 'test-model', enabled: true, kind: 'chat', contextWindow: 8192 }] }],
  defaults: { chat: { providerId: 'fixture', modelId: 'test-model' }, paper: {}, translate: {}, vision: {} }, activeModel: base.model,
  runtime: { thinkingLevel: 'off' }, ui: { sidebarWidth: 230, theme: 'dark' }, workspace: { roots: [] }, llm: { contextWindow: 8192 }, pricing: { currency: 'CNY', inputPerMillion: 0, outputPerMillion: 0 }, permission: 'confirm'
}
const snapshot = () => ({ ...base, ui })
const queues = () => ({ queued: queue.filter((x) => x.status === 'pending').length, preview: '', items: [...queue] })
const api = {
  getConfig: async () => cfg, appInfo: async () => ({ version: 'renderer-test', dataDir: 'isolated-fixture' }), setTheme: async () => true,
  workbenchIndex: async () => ({ projects: [], items: [{ id: 'A', type: 'task', title: base.title, projectId: '', pinned: false, archived: false, updatedAt: 1 }] }),
  activateSession: async () => snapshot(), listTasks: async () => [run], listDocs: async () => [], listSnippets: async () => [],
  workspaceList: async () => ({ entries: [] }),
  sessionTree: async () => ({ activeId: 'A', nodes: [{ id: 'A', title: base.title, active: true }, { id: 'B', title: '证据分支', parentId: 'A', active: false }, { id: 'C', title: '另一核验分支', parentId: 'A', active: false }] }),
  queueStatus: async () => queues(),
  resumeTask: async (id: string) => { calls.push(['resumeTask', id]); run.status = 'running'; return { ok: true, sessionId: 'A', snapshot: snapshot() } },
  steer: async (text: string) => { calls.push(['steer', text]); queue.push({ id: `q${queue.length + 1}`, kind: 'steer', text, status: 'pending', at: Date.now() }); return { ok: true } },
  followUp: async (text: string) => { calls.push(['followUp', text]); queue.push({ id: `q${queue.length + 1}`, kind: 'followUp', text, status: 'pending', at: Date.now() }); return { ok: true } },
  removeQueued: async (id: string) => { calls.push(['removeQueued', id]); queue = queue.map((x) => x.id === id ? { ...x, status: 'withdrawn' } : x); return { ok: true, snapshot: queues() } },
  clearQueues: async () => { queue = []; return { ok: true } },
  abort: async () => { calls.push(['abort']); run.status = 'paused'; listener({ type: 'run', sessionId: 'A', run: { ...run } }); listener({ type: 'done', sessionId: 'A', text: '任务已暂停，现场保留。', finishReason: 'abort', usage: { input: 0, output: 0 } }); return { ok: true } },
  saveSession: async () => true, saveSessionDraft: async () => true, taskEvents: async () => [], jobsList: async () => [],
  onJobsChanged: () => () => {}, onWorkbenchChanged: () => () => {}, onAgentEvent: (cb: (e: unknown) => void) => { listener = cb; return () => {} },
  onConfirmRequest: () => () => {}, onConfirmClose: () => () => {}, onRecovered: () => () => {}, onDataDamaged: () => () => {},
  setZoom: () => {}, pickFiles: async () => ['X:/fixture/image.png']
}
Object.assign(window, { api, rendererFixtureCalls: calls })
function reportFixtureError(error: unknown): void {
  const output = document.createElement('pre')
  output.setAttribute('role', 'alert')
  output.textContent = `隔离夹具错误：${String(error instanceof Error ? error.stack ?? error.message : error)}`
  document.body.append(output)
}
window.addEventListener('unhandledrejection', (event) => reportFixtureError(event.reason))
function checkWorkbenchLayout(): void {
  const panel = document.querySelector('.task-console')
  if (!panel) throw new Error('布局回归要求先打开工作台')
  const inspector = document.querySelector('.mod > .insp')?.getBoundingClientRect()
  const bounds = panel.getBoundingClientRect()
  const buttons = Array.from(panel.querySelectorAll('button')).filter((button) => ['刷新', '继续当前对话', '新建任务'].includes(button.textContent?.trim() ?? ''))
  if (buttons.length !== 3) throw new Error(`工作台头操作数量异常：${buttons.length}`)
  const checks = buttons.map((button) => {
    const rect = button.getBoundingClientRect()
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
    const pass = rect.width > 0 && rect.height > 0 && rect.left >= bounds.left && rect.right <= bounds.right + 1 && rect.right <= innerWidth && rect.bottom <= innerHeight && Boolean(hit && button.contains(hit))
    return { label: button.textContent, pass, rect: rect.toJSON(), hit: hit?.className }
  })
  const result = { viewport: { width: innerWidth, height: innerHeight }, pass: checks.every((check) => check.pass) && (!inspector || bounds.right <= inspector.left + 1), panel: bounds.toJSON(), inspector: inspector?.toJSON(), checks }
  Object.assign(window, { rendererFixtureLayoutResult: result })
  const output = document.getElementById('fixture-result')!
  output.textContent = `布局回归 ${result.pass ? 'PASS' : 'FAIL'} ${innerWidth}×${innerHeight}`
  if (!result.pass) throw new Error(JSON.stringify(result))
}
createRoot(document.getElementById('root')!, { onUncaughtError: reportFixtureError }).render(<>
  <App />
  <details style={{ position: 'fixed', left: 8, bottom: 4, zIndex: 100, background: '#15191f', color: '#e8e8e8', fontSize: 11 }}>
    <summary>隔离夹具验证</summary>
    <button onClick={() => { try { checkWorkbenchLayout() } catch (error) { reportFixtureError(error) } }}>夹具：检查工作台布局</button>
    <button onClick={() => { calls.push(['fixtureComplete', run.id]); run.status = 'done'; base.resumeAvailable = false; listener({ type: 'run', sessionId: 'A', run: { ...run } }); listener({ type: 'done', sessionId: 'A', text: '隔离样例任务完成。', finishReason: 'stop', usage: { input: 0, output: 0 } }) }}>夹具：完成任务</button>
    <output id="fixture-result" />
  </details>
</>)
