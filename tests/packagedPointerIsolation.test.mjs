import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { assertOfflineConfig, assertOfflineConfigEvidence, captureOfflineConfig, createDisabledMcpServers, observeIsolation, prepareIsolation, quoteWindowsArg, readSelftests, startOwnedProcess } from '../scripts/verify-packaged-pointer-isolation.mjs'
import { register } from './helpers/ts-loader.mjs'
register()
const { withPresetMcpServers } = await import('../src/pi/mcpPresets.ts')
const { McpManager } = await import('../src/pi/mcp.ts')

const windows = { skip: process.platform !== 'win32' }
const faux = { ok: true, text: 'offline fixture' }
const high = { ok: true, backend: 'pi-session-manager', sdkVersion: '1.7.0', requests: 6, toolExecutions: 1, realModelRequests: 0 }
const logText = (data, version = '0.9.38', checks = {}) => [
  `[fixture] 路径：install=test-double data=${data} cache=isolated`,
  `[fixture] 启动 v${version} packaged=true root=test-double`,
  '[fixture] 主窗口已显示',
  `pi 自测：faux=${JSON.stringify(checks.faux ?? faux)} compat=${JSON.stringify(faux)} codemode=${JSON.stringify(faux)}`,
  ...(checks.legacy ? [] : [`pi 高层自测：${JSON.stringify(checks.high ?? high)}`]), ''
].join('\n')

async function fixture(t, scenario = {}) {
  const isolated = await prepareIsolation(process.execPath, path.join(path.dirname(process.execPath), 'fake-formal-appdata'))
  // Every test keeps its root, pointer and output, including negative cases.
  t.diagnostic(`retained process-double evidence: ${isolated.root}`)
  const pointer = path.join(isolated.root, 'formal-pointer-fixture.txt')
  await fs.writeFile(pointer, 'sentinel bytes: not a real user pointer\r\n')
  const stamp = new Date('2025-01-01T00:00:00.000Z')
  await fs.utimes(pointer, stamp, stamp)
  const program = { kind: 'test-double', version: scenario.legacy ? '0.9.37' : '0.9.38', expectsQuit: true }
  const harness = path.join(isolated.root, 'fixture-code')
  await fs.mkdir(harness)
  const script = path.join(harness, 'controlled-child.mjs')
  const text = logText(isolated.data, program.version, scenario)
  await fs.writeFile(script, `
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
const data = process.env.XUESHU_DATA_ROOT;
const scenario = ${JSON.stringify(scenario)};
if (scenario.noReady) { console.error("Failed to get 'appData' path: injected startup failure"); setInterval(()=>{},1000); }
else {
  fs.mkdirSync(path.join(data,'logs'),{recursive:true});
  fs.writeFileSync(path.join(data,'logs/main.log'),${JSON.stringify(text)});
  if (scenario.providers) { const f=path.join(data,'config.json'); const c=JSON.parse(fs.readFileSync(f)); c.providers=[{id:'injected-not-real'}]; fs.writeFileSync(f,JSON.stringify(c)); }
  if (scenario.mcp) { const f=path.join(data,'config.json'); const c=JSON.parse(fs.readFileSync(f));
    if(scenario.mcp==='missing') delete c.mcpServers.crossref;
    else c.mcpServers[scenario.mcp==='extra'?'extra':'crossref']={enabled:true};
    fs.writeFileSync(f,JSON.stringify(c)); }
  if (scenario.pointerBytes) fs.writeFileSync(${JSON.stringify(pointer)},'changed pointer fixture');
  if (scenario.pointerMtime) fs.utimesSync(${JSON.stringify(pointer)},new Date(),new Date());
  if (scenario.tree) {
    let code = 'const fs=require("node:fs");const f=process.argv[1];fs.writeFileSync(f,String(process.pid));setInterval(()=>fs.appendFileSync(f,"."),30)';
    if (scenario.treeExitAfterMs) code += ';setTimeout(()=>process.exit(0),' + scenario.treeExitAfterMs + ')';
    spawn(process.execPath,['-e',code,path.join(data,'grandchild-heartbeat')],{stdio:'ignore',detached:true});
  }
  if (scenario.hang) setInterval(()=>{},1000);
  else if (scenario.orphan) setTimeout(()=>process.exit(0),250);
  else setTimeout(()=>process.exit(scenario.exitCode??0),100);
}
`, { flag: 'wx' })
  return { ...isolated, pointer, program, exe: process.execPath, args: [script], timeoutMs: 3000 }
}

