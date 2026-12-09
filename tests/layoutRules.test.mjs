import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { register, srcUrl } from './helpers/ts-loader.mjs'

register()

const root = process.cwd()
const settingsPath = path.join(root, 'src/renderer/src/SettingsView.tsx')
const cssPath = path.join(root, 'src/renderer/src/styles.css')

const cfg = {
  version: 3,
  llm: { baseUrl: '', apiKey: '', model: '', temperature: 0.7, maxTokens: 4096, contextWindow: 128000 },
  providers: [],
  activeModel: { providerId: '', modelId: '' },
  defaults: {
    chat: { providerId: '', modelId: '' },
    translate: { providerId: '', modelId: '' },
    paper: { providerId: '', modelId: '' },
    vision: { providerId: '', modelId: '' }
  },
  permission: 'confirm',
  pricing: { currency: 'CNY', inputPerMillion: 0, outputPerMillion: 0 },
  workspace: { defaultRoot: '', roots: [] },
  project: '',
  translateConcurrency: 3,
  translate: { target: '中文', style: 'academic', exportFormat: 'dual' },
  paper: { words: 600, exportStyle: 'gbt' },
  ui: { sidebarWidth: 240, theme: 'dark' },
  runtime: {
    thinkingLevel: 'medium',
    cacheRetention: 'short',
    transport: 'auto',
    sampling: '{}',
    samplingByThinking: '{}',
    maxTurns: 30,
    tokenBudget: 2000000,
    steeringMode: 'one-at-a-time',
    followUpMode: 'one-at-a-time',
    telemetry: true,
    cacheWarming: false,
    headers: '',
    remoteMode: false,
    remoteUrl: '',
    remoteToken: ''
  },
  media: {},
  video: { mode: 'text', seconds: 5, size: '720P', aspectRatio: '16:9' },
  mcpServers: {},
  network: { proxyUrl: '' }
}

let SettingsView
let renderToStaticMarkup
let React

async function getSettingsRenderer() {
  if (SettingsView && renderToStaticMarkup && React) return { SettingsView, renderToStaticMarkup, React }
  React = await import('react')
  ;({ renderToStaticMarkup } = await import('react-dom/server'))
  ;({ default: SettingsView } = await import(srcUrl('renderer', 'src', 'SettingsView.tsx')))
  return { SettingsView, renderToStaticMarkup, React }
}

function props(overrides = {}) {
  return {
    cfg,
    info: null,
    onChange() {},
    onSave() {},
    saved: false,
    testing: false,
    testResult: null,
    onTest() {},
    onPickProject() {},
    onOpenData() {},
    ...overrides
  }
}

test('E-02：SSR 默认只显示常规模型配置，工程项未展开也不输出', async () => {
  const { SettingsView, renderToStaticMarkup, React } = await getSettingsRenderer()
  const html = renderToStaticMarkup(React.createElement(SettingsView, props()))
  const advanced = html.match(/<details class="set-nav-group set-nav-advanced"[^>]*>([\s\S]*?)<\/details>/)

  assert.ok(advanced, '高级分组应作为可折叠导航出现')
  assert.equal(/\sopen(?:="")?(?:\s|>)/.test(advanced[0]), false, '默认高级分组应关闭')
  assert.equal(advanced[1].includes('set-nav-item'), false, '默认SSR不得渲染高级子项')
  for (const engineeringItem of ['Pi 模型中心', 'MCP 服务器', '运行与请求', '采样参数', '缓存保留', '传输']) {
    assert.equal(html.includes(engineeringItem), false, `默认视图不应暴露工程项：${engineeringItem}`)
  }
  assert.ok(html.includes('供应商与模型'), '自定义供应商与常规模型配置入口应继续可达')
  assert.equal(html.includes('返回工作台'), false, '设置侧栏不重复显示返回入口')
})

test('G-02：设置保存状态可见并使用独立状态标记', async () => {
  const { SettingsView, renderToStaticMarkup, React } = await getSettingsRenderer()
  const saved = renderToStaticMarkup(React.createElement(SettingsView, props({ saved: true })))
  const ready = renderToStaticMarkup(React.createElement(SettingsView, props()))

  assert.match(saved, /class="set-side-foot status-indicator"[^>]*data-status-kind="save"[^>]*data-state="saved"/)
  assert.match(saved, /保存状态：已自动保存/)
  assert.match(ready, /data-status-kind="save"[^>]*data-state="idle"/)
  assert.match(ready, /保存状态：改动会自动保存/)
})

