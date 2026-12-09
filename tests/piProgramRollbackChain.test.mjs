import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRollbackPhases, launchRollbackProgram, runRollbackProgramChain, verifyReturnedState, verifyReturnedExport, acceptRollbackEvidence } from '../scripts/pi-program-rollback-history.mjs'
import { assertOfflineConfigEvidence, createDisabledMcpServers } from '../scripts/verify-packaged-pointer-isolation.mjs'
import { createIsolatedLaunchEnv } from '../scripts/isolated-launch-env.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const clone = value => structuredClone(value)
const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const file = (name, text = name) => ({ path: name, size: Buffer.byteLength(text), sha256: sha(text), mtimeMs: 1000 })
function state() {
  const tasks = ['paused', 'running', 'plan'].map(name => ({ id: `m24-${name}`, status: name === 'plan' ? 'plan' : 'paused',
    usage: { input: 17, output: 5, cacheRead: 3, cacheWrite: 2, cost: 0.125 },
    budget: { requests: 2, input: 17, output: 5, cacheRead: 3, cacheWrite: 2, estimatedTokens: 27 },
    steps: [{ status: 'pending', tool: 'write_file' }] }))
  return { sessions: [file('fixture.json')], sdkFiles: [file('session.jsonl'), file('manifest.json'), file('legacy.original.json')],
    attachments: [file('reference.pdf'), file('reference.png')], workspaceFiles: [file('fixture/reference.pdf')],
    taskFiles: tasks.flatMap(task => [file(`${task.id}.json`), file(`${task.id}.events.jsonl`)]),
    ledgerFiles: [file('costs.jsonl'), file('requests/12345678-1234-1234-1234-123456789abc.json')], tasks,
    taskEvents: Object.fromEntries(tasks.map(task => [task.id, [{ type: 'created', seq: 1 }]])),
    hostAnnotations: { unknownHost: { version: 73 }, unknownUi: [{ vendor: ['retain', 73] }], attachments: [{ path: 'fixture/reference.pdf' }] },
    unknownSdkRecords: [{ type: 'custom', customType: 'm24.future-record.v73', data: { retain: true } }] }
}
const verification = before => ({ ...verifyReturnedState(before, clone(before)), originalBytesPreserved: true,
  activeAndInactiveHistoryPreserved: true, completeReadableExportUnchanged: true, completeReadableExportPreserved: true })
function evidence() {
  const before = state(), hash = sha('candidate')
  const result = { schemaVersion: 2, data: 'isolated-data', coverage: 'candidate-old-candidate', completeChain: true,
    status: 'pass-with-editing-unsupported', version: { package: '0.9.37' },
    compatibility: { status: 'unsupported', code: 'OLD_PROGRAM_PI_EDIT_UNSUPPORTED' },
    upgrade: { packageVersion: '0.9.38', asarSha256: hash, exeSha256: hash }, phases: {},
    checks: Object.fromEntries(['formalPointerBytesUnchanged', 'formalPointerHashAndMtimeUnchanged', 'formalProgramHashAndMtimeUnchanged', 'copiedProgramHashAndMtimeUnchanged',
      'candidateSourceHashAndMtimeUnchanged', 'candidateCopiedHashAndMtimeUnchanged'].map(name => [name, true])) }
  for (const [index, name] of ['upgrade', 'rollback', 'returnCandidate'].entries()) {
    const process = { pid: 100 + index, creationFileTime: '134000000000000000' }
    const observation = { ...process, running: false, exitCode: 0, activeProcesses: 0, lifetimeMs: 100 }
    result.phases[name] = { status: 'pass', startedAt: new Date(1000 + index * 2000).toISOString(), finishedAt: new Date(2000 + index * 2000).toISOString(),
      exit: { code: 0, signal: null, timedOut: false, error: null, pid: process.pid, ownership: 'windows-job', timeoutMs: 60000,
        process, rootExit: observation, exit: observation, jobDrain: { natural: true, elapsedSinceLaunchMs: 110 } },
      data: result.data, programVersion: name === 'rollback' ? '0.9.37' : '0.9.38',
      install: name === 'rollback' ? 'old-copy' : 'candidate-copy', asarSha256: hash, exeSha256: hash,
      formalPointerUnchanged: true, selftests: { faux: { ok: true }, compat: { ok: true }, codemode: { ok: true } },
      highLevel: { ok: true, realModelRequests: 0 }, realModelRequests: 0, outboundProxyAttempts: 0, tasksNotReplayed: true }
    for (const [checkpoint, offset] of [['offlineBeforeLaunch', 100], ['offlineAfterRelease', 900]]) {
      const config = disabledMcpConfig(), configText = JSON.stringify(config)
      result.phases[name].exit[checkpoint] = { schemaVersion: 1, status: 'pass', configFile: path.resolve(result.data, 'config.json'),
        capturedAt: new Date(1000 + index * 2000 + offset).toISOString(), configText, bytes: Buffer.byteLength(configText), sha256: sha(configText),
        providers: 0, enabledMcpServers: 0, effectiveMcpEnabled: Object.fromEntries(Object.keys(config.mcpServers).map(name => [name, false])) }
    }
  }
  Object.assign(result.phases.returnCandidate, { before, after: clone(before), checks: verification(before) })
  return result
}
async function child(args, options = {}) {
  return new Promise((resolve, reject) => {
    const processChild = spawn(process.execPath, args, { cwd: project, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...options })
    const stdout = [], stderr = []
    processChild.stdout.on('data', data => stdout.push(data))
    processChild.stderr.on('data', data => stderr.push(data))
    processChild.once('error', reject)
    processChild.once('close', (code, signal) => resolve({ code, signal, pid: processChild.pid, timedOut: false,
      stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() }))
  })
}