const parse = (data, checks = {}) => readSelftests(logText(data, '0.9.38', checks), { data, version: '0.9.38', requireHighLevel: true })

test('selftest validation rejects failed low-level checks, omitted high-level and false or incomplete SDK counters', () => {
  assert.equal(parse('isolated').highLevel.realModelRequests, 0)
  assert.throws(() => parse('isolated', { faux: { ok: false } }), /faux/)
  assert.throws(() => parse('isolated', { legacy: true }), /高层/)
  for (const field of ['ok', 'backend', 'sdkVersion', 'requests', 'toolExecutions', 'realModelRequests']) {
    assert.throws(() => parse('isolated', { high: { ...high, [field]: field === 'ok' ? false : 'invalid' } }))
  }
  const log = logText('right-data')
  assert.throws(() => readSelftests(log, { data: 'wrong-data', version: '0.9.38', requireHighLevel: true }), /数据根/)
  assert.throws(() => readSelftests(log, { data: 'right-data', version: '0.9.37', requireHighLevel: true }), /版本/)
  assert.throws(() => readSelftests(log.replace('[fixture] 主窗口已显示', ''), { data: 'right-data', version: '0.9.38', requireHighLevel: true }), /ready/)
})

test('Windows quoting preserves spaces, quotes and final backslashes', () => {
  assert.equal(quoteWindowsArg('a b'), '"a b"')
  assert.equal(quoteWindowsArg('a"b'), '"a\\"b"')
  assert.equal(quoteWindowsArg('a\\'), '"a\\\\"')
})