test('B-06：论文更多菜单定位在按钮下方并高于外部点击遮罩', () => {
  const css = readFileSync(cssPath, 'utf8')
  assert.match(css, /\.pp-tr,\s*\.pp-more\s*\{[^}]*position:\s*relative;[^}]*display:\s*inline-flex;/)
  const mask = css.match(/\.pp-tr-mask\s*\{([^}]+)\}/)?.[1]
  const menu = css.match(/\.pp-tr-menu,\s*\.pp-more-menu\s*\{([^}]+)\}/)?.[1]
  assert.ok(mask, '外部点击遮罩保持可关闭菜单')
  assert.ok(menu, '更多菜单必须具有独立浮层样式，不能被遮罩盖住')
  assert.match(menu, /position:\s*absolute;/)
  assert.match(menu, /top:\s*calc\(100% \+ 6px\);/)
  assert.ok(Number(menu.match(/z-index:\s*(\d+)/)?.[1]) > Number(mask.match(/z-index:\s*(\d+)/)?.[1]))
})

test('G-03：译文校对清单在所有宽度尊重关闭状态，并按译稿余量使用抽屉', () => {
  const css = readFileSync(cssPath, 'utf8')
  const contract = css.slice(css.indexOf('/* G-02/G-03 shared layout contracts */'))
  const drawer = contract.indexOf('@container translation-workspace (max-width: 1170px)')
  assert.ok(drawer >= 0, '检查器占据空间时也要根据译稿宽度切换抽屉')
  const base = contract.slice(0, drawer)
  assert.match(base, /\.tr-main\s*\{\s*container:\s*translation-workspace \/ inline-size;/)
  assert.match(base, /\.tr-body\.with-side:not\(\.auxiliary-open\) > \.tr-side\s*\{\s*display:\s*none;/)
  assert.match(base, /\.tr-body\.with-side\s*\{\s*grid-template-columns:\s*minmax\(0, 32%\) minmax\(0, 1fr\);/,
    '关闭清单后不能保留空的第三列，也不能用280px原文最小宽度挤压译文')
  const viewport = contract.slice(contract.indexOf('@media (max-width: 1360px)'))
  assert.equal(/\.tr-body\.with-side/.test(viewport), false, '整窗断点不得覆盖按工作区计算的清单开关和抽屉宽度')
})


test('G-02/G-03：共享状态、主按钮约束和抽屉布局使用token及目标开关', () => {
  const css = readFileSync(cssPath, 'utf8')
  for (const statusKind of ['save', 'task', 'quality']) {
    assert.ok(css.includes(`data-status-kind="${statusKind}"`), `缺少${statusKind}状态样式`)
  }
  assert.ok(css.includes('[data-status-kind="save"][data-state="pending"]'), '保存进行中也要独立表达')
  assert.ok(css.includes('[data-action-group] > [data-primary] ~ [data-primary]'), '同一操作组后续主按钮应有降级样式')
  assert.ok(css.includes('.pp-body.directory-open > .pp-tree'), '论文目录应可按开关以抽屉展开')
  assert.ok(css.includes('.pp-body:not(.auxiliary-open) > .pp-side'), '论文辅助面板应可按开关折叠')
  assert.ok(css.includes('.tr-body.with-side.auxiliary-open > .tr-side'), '翻译辅助面板应可按开关以抽屉展开')
  assert.ok(css.includes('.task-home-body { flex: 1 1 auto; min-height: 0; overflow: auto; }'))
  assert.ok(css.includes('.task-home-card-acts { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 0 18px 8px; }'))
  assert.ok(css.includes('.document-owner {'))
  assert.ok(css.includes('@media (max-width: 1100px)'))
  assert.ok(css.includes('.pp-directory-toggle { display: inline-flex; }'))
  assert.ok(css.includes('.tb-title { flex: 1 1 120px; min-width: 0; }'))
  assert.ok(css.includes('.tb-chip-text-short { display: inline !important; }'))
  assert.ok(css.includes('container: paper-workspace / inline-size;'), '论文面板应根据文稿实际可用宽度布局')
  const drawerBreakpoint = css.indexOf('@container paper-workspace (max-width: 1170px)')
  assert.ok(drawerBreakpoint >= 0, '目录254px、资料316px与正文600px不足时应使用抽屉')
  const baseRules = css.slice(0, drawerBreakpoint)
  assert.ok(baseRules.includes('.pp-directory-toggle { display: inline-flex; }'), '目录开关必须在所有窗口宽度下可见')
  assert.match(baseRules, /\.pp-body:not\(\.directory-open\) > \.pp-tree,\s*\.pp-body:not\(\.auxiliary-open\) > \.pp-side \{ display: none; \}/, '面板关闭状态不能只在小窗口生效')
  const viewportRules = css.slice(css.indexOf('@media (max-width: 1360px)', drawerBreakpoint))
  assert.equal(/\.pp-(?:body|directory-toggle)/.test(viewportRules), false, '整窗断点不能覆盖论文工作区的面板状态')
})