test('three real local Node children run sequentially on one isolated fixture through the production chain sequencer', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-program-chain-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }))
  const orderFile = path.join(root, 'order.jsonl'), protectedFile = path.join(root, 'fixture.bin')
  await fs.writeFile(protectedFile, 'historical state')
  const phases = createRollbackPhases(true)
  const operation = name => async () => {
    const exit = await child(['--input-type=module', '-e',
      'import { promises as fs } from "node:fs"; const [log, data, phase] = process.argv.slice(1); if (await fs.readFile(data,"utf8") !== "historical state") process.exit(3); await fs.appendFile(log, JSON.stringify({phase,pid:process.pid})+"\\n")',
      orderFile, protectedFile, name])
    assert.equal(exit.code, 0, exit.stderr)
    return { exit }
  }
  const result = await runRollbackProgramChain({ hasCandidate: true, phases,
    upgrade: operation('upgrade'), rollback: operation('rollback'), returnCandidate: operation('returnCandidate') })
  assert.equal(result.completeChain, true)
  const rows = (await fs.readFile(orderFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(rows.map(row => row.phase), ['upgrade', 'rollback', 'returnCandidate'])
  assert.equal(new Set(rows.map(row => row.pid)).size, 3)
  assert.deepEqual(Object.values(phases).map(phase => phase.status), ['pass', 'pass', 'pass'])
})

test('rollback launcher drains each real owned descendant before the next of three phases starts', { skip: process.platform !== 'win32' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-rollback-owned-chain-'))
  t.diagnostic(`retained owned chain evidence: ${root}`)
  const order = path.join(root, 'order.jsonl'), phases = createRollbackPhases(true)
  const names = ['upgrade', 'rollback', 'returnCandidate']
  const operation = name => async () => {
    const descendant = `const fs=require('node:fs'); const [file,phase]=process.argv.slice(1); setTimeout(()=>fs.appendFileSync(file,JSON.stringify({phase,event:'drained',pid:process.pid})+'\\n'),600)`
    const source = `const fs=require('node:fs');const {spawn}=require('node:child_process');const [file,phase]=process.argv.slice(1);
      fs.appendFileSync(file,JSON.stringify({phase,event:'start',pid:process.pid})+'\\n');console.log(JSON.stringify({pid:process.pid}));
      spawn(process.execPath,['-e',${JSON.stringify(descendant)},file,phase],{detached:true,stdio:'ignore'}).unref();`
    const exit = await launchRollbackProgram({ exe: process.execPath, args: ['-e', source, order, name], env: process.env, root, prefix: name, timeoutMs: 5000 })
    assert.equal(exit.rootExit.running, false)
    assert.ok(exit.observations.some(row => !row.running && row.activeProcesses > 0), 'Must observe an exited root with a live descendant')
    assert.equal(exit.exit.activeProcesses, 0)
    assert.equal(exit.jobDrain.natural, true)
    assert.equal(exit.stopReason, undefined)
    assert.equal(JSON.parse(await fs.readFile(path.join(root, `${name}.stdout.log`), 'utf8')).pid, exit.pid)
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, `${name}.exit.json`), 'utf8')), exit)
    return { exit }
  }
  await runRollbackProgramChain({ hasCandidate: true, phases, ...Object.fromEntries(names.map(name => [name, operation(name)])) })
  const rows = (await fs.readFile(order, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(rows.map(({ phase, event }) => [phase, event]), names.flatMap(name => [[name, 'start'], [name, 'drained']]))
  assert.equal(new Set(names.map(name => phases[name].exit.pid)).size, 3)
  assert.deepEqual(Object.values(phases).map(phase => phase.status), ['pass', 'pass', 'pass'])
})