test('isolated profile creates conventional KnownFolders without inheriting credentials or live configuration', windows, async t => {
  const f = await fixture(t)
  for (const key of ['APPDATA', 'LOCALAPPDATA']) {
    assert.ok(f.env[key].startsWith(f.env.USERPROFILE + path.sep))
    assert.ok((await fs.stat(f.env[key])).isDirectory())
  }
  assert.equal(f.env.APPDATA, path.join(f.root, 'profile', 'AppData', 'Roaming'))
  assert.equal(f.env.LOCALAPPDATA, path.join(f.root, 'profile', 'AppData', 'Local'))
  for (const key of ['NODE_OPTIONS', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ELECTRON_RUN_AS_NODE']) assert.equal(Object.hasOwn(f.env, key), false)
  assert.ok(f.env.TEMP.startsWith(f.root + path.sep))
  const config = JSON.parse(await fs.readFile(path.join(f.data, 'config.json')))
  assert.deepEqual(config.providers, [])
  assert.deepEqual(Object.keys(config.mcpServers).sort(), ['crossref', 'arxiv', 'zotero', 'library', 'browser'].sort())
  assert.equal(Object.values(withPresetMcpServers(config.mcpServers, [f.cwd])).filter(server => server.enabled !== false).length, 0,
    'Actual production preset completion must not enable any MCP server')
  assert.equal(Object.values(withPresetMcpServers({}, [f.cwd])).filter(server => server.enabled !== false).length, 5,
    'An empty MCP map is an unsafe negative control, not disabled MCP')
  assert.deepEqual(assertOfflineConfig(config), { providers: 0, enabledMcpServers: 0 })
  for (const name of Object.keys(withPresetMcpServers({}, [f.cwd]))) {
    const missing = structuredClone(config)
    delete missing.mcpServers[name]
    const enabled = Object.entries(withPresetMcpServers(missing.mcpServers, [f.cwd]))
      .filter(([, server]) => server.enabled !== false).map(([name]) => name)
    assert.deepEqual(enabled, [name], `Production completion must expose the missing ${name} preset`)
    assert.throws(() => assertOfflineConfig(missing), new RegExp(`MCP ${name}`), 'Missing preset cannot pass shared offline validation')
  }
  assert.match(await fs.readFile(path.join(f.data, '.cache', 'runtime', 'Local State'), 'utf8'), /do-not-adopt-real-key-state/)
})

test('production preset completion and McpManager keep shared isolation config disabled and expose every missing-preset negative control', windows, async t => {
  const f = await fixture(t), config = JSON.parse(await fs.readFile(path.join(f.data, 'config.json'), 'utf8'))
  assert.deepEqual(config.mcpServers, createDisabledMcpServers(), 'Rollback and installation must share the same disabled entries')
  const names = Object.keys(withPresetMcpServers({}, [f.cwd])), reports = []
  assert.deepEqual(names.sort(), ['crossref', 'arxiv', 'zotero', 'library', 'browser'].sort())
  for (const missing of [null, ...names, 'all']) {
    const current = structuredClone(config.mcpServers)
    if (missing === 'all') for (const name of names) delete current[name]
    else if (missing) delete current[missing]
    const expected = missing === 'all' ? names : missing ? [missing] : [], attempts = []
    const manager = new McpManager(async name => { attempts.push(name); throw new Error('Local negative-control connector; no transport created') })
    const effective = withPresetMcpServers(current, [f.cwd])
    assert.deepEqual(await manager.ensure(effective), [])
    assert.deepEqual(attempts.sort(), expected, 'Only missing defaults may reach the injected connector')
    const statuses = manager.status()
    for (const status of statuses) assert.equal(status.state, expected.includes(status.name) ? 'error' : 'disabled')
    if (missing) assert.throws(() => assertOfflineConfig({ ...config, mcpServers: current }), /MCP/)
    else assert.deepEqual(assertOfflineConfig({ ...config, mcpServers: effective }), { providers: 0, enabledMcpServers: 0 })
    if (missing === 'all') assert.equal(Object.values(current).every(entry => entry.enabled === false), true, 'Reproduce the old vacuous-truth defect')
    reports.push({ missing, attempts, statuses, transport: 'injected local connector; no real MCP process or network' })
  }
  await fs.writeFile(path.join(f.root, 'mcp-preset-completion.json'), JSON.stringify(reports, null, 2) + '\n', { flag: 'wx' })
})

test('offline snapshot retains malformed and missing isolated configuration without claiming a pass', windows, async t => {
  const f = await fixture(t), configFile = path.join(f.data, 'config.json')
  await fs.writeFile(configFile, '{"providers":[],"mcpServers":')
  const malformed = await captureOfflineConfig(configFile, path.join(f.root, 'malformed.offline.json'))
  assert.equal(malformed.status, 'fail')
  assert.equal(malformed.configText, '{"providers":[],"mcpServers":')
  assert.equal(malformed.error.name, 'SyntaxError')
  assert.throws(() => assertOfflineConfigEvidence(malformed), /Invalid offline configuration/)
  const missing = await captureOfflineConfig(path.join(f.data, 'absent.json'), path.join(f.root, 'missing.offline.json'))
  assert.equal(missing.status, 'fail')
  assert.equal(missing.configText, undefined)
  assert.match(missing.error.message, /ENOENT/)
  for (const [name, expected] of [['malformed', malformed], ['missing', missing]]) {
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.root, `${name}.offline.json`), 'utf8')), expected)
  }
})

test('real process-double naturally exits and retains full success evidence plus pointer checkpoints', windows, async t => {
  const f = await fixture(t)
  const result = await observeIsolation(f)
  assert.equal(result.status, 'pass', JSON.stringify(result.errors))
  assert.equal(result.candidateAccepted, true)
  assert.equal(result.lifecycle, 'natural-exit')
  assert.equal(result.exit.exitCode, 0)
  assert.equal(result.exit.activeProcesses, 0)
  assert.equal(result.jobDrain.natural, true)
  assert.ok(result.jobDrain.elapsedSinceLaunchMs <= f.timeoutMs)
  assert.equal(result.stopReason, null)
  assert.equal(result.program.kind, 'test-double')
  assert.equal(result.realModelRequests, 0)
  assert.equal(result.enabledMcpServers, 0)
  for (const [checkpoint, name] of [['offlineBeforeLaunch', 'offline-before-launch'], ['offlineAfterRelease', 'offline-after-release']]) {
    const offline = result[checkpoint]
    assert.equal(offline?.status, 'pass', 'Offline evidence must include a validated configuration snapshot')
    assert.deepEqual(assertOfflineConfigEvidence(offline), { providers: 0, enabledMcpServers: 0 })
    assert.deepEqual(JSON.parse(offline.configText), JSON.parse(await fs.readFile(path.join(f.data, 'config.json'), 'utf8')))
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.root, `${name}.json`), 'utf8')), offline)
  }
  assert.ok(result.pointerChecks.every(c => c.bytesUnchanged && c.timestampUnchanged))
  assert.ok(result.observations.every(c => c.creationFileTime === result.process.creationFileTime))
  assert.equal(JSON.parse(await fs.readFile(path.join(f.root, 'result.json'))).status, 'pass')
  assert.equal(JSON.parse(await fs.readFile(path.join(f.root, 'supervisor.json'))).exitObservation.code, 0)
  await fs.access(path.join(f.root, 'stdout.log')); await fs.access(path.join(f.root, 'stderr.log'))
})

