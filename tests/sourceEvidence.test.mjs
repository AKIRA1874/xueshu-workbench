import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { register } from './helpers/ts-loader.mjs'
register()
const { default: PaperMaterials } = await import('../src/renderer/src/PaperMaterials.tsx')
const { linkNumbersToSources } = await import('../src/shared/paperText.ts')

const source = { key: 'source', label: '隔离资料', text: '样本312家，系数0.73，比例12%。', excerpt: '样本312家。', canOpen: false }
const panel = (content, sources = [source]) => renderToStaticMarkup(React.createElement(PaperMaterials, { content, sources, onOpenSource() {}, onLocate() {} }))
const pending = html => html.slice(html.indexOf('待核实'))

test('B05 来源证据：带引用标记仍缺少完整数值来源的陈述必须待核实', () => {
  const html = pending(panel('样本42人，r=0.14，p<0.01[@fixture]。'))
  assert.match(html, />42人<\/button>/)
  assert.match(html, />0\.14<\/button>/)
  assert.match(html, />0\.01<\/button>/)
  assert.equal((html.match(/没有同值来源/g) ?? []).length, 3)
})

test('B05 来源证据：非统计数字缺少资料也要待核实，已匹配且有引用的不重复报告', () => {
  const html = pending(panel('样本312家，r=0.73，比例12%[@fixture]。档案编号728[@fixture]。'))
  assert.match(html, />728<\/button>/)
  assert.doesNotMatch(html, />312家<\/button>|>0\.73<\/button>|>12%<\/button>/)
})

test('B05 来源证据：缺引用统计与缺数值来源只计一次，重复出现分别定位', () => {
  const html = pending(panel('样本42人。对照样本42人。'))
  assert.equal((html.match(/>42人<\/button>/g) ?? []).length, 2)
})

test('B05 来源证据：完整匹配拒绝子串、单位、符号与科学计数法混淆', () => {
  for (const [body, text] of [['312家', '1312家'], ['0.14', '10.14'], ['12%', '12人'], ['0.73', '-0.73'], ['1.2', '1.2e-3']]) {
    assert.deepEqual(linkNumbersToSources(`记录${body}。`, [{ text }])[0].candidates, [])
  }
  assert.deepEqual(linkNumbersToSources('样本312家。', [source, { ...source }])[0].candidates, [0, 1])
})

test('B05 测试隔离：当前全部 legacy 与密钥状态来源均屏蔽，默认工作区及注册表不落真实主机', async (t) => {
  const { app } = await import('electron')
  const paths = await import('../src/main/paths.ts')
  const { ensureDataDir, saveConfig, DEFAULT_CONFIG, configPath } = await import('../src/main/config.ts')
  const ownRoot = app.getPath('temp')
  const dataRoot = paths.dataRoot()
  const inside = (file, root) => {
    const rel = path.relative(root, path.resolve(String(file)))
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  }
  assert.ok(inside(ownRoot, await fs.realpath(os.tmpdir())))
  assert.ok(inside(dataRoot, await fs.realpath(os.tmpdir())))
  for (const file of [paths.installRoot(), path.dirname(path.dirname(paths.installRoot())), app.getPath('home'), app.getPath('appData'), paths.defaultWorkspaceRoot(), DEFAULT_CONFIG.workspace.defaultRoot]) {
    assert.ok(inside(file, ownRoot), '安装祖父目录、应用目录及默认工作区必须留在新建隔离根')
  }
  // 直接从当前生产源码提取路径函数，避免复制一份旧路径清单而假通过。
  const functionCode = async (file, name) => {
    const text = await fs.readFile(new URL(`../src/main/${file}.ts`, import.meta.url), 'utf8')
    const ast = ts.createSourceFile(`${file}.ts`, text, ts.ScriptTarget.Latest, true)
    const node = ast.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === name)
    assert.ok(node, `路径函数不存在：${name}`)
    return ts.transpileModule(node.getText(ast), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
  }
  const legacyInstall = path.join(ownRoot, 'legacy-install')
  const context = { path, app, installRoot: paths.installRoot, process: { env: { XUESHU_LEGACY_INSTALL_ROOT: legacyInstall } } }
  const legacy = [...new Set(vm.runInNewContext(`${await functionCode('config', 'legacyDataDirs')}\nlegacyDataDirs()`, context))]
  assert.ok(legacy.includes(path.join(legacyInstall, 'data')))
  const cryptoProbes = []
  vm.runInNewContext(`${await functionCode('paths', 'adoptLegacyCryptoState')}\nadoptLegacyCryptoState(cacheBase)`, {
    ...context, APP_DIR: '黑猫', cacheBase: paths.cacheRoot(), existsSync: (file) => { cryptoProbes.push(file); return false }, exports: {}
  })
  for (const file of [...legacy, ...cryptoProbes]) assert.ok(inside(file, ownRoot) || inside(file, dataRoot), '所有当前迁移/密钥候选都必须隔离')
  const markerDir = path.join(dataRoot, '.legacy-merged')
  for (const root of legacy) {
    assert.equal(await fs.readFile(path.join(markerDir, createHash('sha1').update(root).digest('hex')), 'utf8'), 'heimao-test: legacy disabled\n')
    await fs.mkdir(path.join(root, 'sessions'), { recursive: true })
    await fs.writeFile(path.join(root, 'sessions', 'must-not-import.json'), '{"testOnly":true}', { flag: 'wx' })
    await fs.writeFile(path.join(root, 'config.json'), '{"providers":[]}', { flag: 'wx' })
  }
  const blockedReads = []
  for (const method of ['readFile', 'readdir', 'copyFile']) {
    const original = fs[method]
    t.mock.method(fs, method, async (file, ...args) => {
      if (legacy.some((root) => inside(file, root))) {
        blockedReads.push({ method, file: String(file) })
        throw new Error('测试禁止读取已屏蔽的 legacy 夹具')
      }
      return original(file, ...args)
    })
  }
  await ensureDataDir()
  await assert.rejects(fs.access(path.join(dataRoot, 'sessions', 'must-not-import.json')), { code: 'ENOENT' })
  assert.deepEqual(blockedReads, [], '不能先尝试读取再依赖catch跳过')
  const ref = { providerId: 'b05-isolated', modelId: 'fixture' }
  await saveConfig({ providers: [{ id: ref.providerId, name: 'fixture', baseUrl: 'http://127.0.0.1:9', apiFormat: 'openai', apiKey: 'fixture-only-not-real', enabled: true, models: [{ id: ref.modelId, kind: 'chat', enabled: true }] }], activeModel: ref }, DEFAULT_CONFIG)
  const stored = JSON.parse(await fs.readFile(configPath(), 'utf8'))
  assert.match(stored.providers[0].apiKey, /^enc:/, '机器注册表访问被测试桩拒绝，应只走隔离 safeStorage')
  assert.deepEqual(blockedReads, [])
})