for (const failed of ['upgrade', 'rollback', 'returnCandidate']) test(`owned rollback ${failed} timeout retains failed evidence and never starts a later phase`, { skip: process.platform !== 'win32' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-rollback-owned-failure-'))
  t.diagnostic(`retained owned failure evidence: ${root}`)
  // Only this separate test driver replaces the monotonic deadline clock. The
  // real supervisor/Job, process identity, exit capture and cleanup stay intact.
  // Startup scheduling cannot consume a 500ms window before stdout is written:
  // expire the unchanged launcher deadline only after this child's ready latch.
  const marker = sha(`${root}:${failed}`)
  const driver = await child(['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';
    import { readFileSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    import { performance as wallClock } from 'node:perf_hooks';
    const [root, failed, marker, historyUrl, isolationUrl, envUrl] = process.argv.slice(1);
    const readyFile = path.join(root, 'ready.json'), clockFile = path.join(root, 'deadline-injection.json');
    const timeoutMs = 60000;
    let waitingSince, ready, injected = false;
    const clock = { now() {
      if (waitingSince === undefined) { waitingSince = wallClock.now(); return 0; }
      if (!ready) {
        try { ready = JSON.parse(readFileSync(readyFile, 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      if (!ready) {
        assert.ok(wallClock.now() - waitingSince < 10000, 'Fixture did not reach ready; no timeout pass may be claimed');
        return 0;
      }
      assert.equal(ready.marker, marker);
      assert.match(readFileSync(path.join(root, failed + '.owned', 'stdout.log'), 'utf8'), /failure evidence/);
      if (!injected) {
        injected = true;
        writeFileSync(clockFile, JSON.stringify({ kind: 'test-clock fault injection after real child ready',
          ready, timeoutMs, injectedElapsedMs: timeoutMs + 1, readyWaitMs: wallClock.now() - waitingSince }), { flag: 'wx' });
      }
      return timeoutMs + 1;
    } };
    globalThis.__rollbackDeadlineClock = clock;
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === 'node:perf_hooks' && context.parentURL === isolationUrl)
          return { url: 'rollback-test-clock:ready', shortCircuit: true };
        return next(specifier, context);
      },
      load(url, context, next) {
        if (url === 'rollback-test-clock:ready') return { format: 'module', shortCircuit: true,
          source: 'export const performance = globalThis.__rollbackDeadlineClock' };
        return next(url, context);
      }
    });
    const { createRollbackPhases, runRollbackProgramChain, launchRollbackProgram } = await import(historyUrl);
    const { createIsolatedLaunchEnv } = await import(envUrl);
    const profile = path.join(root, 'profile');
    const env = createIsolatedLaunchEnv({ data: path.join(root, 'data'), profile,
      appData: path.join(profile, 'AppData', 'Roaming'), localAppData: path.join(profile, 'AppData', 'Local') });
    const phases = createRollbackPhases(true), calls = [];
    const operations = Object.fromEntries(['upgrade', 'rollback', 'returnCandidate'].map(name => [name, async () => {
      calls.push(name);
      if (name !== failed) return { exit: { code: 0 } };
      const source = 'const fs=require("node:fs"),startedAt=Date.now();setTimeout(()=>{fs.writeSync(1,"failure evidence"+String.fromCharCode(10));const ready=process.argv[1];fs.writeFileSync(ready+".tmp",JSON.stringify({marker:process.argv[2],pid:process.pid,startupDelayMs:Date.now()-startedAt}),{flag:"wx"});fs.renameSync(ready+".tmp",ready);setInterval(()=>{},1000)},750)';
      return { exit: await launchRollbackProgram({ exe: process.execPath, args: ['-e', source, readyFile, marker],
        env, root, prefix: name, timeoutMs }) };
    }]));
    await assert.rejects(runRollbackProgramChain({ hasCandidate: true, phases, ...operations }));
    assert.equal(injected, true, 'Timeout must be injected after ready, never accepted from startup expiry');
    writeFileSync(path.join(root, 'chain.json'), JSON.stringify({ phases, calls }), { flag: 'wx' });
  `, root, failed, marker,
  pathToFileURL(path.join(project, 'scripts/pi-program-rollback-history.mjs')).href,
  pathToFileURL(path.join(project, 'scripts/verify-packaged-pointer-isolation.mjs')).href,
  pathToFileURL(path.join(project, 'scripts/isolated-launch-env.mjs')).href])
  assert.equal(driver.code, 0, `${driver.stdout}\n${driver.stderr}`)
  const { phases, calls } = JSON.parse(await fs.readFile(path.join(root, 'chain.json'), 'utf8'))
  assert.equal(phases[failed].status, 'fail')
  const names = ['upgrade', 'rollback', 'returnCandidate']
  assert.deepEqual(calls, names.slice(0, names.indexOf(failed) + 1))
  for (const name of names.slice(names.indexOf(failed) + 1)) assert.equal(phases[name].status, 'skip')
  const exit = JSON.parse(await fs.readFile(path.join(root, `${failed}.exit.json`), 'utf8'))
  const injection = JSON.parse(await fs.readFile(path.join(root, 'deadline-injection.json'), 'utf8'))
  assert.equal(injection.ready.marker, marker)
  assert.equal(injection.ready.pid, exit.pid)
  assert.ok(injection.ready.startupDelayMs >= 500, 'Exercise readiness after the former startup deadline')
  assert.ok(injection.injectedElapsedMs > exit.timeoutMs)
  assert.equal(exit.timedOut, true)
  assert.equal(exit.cleanupAfter.activeProcesses, 0)
  assert.equal(exit.jobDrain, undefined)
  assert.match(await fs.readFile(path.join(root, `${failed}.stdout.log`), 'utf8'), /failure evidence/)
})

const disabledMcpConfig = () => ({ providers: [], mcpServers: createDisabledMcpServers() })
const isolatedProcessEnv = root => {
  const profile = path.join(root, 'profile')
  return createIsolatedLaunchEnv({ data: path.join(root, 'data'), profile,
    appData: path.join(profile, 'AppData', 'Roaming'), localAppData: path.join(profile, 'AppData', 'Local') })
}

test('rollback launcher preserves duplicate proxy aliases through the real Windows supervisor', { skip: process.platform !== 'win32' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-rollback-proxy-alias-'))
  t.diagnostic(`retained proxy alias evidence: ${root}`)
  const configFile = path.join(root, 'config.json'), env = isolatedProcessEnv(root)
  await fs.writeFile(configFile, JSON.stringify(disabledMcpConfig()))
  const expected = { HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9', NO_PROXY: '' }
  for (const [name, value] of Object.entries(expected)) Object.assign(env, { [name]: value, [name.toLowerCase()]: value })
  env.Path = env.PATH
  const input = clone(env)
  const exit = await launchRollbackProgram({ exe: process.execPath, args: ['-e', `
    const assert = require('node:assert/strict'), expected = JSON.parse(process.argv[1]);
    for (const [name, value] of Object.entries(expected)) {
      assert.equal(process.env[name], value); assert.equal(process.env[name.toLowerCase()], value);
      assert.equal(Object.keys(process.env).filter(key => key.toUpperCase() === name).length, 1);
    }
    assert.equal(process.env.PATH, process.env.Path);
    for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE']) assert.equal(process.env[key], undefined);
    console.log(JSON.stringify({ pid: process.pid, proxies: expected }));`, JSON.stringify(expected)],
    env, root, prefix: 'aliases', configFile, timeoutMs: 5000 })
  assert.equal(exit.code, 0)
  assert.equal(exit.rootExit.exitCode, 0)
  assert.equal(exit.jobDrain.natural, true)
  assert.equal(exit.exit.activeProcesses, 0)
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'aliases.stdout.log'), 'utf8')), { pid: exit.pid, proxies: expected })
  const passed = JSON.parse(await fs.readFile(path.join(root, 'aliases.owned', 'harness', 'launch.json'), 'utf8')).env
  const names = Object.keys(passed).map(name => name.toUpperCase())
  assert.equal(new Set(names).size, names.length, 'Supervisor JSON must not contain case-insensitive duplicate keys')
  for (const [name, value] of Object.entries(expected)) assert.equal(passed[name], value)
  assert.deepEqual(env, input, 'Normalizing a launch must not mutate the caller environment')
  for (const checkpoint of ['offlineBeforeLaunch', 'offlineAfterRelease']) assertOfflineConfigEvidence(exit[checkpoint])
})

test('rollback launcher rejects conflicting Windows aliases before launch and keeps the cause in failed phase evidence', { skip: process.platform !== 'win32' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-rollback-proxy-conflict-'))
  t.diagnostic(`retained conflicting environment evidence: ${root}`)
  const configFile = path.join(root, 'config.json'), marker = path.join(root, 'unexpected-launch')
  await fs.writeFile(configFile, JSON.stringify(disabledMcpConfig()))
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'XUESHU_DATA_ROOT']) {
    const phases = createRollbackPhases(true), env = isolatedProcessEnv(root)
    // Neither value may appear in diagnostics, including an assertion's diff.
    Object.assign(env, { [name]: 'synthetic-private-value-one', [name.toLowerCase()]: 'synthetic-private-value-two' })
    await assert.rejects(runRollbackProgramChain({ hasCandidate: true, phases,
      upgrade: async () => ({ exit: await launchRollbackProgram({ exe: process.execPath,
        args: ['-e', 'require("node:fs").writeFileSync(process.argv[1],"unexpected")', marker],
        env, root, prefix: name, configFile, timeoutMs: 5000 }) }),
      rollback: () => assert.fail('Old program launched after environment rejection'),
      returnCandidate: () => assert.fail('Returned candidate launched after environment rejection') }), /Conflicting case-insensitive Windows environment keys/)
    const failed = JSON.parse(await fs.readFile(path.join(root, `${name}.exit.json`), 'utf8'))
    assert.equal(failed.pid, null)
    assert.equal(failed.code, null)
    assert.match(failed.error.message, new RegExp(`${name}.*${name.toLowerCase()}`))
    assert.ok(phases.upgrade.error.message.includes(failed.error.message), 'Do not hide a startup cause behind null !== 0')
    assert.doesNotMatch(failed.error.message + phases.upgrade.error.message, /synthetic-private-value/)
    assert.deepEqual(Object.values(phases).map(phase => phase.status), ['fail', 'skip', 'skip'])
    assert.equal(failed.jobDrain, undefined)
    assert.equal(failed.cleanupBefore, undefined)
    await assert.rejects(fs.access(marker), { code: 'ENOENT' })
    await assert.rejects(fs.access(path.join(root, `${name}.owned`, 'harness', 'launch.json')), { code: 'ENOENT' })
    for (const checkpoint of ['offlineBeforeLaunch', 'offlineAfterRelease']) assertOfflineConfigEvidence(failed[checkpoint])
  }
})

test('rollback launcher refuses every missing default MCP, enabled extra MCP and providers before process creation', { skip: process.platform !== 'win32' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-rollback-offline-before-'))
  t.diagnostic(`retained rollback offline evidence: ${root}`)
  const configFile = path.join(root, 'config.json'), marker = path.join(root, 'launched')
  const invalid = [
    ...['crossref', 'arxiv', 'zotero', 'library', 'browser'].map(name => [name, config => { delete config.mcpServers[name] }]),
    ['empty', config => { config.mcpServers = {} }],
    ['enabled', config => { config.mcpServers.browser.enabled = true }],
    ['extra', config => { config.mcpServers.extra = { enabled: true } }],
    ['providers', config => { config.providers = [{ id: 'fixture-never-request' }] }]
  ]
  for (const [prefix, change] of invalid) {
    const config = disabledMcpConfig()
    change(config)
    await fs.writeFile(configFile, JSON.stringify(config))
    await assert.rejects(launchRollbackProgram({ exe: process.execPath,
      args: ['-e', 'require("node:fs").writeFileSync(process.argv[1],"unexpected launch")', marker],
      env: process.env, root, prefix, configFile, timeoutMs: 5000 }), /MCP|providers/)
    await assert.rejects(fs.access(marker), { code: 'ENOENT' })
    await assert.rejects(fs.access(path.join(root, `${prefix}.owned`)), { code: 'ENOENT' })
    const refused = JSON.parse(await fs.readFile(path.join(root, `${prefix}.exit.json`), 'utf8'))
    assert.equal(refused.launchRefused, true)
    assert.equal(refused.pid, null)
    assert.equal(refused.offlineBeforeLaunch.status, 'fail')
    assert.deepEqual(JSON.parse(refused.offlineBeforeLaunch.configText), config)
    assert.equal(refused.offlineBeforeLaunch.sha256, sha(JSON.stringify(config)))
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, `${prefix}.offline-before-launch.json`), 'utf8')), refused.offlineBeforeLaunch)
  }
})

test('rollback launcher retains offline checks and rejects MCP deletion after a successful owned exit', { skip: process.platform !== 'win32' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-rollback-offline-after-'))
  t.diagnostic(`retained rollback offline evidence: ${root}`)
  const configFile = path.join(root, 'config.json')
  await fs.writeFile(configFile, JSON.stringify(disabledMcpConfig()))
  const exit = await launchRollbackProgram({ exe: process.execPath, args: ['-e', 'console.log("offline pass")'],
    env: process.env, root, prefix: 'valid', configFile, timeoutMs: 5000 })
  for (const checkpoint of ['offlineBeforeLaunch', 'offlineAfterRelease']) {
    assert.equal(exit[checkpoint]?.status, 'pass', 'Offline evidence must include a validated configuration snapshot')
    assert.deepEqual(JSON.parse(exit[checkpoint].configText), disabledMcpConfig())
    assert.equal(exit[checkpoint].sha256, sha(exit[checkpoint].configText))
  }
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'valid.exit.json'), 'utf8')), exit)
  for (const [checkpoint, file] of [['offlineBeforeLaunch', 'offline-before-launch'], ['offlineAfterRelease', 'offline-after-release']]) {
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, `valid.${file}.json`), 'utf8')), exit[checkpoint])
    assert.deepEqual(assertOfflineConfigEvidence(exit[checkpoint]), { providers: 0, enabledMcpServers: 0 })
  }
  for (const name of Object.keys(disabledMcpConfig().mcpServers)) {
    await fs.writeFile(configFile, JSON.stringify(disabledMcpConfig()))
    const prefix = `deleted-${name}`
    await assert.rejects(launchRollbackProgram({ exe: process.execPath,
      args: ['-e', 'const fs=require("node:fs"),f=process.argv[1],c=JSON.parse(fs.readFileSync(f));delete c.mcpServers[process.argv[2]];fs.writeFileSync(f,JSON.stringify(c));console.log("offline corruption retained")', configFile, name],
      env: process.env, root, prefix, configFile, timeoutMs: 5000 }), /MCP/)
    const failed = JSON.parse(await fs.readFile(path.join(root, `${prefix}.exit.json`), 'utf8'))
    assert.equal(failed.code, 0, 'Must reject configuration despite a successful natural process exit')
    assert.equal(failed.exit.activeProcesses, 0)
    assert.deepEqual(assertOfflineConfigEvidence(failed.offlineBeforeLaunch), { providers: 0, enabledMcpServers: 0 })
    assert.equal(failed.offlineAfterRelease.status, 'fail')
    assert.equal(JSON.parse(failed.offlineAfterRelease.configText).mcpServers[name], undefined)
    assert.equal(failed.offlineAfterRelease.sha256, sha(await fs.readFile(configFile)))
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, `${prefix}.offline-after-release.json`), 'utf8')), failed.offlineAfterRelease)
    assert.match(failed.error.message, new RegExp(`MCP.*${name}`))
    assert.match(await fs.readFile(path.join(root, `${prefix}.stdout.log`), 'utf8'), /offline corruption retained/)
  }
})

test('old-only chain never calls candidate operations and cannot pass full acceptance', async () => {
  const phases = createRollbackPhases(false)
  const result = await runRollbackProgramChain({ hasCandidate: false, phases,
    upgrade: () => assert.fail('upgrade launched'), returnCandidate: () => assert.fail('return launched'), rollback: async () => ({ exit: { code: 0 } }) })
  assert.equal(result.completeChain, false)
  assert.equal(result.status, 'partial-with-editing-unsupported')
  const partial = evidence()
  Object.assign(partial, result)
  partial.phases.upgrade = phases.upgrade
  partial.phases.returnCandidate = phases.returnCandidate
  assert.throws(() => acceptRollbackEvidence(partial), /Complete candidate/)
  assert.equal(acceptRollbackEvidence(partial, { requireCompleteChain: false }).completeChain, false)
})

for (const failed of ['upgrade', 'rollback', 'returnCandidate']) test(`phase failure at ${failed} stays failed and never launches later programs`, async () => {
  const phases = createRollbackPhases(true), calls = []
  const operations = Object.fromEntries(['upgrade', 'rollback', 'returnCandidate'].map(name => [name, async () => {
    calls.push(name)
    if (name === failed) throw new Error('injected process or verification failure')
    return { exit: { code: 0 } }
  }]))
  await assert.rejects(runRollbackProgramChain({ hasCandidate: true, phases, ...operations }), /injected/)
  assert.equal(phases[failed].status, 'fail')
  assert.equal(calls.at(-1), failed)
  for (const phase of Object.values(phases)) assert.ok(!['pending', 'running'].includes(phase.status))
})

test('returned state preserves nonempty history and accounts for identical TaskRun mtime rewrites explicitly', () => {
  const before = state(), after = clone(before)
  after.taskFiles[0].mtimeMs++
  const result = verifyReturnedState(before, after)
  assert.equal(result.requestAndUsageLedgerUnchanged, true)
  assert.equal(result.ledgerFileCount, 2)
  assert.deepEqual(result.taskMtimeOnlyRewrites, [{ path: after.taskFiles[0].path, sha256: after.taskFiles[0].sha256 }])
})

function returnMetadataFixture() {
  const before = state(), sid = 'return-metadata'
  const original = JSON.stringify({ id: sid, messages: ['original retained bytes'] })
  const session = JSON.stringify({ type: 'session', id: 'sdk-identity' }) + '\n' +
    JSON.stringify({ type: 'message', id: 'leaf', parentId: null, message: { role: 'user', content: 'retained history' } }) + '\n'
  const host = { id: sid, backend: 'pi-session-manager', rev: 11, updatedAt: 1000, title: 'retain title',
    runtimeState: { disabledTools: ['write_file'], budget: before.tasks[0].budget },
    attachments: ['reference.pdf'], futureRollbackRecord: { opaque: 73 } }
  const manifest = { sid, revision: 6, updatedAt: new Date(1000).toISOString(), activeLeafId: 'leaf',
    sdkSessionId: 'sdk-identity', cwd: 'isolated-workspace', committedBytes: Buffer.byteLength(session),
    committedFingerprint: sha(session), import: { originalFingerprint: sha(original), sourcePath: 'isolated-original', status: 'complete' } }
  before.sessions = [file(`${sid}.json`), file(`${sid}.json.bak`)]
  before.sdkFiles = [file(path.join(sid, 'session.jsonl')), file(path.join(sid, 'manifest.json')), file(path.join(sid, 'legacy.original.json'))]
  before.metadata = { sid }
  for (const [name, text] of Object.entries({ host: JSON.stringify(host, null, 2), backup: JSON.stringify({ prior: true }),
    manifest: JSON.stringify(manifest, null, 2) + '\n', session, original })) setMetadataBytes(before, name, text)
  const after = clone(before)
  setMetadataBytes(after, 'host', JSON.stringify({ ...host, rev: 12, updatedAt: 5500 }, null, 2))
  after.sessions[0].mtimeMs = 5501
  setMetadataBytes(after, 'backup', Buffer.from(before.metadata.host, 'base64'))
  setMetadataBytes(after, 'manifest', JSON.stringify({ ...manifest, revision: 7, updatedAt: new Date(5400).toISOString() }, null, 2) + '\n')
  after.sdkFiles[1].mtimeMs = 5401
  return { before, after, startup: { startedAt: new Date(5000).toISOString(), finishedAt: new Date(6000).toISOString() } }
}
function setMetadataBytes(state, name, bytes) {
  const sid = state.metadata.sid
  const paths = { host: ['sessions', `${sid}.json`], backup: ['sessions', `${sid}.json.bak`],
    manifest: ['sdkFiles', path.join(sid, 'manifest.json')], session: ['sdkFiles', path.join(sid, 'session.jsonl')],
    original: ['sdkFiles', path.join(sid, 'legacy.original.json')] }
  const [tree, filePath] = paths[name], content = Buffer.from(bytes)
  state.metadata[name] = content.toString('base64')
  const entry = state[tree].find(item => item.path === filePath)
  Object.assign(entry, { size: content.length, sha256: sha(content) })
}
function rewriteMetadata(state, name, change) {
  const value = JSON.parse(Buffer.from(state.metadata[name], 'base64'))
  change(value)
  setMetadataBytes(state, name, JSON.stringify(value, null, 2) + (name === 'manifest' ? '\n' : ''))
}
const exportedMetadata = state => Object.entries({ 'host.json': 'host', 'manifest.json': 'manifest',
  'session.jsonl': 'session', 'legacy.original.json': 'original' }).map(([name, key]) =>
  ({ name, bytesBase64: state.metadata[key], sha256: sha(Buffer.from(state.metadata[key], 'base64')) }))

test('return accepts only one startup metadata commit and reports actual changed files without claiming byte identity', () => {
  const { before, after, startup } = returnMetadataFixture()
  const checks = verifyReturnedState(before, after, { startup })
  assert.equal(checks.completeSdkTreeUnchanged, false)
  assert.equal(checks.sessionsBytesAndMtimesUnchanged, false)
  assert.equal(checks.sdkHistoryBytesAndMtimesUnchanged, true)
  assert.equal(checks.hostSessionDataPreserved, true)
  assert.equal(checks.startupMetadata.host.exactPreviousPrimaryBackup, true)
  const exports = verifyReturnedExport(exportedMetadata(before), exportedMetadata(after), before, after, startup)
  assert.equal(exports.completeReadableExportUnchanged, false)
  assert.equal(exports.completeReadableExportPreserved, true)
  assert.deepEqual(exports.exportMetadataOnlyChanges, ['host.json', 'manifest.json'])
  verifyReturnedState(after, clone(after))
  assert.throws(() => verifyReturnedState(before, after), /timestamp/)
  const accepted = evidence()
  Object.assign(accepted.phases.returnCandidate, { before, after, startup,
    exports: { before: exportedMetadata(before), after: exportedMetadata(after) },
    checks: { ...checks, ...exports, originalBytesPreserved: true, activeAndInactiveHistoryPreserved: true } })
  assert.equal(acceptRollbackEvidence(accepted).accepted, true)
  accepted.phases.returnCandidate.checks.completeSdkTreeUnchanged = true
  assert.throws(() => acceptRollbackEvidence(accepted), /Return verification differs/)
})

const metadataCorruptions = [
  ['host title', s => rewriteMetadata(s, 'host', value => { value.title = 'lost original title' })],
  ['host annotation', s => rewriteMetadata(s, 'host', value => { delete value.futureRollbackRecord })],
  ['host attachment', s => rewriteMetadata(s, 'host', value => { value.attachments = [] })],
  ['host budget', s => rewriteMetadata(s, 'host', value => { value.runtimeState.budget.estimatedTokens++ })],
  ['host revision jump', s => rewriteMetadata(s, 'host', value => { value.rev++ })],
  ['host timestamp outside startup', s => rewriteMetadata(s, 'host', value => { value.updatedAt = 7000 })],
  ['host timestamp backwards', s => rewriteMetadata(s, 'host', value => { value.updatedAt = 0 })],
  ['host noncanonical bytes', s => setMetadataBytes(s, 'host', Buffer.from(s.metadata.host, 'base64').toString() + '\n')],
  ['wrong backup bytes', s => setMetadataBytes(s, 'backup', 'lost previous primary')],
  ['wrong backup mtime', s => { s.sessions[1].mtimeMs++ }],
  ['changed SDK leaf', s => rewriteMetadata(s, 'manifest', value => { value.activeLeafId = 'other-leaf' })],
  ['changed SDK identity', s => rewriteMetadata(s, 'manifest', value => { value.sdkSessionId = 'other-sdk' })],
  ['changed import source', s => rewriteMetadata(s, 'manifest', value => { value.import.sourcePath = 'other-source' })],
  ['manifest revision jump', s => rewriteMetadata(s, 'manifest', value => { value.revision++ })],
  ['manifest stale timestamp', s => rewriteMetadata(s, 'manifest', value => { value.updatedAt = new Date(0).toISOString() })],
  ['manifest unexpected field', s => rewriteMetadata(s, 'manifest', value => { value.extra = true })],
  ['SDK bytes with matching manifest', s => {
    const bytes = Buffer.from(s.metadata.session, 'base64').toString().replace('retained history', 'replaced history')
    setMetadataBytes(s, 'session', bytes)
    rewriteMetadata(s, 'manifest', value => { value.committedBytes = Buffer.byteLength(bytes); value.committedFingerprint = sha(bytes) })
  }],
  ['original bytes with matching manifest', s => {
    setMetadataBytes(s, 'original', 'changed original')
    rewriteMetadata(s, 'manifest', value => { value.import.originalFingerprint = sha('changed original') })
  }],
  ['missing raw metadata', s => { delete s.metadata }],
  ['forged raw/tree hash', s => { s.sessions[0].sha256 = sha('forged') }],
  ['extra host file', s => { s.sessions.push(file('extra.json')) }],
  ['extra SDK file', s => { s.sdkFiles.push(file('extra.jsonl')) }]
]
for (const [name, change] of metadataCorruptions) test(`return metadata rejects ${name} with independently updated raw/tree hashes`, () => {
  const { before, after, startup } = returnMetadataFixture()
  change(after)
  assert.throws(() => verifyReturnedState(before, after, { startup }))
})

test('returned export rejects rewritten authority, inventory and metadata that differs from captured process output', () => {
  const { before, after, startup } = returnMetadataFixture()
  for (const name of ['host.json', 'manifest.json', 'session.jsonl', 'legacy.original.json']) {
    const files = exportedMetadata(after), file = files.find(file => file.name === name)
    file.bytesBase64 = Buffer.from('forged but correctly hashed export').toString('base64')
    file.sha256 = sha('forged but correctly hashed export')
    assert.throws(() => verifyReturnedExport(exportedMetadata(before), files, before, after, startup))
  }
  assert.throws(() => verifyReturnedExport(exportedMetadata(before), exportedMetadata(after).slice(1), before, after, startup))
})

const corruptions = [
  ['inactive branch bytes', s => { s.sdkFiles[0].sha256 = sha('rewritten inactive history') }],
  ['SDK file addition', s => s.sdkFiles.push(file('new-entry'))],
  ['manifest mtime', s => { s.sdkFiles[1].mtimeMs++ }],
  ['retained original removal', s => s.sdkFiles.pop()],
  ['host session bytes', s => { s.sessions[0].sha256 = sha('mutated host') }],
  ['attachment bytes', s => { s.attachments[0].sha256 = sha('mutated attachment') }],
  ['workspace attachment removal', s => { s.workspaceFiles = [] }],
  ['unknown SDK data', s => { s.unknownSdkRecords[0].data.retain = false }],
  ['unknown host data', s => { s.hostAnnotations.unknownHost.version++ }],
  ['unknown UI data', s => { s.hostAnnotations.unknownUi = [] }],
  ['TaskRun bytes', s => { s.taskFiles[0].sha256 = sha('changed task') }],
  ['budget high water reset', s => { s.tasks[0].budget.requests = 0 }],
  ['estimated budget decreased', s => { s.tasks[0].budget.estimatedTokens-- }],
  ['estimated budget increased', s => { s.tasks[0].budget.estimatedTokens++ }],
  ['usage reset', s => { s.tasks[0].usage.input = 0 }],
  ['new task', s => s.tasks.push(clone(s.tasks[0]))],
  ['task resumed', s => { s.tasks[0].status = 'running' }],
  ['tool replay event', s => s.taskEvents['m24-paused'].push({ type: 'tool_end' })],
  ['ledger row change', s => { s.ledgerFiles[0].sha256 = sha('new charge') }],
  ['new request receipt', s => s.ledgerFiles.push(file('requests/new.json'))],
  ['ledger removal', s => { s.ledgerFiles = [] }]
]
for (const [name, change] of corruptions) test(`return verification rejects ${name}`, () => {
  const before = state(), after = clone(before)
  change(after)
  assert.throws(() => verifyReturnedState(before, after))
})

test('chain acceptance requires offline configuration evidence at both boundaries of every phase', () => {
  for (const name of ['upgrade', 'rollback', 'returnCandidate']) {
    for (const checkpoint of ['offlineBeforeLaunch', 'offlineAfterRelease']) {
      const result = evidence()
      delete result.phases[name].exit[checkpoint]
      assert.throws(() => acceptRollbackEvidence(result), /offline|Offline|configuration|配置/)
    }
  }
})

test('full-chain evidence accepts all three verified phases and keeps editing unsupported', () => {
  assert.deepEqual(acceptRollbackEvidence(evidence()), { accepted: true, completeChain: true, coverage: 'candidate-old-candidate', editing: 'unsupported', realModelRequests: 0 })
})
const evidenceCorruptions = [
  ['legacy schema', e => { e.schemaVersion = 1 }],
  ['missing third phase', e => { delete e.phases.returnCandidate }],
  ['skipped return', e => { e.phases.returnCandidate.status = 'skip' }],
  ['failed return', e => { e.phases.returnCandidate.exit.code = 2 }],
  ['return timeout', e => { e.phases.returnCandidate.exit.timedOut = true }],
  ['return missing pid', e => { delete e.phases.returnCandidate.exit.pid }],
  ['missing process ownership', e => { delete e.phases.returnCandidate.exit.ownership }],
  ['missing natural tree drain', e => { delete e.phases.returnCandidate.exit.jobDrain }],
  ['forced tree drain', e => { e.phases.returnCandidate.exit.jobDrain.natural = false }],
  ['late tree drain', e => { e.phases.returnCandidate.exit.jobDrain.elapsedSinceLaunchMs = 60001 }],
  ['surviving descendant', e => { e.phases.returnCandidate.exit.exit.activeProcesses = 1 }],
  ['changed process identity', e => { e.phases.returnCandidate.exit.process.creationFileTime = '1' }],
  ['owned cleanup failure', e => { e.phases.returnCandidate.exit.error = { message: 'Job release failed' } }],
  ['forced cleanup hidden by zero exit', e => { e.phases.returnCandidate.exit.cleanupBefore = { activeProcesses: 1 } }],
  ['changed data root', e => { e.phases.returnCandidate.data = 'other-data' }],
  ['out-of-order phases', e => { e.phases.returnCandidate.startedAt = e.phases.upgrade.startedAt }],
  ['editing claimed refused', e => { e.compatibility.status = 'refused' }],
  ['return pointer changed', e => { e.phases.returnCandidate.formalPointerUnchanged = false }],
  ['final pointer byte check absent', e => { delete e.checks.formalPointerBytesUnchanged }],
  ['final pointer check absent', e => { delete e.checks.formalPointerHashAndMtimeUnchanged }],
  ['different returned asar', e => { e.phases.returnCandidate.asarSha256 = sha('other') }],
  ['different returned executable', e => { e.phases.returnCandidate.exeSha256 = sha('other') }],
  ['missing selftest', e => { delete e.phases.returnCandidate.selftests.compat }],
  ['failed high-level selftest', e => { e.phases.returnCandidate.highLevel.ok = false }],
  ['real provider invocation', e => { e.phases.returnCandidate.highLevel.realModelRequests = 1 }],
  ['offline counts without configuration', e => { e.phases.returnCandidate.exit.offlineAfterRelease = { providers: 0, enabledMcpServers: 0 } }],
  ['offline failed snapshot', e => { e.phases.returnCandidate.exit.offlineAfterRelease.status = 'fail' }],
  ['offline byte hash changed', e => { e.phases.returnCandidate.exit.offlineAfterRelease.sha256 = sha('other') }],
  ['offline byte length changed', e => { e.phases.returnCandidate.exit.offlineAfterRelease.bytes++ }],
  ['offline provider counter changed', e => { e.phases.returnCandidate.exit.offlineAfterRelease.providers = 1 }],
  ['offline MCP counter changed', e => { e.phases.returnCandidate.exit.offlineAfterRelease.enabledMcpServers = 1 }],
  ['offline effective MCP entry missing', e => { delete e.phases.returnCandidate.exit.offlineAfterRelease.effectiveMcpEnabled.crossref }],
  ['offline capture wrong data root', e => { e.phases.returnCandidate.exit.offlineAfterRelease.configFile = path.resolve('another-data/config.json') }],
  ['offline capture stale', e => { e.phases.returnCandidate.exit.offlineBeforeLaunch.capturedAt = e.phases.upgrade.startedAt }],
  ['offline capture reversed', e => { e.phases.returnCandidate.exit.offlineAfterRelease.capturedAt = e.phases.returnCandidate.startedAt }],
  ['offline unsafe config with forged zero counters', e => {
    const offline = e.phases.returnCandidate.exit.offlineAfterRelease, config = JSON.parse(offline.configText)
    config.mcpServers = {}
    offline.configText = JSON.stringify(config)
    offline.sha256 = sha(offline.configText)
    offline.bytes = Buffer.byteLength(offline.configText)
    offline.effectiveMcpEnabled = {}
  }],
  ['network attempt', e => { e.phases.returnCandidate.outboundProxyAttempts = 1 }],
  ['unverified return flag', e => { delete e.phases.returnCandidate.checks.unknownHostUiAndSdkRecordsPreserved }],
  ['false-pass return bytes', e => { e.phases.returnCandidate.after.sdkFiles[0].sha256 = sha('changed') }],
  ['unverified complete export', e => { delete e.phases.returnCandidate.checks.completeReadableExportPreserved }]
]
for (const [name, change] of evidenceCorruptions) test(`chain acceptance rejects ${name}`, () => {
  const result = evidence()
  change(result)
  assert.throws(() => acceptRollbackEvidence(result))
})

test('read-only acceptance CLI rejects a legacy/two-leg result and accepts complete evidence from disk', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-rollback-accept-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }))
  const resultFile = path.join(root, 'result.json'), script = path.join(project, 'scripts/pi-program-rollback-history.mjs')
  await fs.writeFile(resultFile, JSON.stringify(evidence()))
  const accepted = await child([script, '--accept', resultFile])
  assert.equal(accepted.code, 0, accepted.stderr)
  assert.equal(JSON.parse(accepted.stdout).completeChain, true)
  await fs.writeFile(resultFile, JSON.stringify({ schemaVersion: 1, status: 'pass-with-editing-unsupported' }))
  const rejected = await child([script, '--accept', resultFile])
  assert.equal(rejected.code, 1)
  assert.equal(JSON.parse(rejected.stderr).accepted, false)
})