test('natural root exit waits for owned descendants to drain naturally within the original deadline', windows, async t => {
  const f = await fixture(t, { tree: true, orphan: true, treeExitAfterMs: 800 })
  const result = await observeIsolation(f)
  assert.equal(result.status, 'pass', JSON.stringify(result.errors))
  assert.equal(result.candidateAccepted, true)
  assert.equal(result.lifecycle, 'natural-exit')
  assert.equal(result.exit.exitCode, 0)
  assert.equal(result.rootExit.running, false)
  assert.ok(result.rootExit.activeProcesses > 0, 'Must exercise the interval after root exit and before Job drain')
  assert.equal(result.exit.activeProcesses, 0)
  assert.equal(result.jobDrain.natural, true)
  assert.ok(result.jobDrain.elapsedSinceLaunchMs <= f.timeoutMs)
  assert.equal(result.stopReason, null)
  assert.equal(result.cleanupBefore, undefined)
  assert.ok(result.pointerChecks.every(check => check.bytesUnchanged && check.timestampUnchanged))
})

test('ready and passing selftests never excuse a candidate hang; cleanup kills only owned tree and preserves unrelated identical executable', windows, async t => {
  const f = await fixture(t, { hang: true, tree: true })
  f.timeoutMs = 1500
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true })
  let unrelatedExit = false
  const closed = new Promise(resolve => unrelated.once('close', () => { unrelatedExit = true; resolve() }))
  try {
    const result = await observeIsolation(f)
    assert.equal(result.status, 'fail')
    assert.equal(result.candidateAccepted, false)
    assert.equal(result.lifecycle, 'selftests-complete-but-no-natural-exit')
    assert.equal(result.cleanupBefore.running, true)
    assert.ok(result.cleanupBefore.activeProcesses >= 2)
    assert.equal(result.cleanupAfter.activeProcesses, 0)
    assert.equal(result.stopReason, 'failure-cleanup')
    assert.equal(unrelatedExit, false)
    const heartbeat = path.join(f.data, 'grandchild-heartbeat')
    const before = await fs.readFile(heartbeat)
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.deepEqual(await fs.readFile(heartbeat), before, 'grandchild survived Job termination')
    assert.ok(result.pointerChecks.every(c => c.bytesUnchanged && c.timestampUnchanged))
  } finally { unrelated.kill(); await closed }
})

test('legacy continuous mode records ready evidence and controlled instance termination without granting candidate or high-level acceptance', windows, async t => {
  const f = await fixture(t, { legacy: true, hang: true, tree: true })
  const result = await observeIsolation({ ...f, mode: 'legacy-probe', legacyObservationMs: 250 })
  assert.equal(result.status, 'probe-complete', JSON.stringify(result.errors))
  assert.equal(result.candidateAccepted, false)
  assert.equal(result.lifecycle, 'harness-stopped-after-ready')
  assert.equal(result.quitExpectationMet, false)
  assert.equal(result.runningEvidence.running, true)
  assert.equal(result.exit.activeProcesses, 0)
  assert.equal(result.exit.exitCode, 125)
  assert.equal(result.highLevelStatus.startsWith('skip:'), true)
  assert.equal(result.realModelRequests, null)
  assert.ok(result.pointerChecks.some(c => c.stage === 'before-controlled-stop'))
  assert.ok(result.pointerChecks.some(c => c.stage === 'after-job-release'))
})

test('incomplete startup is failure even in legacy mode and retains stderr without invented ready evidence', windows, async t => {
  const f = await fixture(t, { legacy: true, noReady: true })
  const result = await observeIsolation({ ...f, mode: 'legacy-probe', timeoutMs: 500 })
  assert.equal(result.status, 'fail')
  assert.equal(result.lifecycle, 'startup-or-selftest-incomplete')
  assert.equal(result.runningEvidence, undefined)
  assert.equal(result.cleanupAfter.activeProcesses, 0)
  assert.match(await fs.readFile(path.join(f.root, 'stderr.log'), 'utf8'), /Failed to get 'appData' path/)
})

for (const [name, scenario] of Object.entries({
  'low-level failure': { faux: { ok: false } }, 'high-level failure': { high: { ...high, ok: false } },
  'MCP preset enabled': { mcp: 'enabled' }, 'MCP preset removed': { mcp: 'missing' }, 'extra MCP enabled': { mcp: 'extra' },
  'missing high-level': { legacy: true }, 'nonzero exit': { exitCode: 7 }, 'provider pollution': { providers: true },
  'pointer bytes mutation': { pointerBytes: true }, 'pointer timestamp mutation': { pointerMtime: true }
})) {
  test(`real process-double rejects ${name} and keeps failure artifacts`, windows, async t => {
    const f = await fixture(t, scenario)
    const result = await observeIsolation(f)
    assert.equal(result.status, 'fail')
    assert.equal(result.candidateAccepted, false)
    assert.ok(result.errors.length > 0)
    assert.equal(JSON.parse(await fs.readFile(path.join(f.root, 'result.json'))).status, 'fail')
    assert.ok(result.pointerChecks.some(c => c.stage === 'after-job-release'))
    assert.deepEqual(assertOfflineConfigEvidence(result.offlineBeforeLaunch), { providers: 0, enabledMcpServers: 0 })
    if (scenario.mcp || scenario.providers) {
      assert.equal(result.offlineAfterRelease.status, 'fail')
      assert.deepEqual(JSON.parse(result.offlineAfterRelease.configText), JSON.parse(await fs.readFile(path.join(f.data, 'config.json'), 'utf8')))
      assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.root, 'offline-after-release.json'), 'utf8')), result.offlineAfterRelease)
      assert.throws(() => assertOfflineConfigEvidence(result.offlineAfterRelease), /Invalid offline configuration/)
    }
  })
}

test('missing or enabled MCP presets and providers are refused before any process launch', windows, async t => {
  for (const pollution of ['empty MCP', 'enabled MCP', 'providers']) {
    const f = await fixture(t), file = path.join(f.data, 'config.json'), config = JSON.parse(await fs.readFile(file, 'utf8'))
    if (pollution === 'empty MCP') config.mcpServers = {}
    else if (pollution === 'enabled MCP') config.mcpServers.browser.enabled = true
    else config.providers = [{ id: 'injected-not-real' }]
    await fs.writeFile(file, JSON.stringify(config))
    const result = await observeIsolation(f)
    assert.equal(result.status, 'fail')
    assert.equal(result.process, undefined, `${pollution} must fail before launch`)
    assert.equal(result.offlineBeforeLaunch.status, 'fail')
    assert.equal(result.offlineAfterRelease.status, 'fail')
    for (const [checkpoint, name] of [['offlineBeforeLaunch', 'offline-before-launch'], ['offlineAfterRelease', 'offline-after-release']]) {
      assert.deepEqual(JSON.parse(result[checkpoint].configText), config)
      assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.root, `${name}.json`), 'utf8')), result[checkpoint])
    }
    assert.match(result.errors.join(' '), /MCP|providers/)
    await assert.rejects(fs.access(path.join(f.data, 'logs/main.log')), { code: 'ENOENT' })
  }
})

test('natural root exit with surviving owned descendants fails candidate and drains the owned Job', windows, async t => {
  const f = await fixture(t, { tree: true, orphan: true })
  const result = await observeIsolation(f)
  assert.equal(result.lifecycle, 'natural-exit')
  assert.equal(result.status, 'fail')
  assert.equal(result.cleanupBefore.running, false)
  assert.ok(result.cleanupBefore.activeProcesses >= 1)
  assert.equal(result.cleanupAfter.activeProcesses, 0)
  assert.equal(result.jobDrain, undefined)
  assert.equal(result.stopReason, 'failure-cleanup')
  assert.match(result.errors.join(' '), /Job.*原期限.*排空/)
})

test('argument round trip uses actual process handles and Job disposal closes a still-running tree', windows, async t => {
  const f = await fixture(t)
  const output = path.join(f.root, 'arguments.json')
  const args = ['中文 path', 'embedded"quote', 'trailing\\', '']
  const owned = await startOwnedProcess({ ...f, args: ['-e', 'require("node:fs").writeFileSync(process.argv[1],JSON.stringify(process.argv.slice(2)));setInterval(()=>{},1000)', output, ...args] })
  assert.equal(owned.initial.running, true)
  try {
    for (let n = 0; n < 50; n++) {
      if (await fs.stat(output).then(() => true, () => false)) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.deepEqual(JSON.parse(await fs.readFile(output)), args)
    const observation = await owned.observe()
    assert.equal(observation.creationFileTime, owned.initial.creationFileTime)
  } finally { await owned.dispose() }
  // Read-only PID lookup checks no matching creation identity survived disposal.
  const probe = spawn(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command',
    `$p=Get-Process -Id ${owned.initial.pid} -ErrorAction SilentlyContinue; if($p -and $p.StartTime.ToUniversalTime().ToFileTimeUtc().ToString() -eq '${owned.initial.creationFileTime}') { exit 1 }; exit 0`], { windowsHide: true, stdio: 'ignore' })
  assert.equal(await new Promise(resolve => probe.once('close', resolve)), 0)
})

test('native launch failure retains supervisor and pointer evidence without creating an unowned process', windows, async t => {
  const f = await fixture(t)
  const result = await observeIsolation({ ...f, exe: path.join(f.root, 'does-not-exist.exe') })
  assert.equal(result.status, 'fail')
  assert.equal(result.process, undefined)
  assert.ok(result.errors.length > 0)
  assert.ok(result.pointerChecks.some(c => c.stage === 'after-job-release'))
  assert.equal(JSON.parse(await fs.readFile(path.join(f.root, 'supervisor.json'))).exitObservation.code, 1)
  assert.ok((await fs.readFile(path.join(f.root, 'supervisor.stderr.log'))).length > 0)
})

test('pointer pollution in a running legacy probe rejects before controlled stop and still checks after cleanup', windows, async t => {
  const f = await fixture(t, { legacy: true, hang: true, pointerBytes: true })
  const result = await observeIsolation({ ...f, mode: 'legacy-probe', legacyObservationMs: 100 })
  assert.equal(result.status, 'fail')
  assert.equal(result.stopReason, 'failure-cleanup')
  assert.equal(result.cleanupAfter.activeProcesses, 0)
  assert.equal(result.pointerChecks.find(c => c.stage === 'before-controlled-stop').bytesUnchanged, false)
  assert.equal(result.pointerChecks.find(c => c.stage === 'after-job-release').bytesUnchanged, false)
})

test('legacy mode still requires advertised high-level SDK checks and cannot turn deadline expiry into probe success', windows, async t => {
  const advertised = await fixture(t, { legacy: true })
  advertised.program.hasHighLevel = true
  const missing = await observeIsolation({ ...advertised, mode: 'legacy-probe' })
  assert.equal(missing.status, 'fail')
  assert.match(missing.errors.join(' '), /高层/)
  const delayed = await fixture(t, { legacy: true, hang: true })
  const expired = await observeIsolation({ ...delayed, mode: 'legacy-probe', timeoutMs: 250, legacyObservationMs: 500 })
  assert.equal(expired.status, 'fail')
  assert.equal(expired.stopReason, 'failure-cleanup')
  assert.equal(expired.cleanupAfter.activeProcesses, 0)
})

test('extended deadlines and ambiguous legacy versions are refused before launch', async () => {
  await assert.rejects(observeIsolation({ timeoutMs: 60001 }), /60 秒/)
  await assert.rejects(observeIsolation({ mode: 'legacy-probe', program: { version: '0.9.38' } }), /0.9.37/)
})
