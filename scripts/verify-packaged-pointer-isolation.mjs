import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import { createIsolatedLaunchEnv } from './isolated-launch-env.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const writeJson = (file, value) => fs.writeFile(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const readLog = file => fs.readFile(file, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error })

// A numeric PID is evidence only, never a termination target. Create the child
// suspended, assign its unnamed, non-breakaway Job, then resume it. The process
// handle remains open until disposal, including after exit (no PID reuse race).
// KILL_ON_JOB_CLOSE also covers supervisor failure / harness stdin closing.
const supervisorSource = String.raw`
param([string]$Spec)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.ComponentModel;
using System.Threading;
public sealed class IsolatedJob : IDisposable {
  [StructLayout(LayoutKind.Sequential)] struct SA { public int size; public IntPtr descriptor; public int inherit; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct SI {
    public int cb; public string reserved, desktop, title; public int x,y,xSize,ySize,xCount,yCount,fill,flags;
    public short show, reservedSize; public IntPtr reserved2, stdin, stdout, stderr;
  }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr process, thread; public uint pid, tid; }
  [StructLayout(LayoutKind.Sequential)] struct Limits {
    public long processTime, jobTime; public uint flags; public UIntPtr min, max; public uint active;
    public UIntPtr affinity; public uint priority, scheduling;
  }
  [StructLayout(LayoutKind.Sequential)] struct IO { public ulong rOps,wOps,oOps,rBytes,wBytes,oBytes; }
  [StructLayout(LayoutKind.Sequential)] struct Extended { public Limits basic; public IO io; public UIntPtr processMemory,jobMemory,peakProcess,peakJob; }
  [StructLayout(LayoutKind.Sequential)] struct Accounting { public long a,b,c,d; public uint faults,total,active,terminated; }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr a,string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr j,int c,ref Extended v,uint n);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr j,int c,out Accounting v,uint n,IntPtr length);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr j,IntPtr p);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(IntPtr j,uint code);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr p,uint code);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcessW(string app,StringBuilder cmd,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref SI si,out PI pi);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateFileW(string f,uint access,uint share,ref SA sa,uint creation,uint attrs,IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr t);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr h,uint ms);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr p,out uint code);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr p,out long created,out long exited,out long kernel,out long user);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  IntPtr job, process; public uint Pid; public string Created;
  static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
  public IsolatedJob(string exe,string command,string environment,string cwd,string stdout,string stderr) {
    IntPtr env=IntPtr.Zero, output=IntPtr.Zero, error=IntPtr.Zero, input=IntPtr.Zero, thread=IntPtr.Zero;
    try {
      job=CreateJobObject(IntPtr.Zero,null); Check(job!=IntPtr.Zero);
      var limits=new Extended(); limits.basic.flags=0x2000;
      Check(SetInformationJobObject(job,9,ref limits,(uint)Marshal.SizeOf(typeof(Extended))));
      var sa=new SA { size=Marshal.SizeOf(typeof(SA)), inherit=1 };
      output=CreateFileW(stdout,0x40000000,3,ref sa,1,0,IntPtr.Zero); Check(output!=new IntPtr(-1));
      error=CreateFileW(stderr,0x40000000,3,ref sa,1,0,IntPtr.Zero); Check(error!=new IntPtr(-1));
      input=CreateFileW("NUL",0x80000000,3,ref sa,3,0,IntPtr.Zero); Check(input!=new IntPtr(-1));
      var si=new SI { cb=Marshal.SizeOf(typeof(SI)), flags=0x100, stdin=input, stdout=output, stderr=error };
      env=Marshal.StringToHGlobalUni(environment); PI pi;
      Check(CreateProcessW(exe,new StringBuilder(command),IntPtr.Zero,IntPtr.Zero,true,0x08000404,env,cwd,ref si,out pi));
      process=pi.process; thread=pi.thread; Pid=pi.pid;
      Check(AssignProcessToJobObject(job,process));
      long created,exited,kernel,user; Check(GetProcessTimes(process,out created,out exited,out kernel,out user));
      Created=created.ToString(); Check(ResumeThread(thread)!=0xffffffff);
    } catch { if(process!=IntPtr.Zero) { TerminateProcess(process,125); WaitForSingleObject(process,10000); } Dispose(); throw; }
    finally {
      if(env!=IntPtr.Zero) Marshal.FreeHGlobal(env);
      foreach(var h in new[]{output,error,input,thread}) if(h!=IntPtr.Zero && h!=new IntPtr(-1)) CloseHandle(h);
    }
  }
  public object Snapshot() {
    var wait=WaitForSingleObject(process,0); Check(wait==0 || wait==258);
    uint code; Check(GetExitCodeProcess(process,out code)); Accounting count;
    Check(QueryInformationJobObject(job,1,out count,(uint)Marshal.SizeOf(typeof(Accounting)),IntPtr.Zero));
    long created,exited,kernel,user; Check(GetProcessTimes(process,out created,out exited,out kernel,out user));
    return new { pid=Pid, creationFileTime=Created, running=wait==258, exitCode=wait==258?(uint?)null:code, activeProcesses=count.active,
      lifetimeMs=((wait==258?DateTime.UtcNow.ToFileTimeUtc():exited)-created)/10000.0 };
  }
  public void Stop() {
    Check(TerminateJobObject(job,125));
    for(int i=0;i<100;i++) { Accounting count; Check(QueryInformationJobObject(job,1,out count,(uint)Marshal.SizeOf(typeof(Accounting)),IntPtr.Zero)); if(count.active==0 && WaitForSingleObject(process,0)==0) return; Thread.Sleep(100); }
    throw new Exception("Owned Job did not drain within 10 seconds");
  }
  public void Dispose() {
    try { if(job!=IntPtr.Zero && process!=IntPtr.Zero) Stop(); }
    finally {
      if(job!=IntPtr.Zero) { CloseHandle(job); job=IntPtr.Zero; }
      if(process!=IntPtr.Zero) { CloseHandle(process); process=IntPtr.Zero; }
    }
  }
}
'@
$job = $null
try {
  $s = Get-Content -LiteralPath $Spec -Raw -Encoding UTF8 | ConvertFrom-Json
  $block = (($s.env.PSObject.Properties | Sort-Object Name | ForEach-Object { $_.Name + '=' + [string]$_.Value }) -join [char]0) + [char]0 + [char]0
  $job = New-Object IsolatedJob($s.exe, $s.command, $block, $s.cwd, $s.stdout, $s.stderr)
  $job.Snapshot() | ConvertTo-Json -Compress
  while ($null -ne ($command = [Console]::ReadLine())) {
    if ($command -eq 'stop') { $job.Stop() }
    elseif ($command -ne 'observe') { throw 'Unknown supervisor command' }
    $job.Snapshot() | ConvertTo-Json -Compress
  }
} finally { if ($null -ne $job) { $job.Dispose() } }
`

// Quote according to CommandLineToArgvW / CRT rules, including trailing slashes.
export function quoteWindowsArg(value) {
  return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1') + '"'
}

// Windows environment names are case-insensitive. PowerShell's JSON reader also
// rejects duplicate names even when their values agree. Coalesce equal aliases
// before serialization; never choose between conflicting proxy/data-root values.
// Do not include values in diagnostics: callers may supply credential-bearing URLs.
function windowsEnvironment(env) {
  const unique = new Map()
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue
    const key = name.toUpperCase(), text = String(value), prior = unique.get(key)
    if (prior && prior[1] !== text) throw new Error(`Conflicting case-insensitive Windows environment keys: ${prior[0]} and ${name}`)
    if (!prior) unique.set(key, [name, text])
  }
  return Object.fromEntries(unique.values())
}

export async function startOwnedProcess({ exe, args, env, cwd, root }) {
  assert.equal(process.platform, 'win32', '此验证必须在 Windows 上运行')
  const environment = windowsEnvironment(env)
  const harness = path.join(root, 'harness')
  await fs.mkdir(harness, { recursive: true })
  const script = path.join(harness, 'supervisor.ps1'), spec = path.join(harness, 'launch.json')
  await fs.writeFile(script, supervisorSource, { flag: 'wx' })
  await writeJson(spec, { exe, command: [exe, ...args].map(quoteWindowsArg).join(' '), env: environment, cwd,
    stdout: path.join(root, 'stdout.log'), stderr: path.join(root, 'stderr.log') })
  const supervisorEnv = Object.fromEntries(['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP'].filter(k => process.env[k]).map(k => [k, process.env[k]]))
  Object.assign(supervisorEnv, { PI_ISOLATION_SUPERVISOR: script, PI_ISOLATION_SPEC: spec })
  const child = spawn(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '& ([scriptblock]::Create([IO.File]::ReadAllText($env:PI_ISOLATION_SUPERVISOR))) $env:PI_ISOLATION_SPEC'],
    { cwd: harness, env: supervisorEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const transcript = [], errors = [], queue = [], waiters = []
  let ended = false, launchError, exitObservation
  child.stderr.on('data', bytes => errors.push(bytes))
  child.stdin.on('error', error => { launchError ??= error })
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    ended = true; exitObservation = { code, signal }
    for (const waiter of waiters.splice(0)) waiter.reject(launchError ?? new Error(`Supervisor closed: ${code}; ${Buffer.concat(errors)}`))
    resolve()
  }))
  child.once('error', error => { launchError = error })
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    transcript.push({ at: new Date().toISOString(), line })
    const waiter = waiters.shift()
    if (waiter) waiter.resolve(line); else queue.push(line)
  })
  async function next() {
    let timer
    try {
      const line = queue.length ? queue.shift() : await Promise.race([
        new Promise((resolve, reject) => { if (ended) reject(launchError ?? new Error('Supervisor already closed')); else waiters.push({ resolve, reject }) }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Supervisor response timeout')), 15000) })
      ])
      return JSON.parse(line.replace(/^\uFEFF/, ''))
    } finally { clearTimeout(timer) }
  }
  const dispose = async () => {
    child.stdin.end()
    let timer
    try {
      await Promise.race([closed, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Supervisor disposal timeout')), 15000) })])
    } finally {
      clearTimeout(timer)
      // child.kill uses the held libuv process handle, never a recycled PID.
      if (!ended) { child.kill(); await closed }
      lines.close()
      await writeJson(path.join(root, 'supervisor.json'), { transcript, exitObservation })
      await fs.writeFile(path.join(root, 'supervisor.stderr.log'), Buffer.concat(errors), { flag: 'wx' })
    }
    assert.equal(exitObservation.code, 0, 'Supervisor failed; see retained standard error')
  }
  try {
    const initial = await next()
    return { initial, observe: async () => { child.stdin.write('observe\n'); return next() },
      stop: async () => { child.stdin.write('stop\n'); return next() }, dispose }
  } catch (error) {
    try { await dispose() } catch { /* preserve initial startup error */ }
    throw error
  }
}

// Shared by acceptance runners that need a real exit code AND an empty owned
// tree. Keep the root handle/Job until all observations and failure cleanup finish.
export async function runOwnedProcess({ exe, args, env, cwd, root, timeoutMs }) {
  assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs > 0, 'A positive process deadline is required')
  const result = { code: null, signal: null, pid: null, error: null, timedOut: false,
    ownership: 'windows-job', root, timeoutMs, observations: [] }
  const failed = error => {
    const detail = { name: error.name, message: error.message, stack: error.stack }
    if (result.error) (result.cleanupErrors ??= []).push(detail)
    else result.error = detail
  }
  let owned
  const observe = async () => {
    const observation = await owned.observe()
    assert.equal(observation.pid, owned.initial.pid)
    assert.equal(observation.creationFileTime, owned.initial.creationFileTime, 'Owned process identity changed')
    result.observations.push(observation)
    return observation
  }
  try {
    owned = await startOwnedProcess({ exe, args, env, cwd, root })
    result.pid = owned.initial.pid // The application/Node PID, never the supervisor PID.
    result.process = owned.initial
    const started = performance.now()
    // lifetimeMs freezes when the root exits. Account for its actual creation
    // time too, including a root that exited before the initial response arrived.
    const initialAgeMs = Math.max(owned.initial.lifetimeMs,
      Date.now() - Number(BigInt(owned.initial.creationFileTime) / 10000n - 11644473600000n))
    while (true) {
      const observation = await observe()
      const elapsedSinceLaunchMs = performance.now() - started + initialAgeMs
      if (!observation.running) {
        result.rootExit ??= observation
        result.code = observation.exitCode
      }
      if (elapsedSinceLaunchMs > timeoutMs) {
        result.timedOut = true
        throw new Error(`Owned process tree did not naturally drain within ${timeoutMs}ms`)
      }
      if (!observation.running && observation.activeProcesses === 0) {
        result.exit = observation
        result.jobDrain = { natural: true, elapsedSinceLaunchMs }
        break
      }
      if (!observation.running && observation.exitCode !== 0) {
        throw new Error(`Failed root exited with ${observation.exitCode} and left owned descendants`)
      }
      await delay(Math.min(50, Math.max(1, timeoutMs - elapsedSinceLaunchMs)))
    }
  } catch (error) { failed(error) }
  finally {
    if (owned) {
      try {
        const remaining = await observe()
        if (remaining.running || remaining.activeProcesses > 0) {
          result.stopReason = result.timedOut ? 'timeout-cleanup' : 'failure-cleanup'
          result.cleanupBefore = remaining
          result.cleanupAfter = await owned.stop()
          assert.equal(result.cleanupAfter.pid, owned.initial.pid)
          assert.equal(result.cleanupAfter.creationFileTime, owned.initial.creationFileTime)
          assert.equal(result.cleanupAfter.running, false)
          assert.equal(result.cleanupAfter.activeProcesses, 0, 'Owned Job did not drain')
          result.exit = result.cleanupAfter
        } else result.exit = remaining
        result.code ??= result.exit.exitCode
      } catch (error) { failed(error) }
      try { await owned.dispose() } catch (error) { failed(error) }
    }
    await writeJson(path.join(root, 'process-result.json'), result)
  }
  return result
}

const disabledMcpNames = ['crossref', 'arxiv', 'zotero', 'library', 'browser']
export const createDisabledMcpServers = () => Object.fromEntries(disabledMcpNames.map(name => [name, { enabled: false }]))
export function assertOfflineConfig(config) {
  assert.deepEqual(config.providers, [], '隔离配置 providers 非空')
  for (const name of disabledMcpNames) assert.equal(config.mcpServers?.[name]?.enabled, false, `预置 MCP ${name} 必须显式禁用`)
  for (const [name, entry] of Object.entries(config.mcpServers)) assert.equal(entry?.enabled, false, `MCP ${name} 未禁用`)
  return { providers: config.providers.length, enabledMcpServers: Object.values(config.mcpServers).filter(entry => entry.enabled !== false).length }
}

// Only call with the fresh isolated config, never a user's configuration. Keep
// exact UTF-8 bytes (including invalid JSON) on failure as well as on success.
// All preset names must exist, so production's missing-only completion cannot
// change this effective activation map. This is not OS-wide network evidence.
export async function captureOfflineConfig(configFile, evidenceFile) {
  const evidence = { schemaVersion: 1, configFile, capturedAt: new Date().toISOString(), status: 'fail' }
  try {
    const bytes = await fs.readFile(configFile)
    Object.assign(evidence, { configText: bytes.toString('utf8'), bytes: bytes.length, sha256: sha(bytes) })
    const config = JSON.parse(evidence.configText)
    Object.assign(evidence, assertOfflineConfig(config), {
      effectiveMcpEnabled: Object.fromEntries(Object.entries(config.mcpServers).map(([name, entry]) => [name, entry.enabled])), status: 'pass'
    })
  } catch (error) { evidence.error = { name: error.name, message: error.message } }
  await writeJson(evidenceFile, evidence)
  return evidence
}

export function assertOfflineConfigEvidence(evidence) {
  assert.equal(evidence?.schemaVersion, 1, 'Missing offline configuration snapshot')
  assert.equal(evidence.status, 'pass', `Invalid offline configuration: ${evidence.error?.message ?? evidence.status}`)
  assert.ok(path.isAbsolute(evidence.configFile), 'Offline configuration path must be absolute')
  assert.ok(Number.isFinite(Date.parse(evidence.capturedAt)), 'Missing offline capture time')
  assert.equal(typeof evidence.configText, 'string', 'Missing offline configuration bytes')
  assert.equal(evidence.bytes, Buffer.byteLength(evidence.configText), 'Offline configuration byte count differs')
  assert.equal(evidence.sha256, sha(Buffer.from(evidence.configText)), 'Offline configuration hash differs')
  const config = JSON.parse(evidence.configText), summary = assertOfflineConfig(config)
  for (const [name, value] of Object.entries(summary)) assert.equal(evidence[name], value, `Offline ${name} differs`)
  assert.deepEqual(evidence.effectiveMcpEnabled, Object.fromEntries(Object.entries(config.mcpServers).map(([name, entry]) => [name, entry.enabled])),
    'Offline effective MCP activation differs from captured configuration')
  return summary
}

export async function prepareIsolation(exe, formalAppData) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-packaged-pointer-'))
  const data = path.join(root, 'data'), workspace = path.join(root, 'workspace'), profile = path.join(root, 'profile')
  // Electron's Windows KnownFolder lookup also expands USERPROFILE. These must
  // exist at conventional paths; sibling appdata/localappdata caused startup's
  // ensureDataDir() to reject with Failed to get 'appData' path before main.log.
  const appData = path.join(profile, 'AppData', 'Roaming'), localAppData = path.join(profile, 'AppData', 'Local')
  const userData = path.join(data, '.cache', 'runtime'), markers = path.join(data, '.legacy-merged')
  const temp = path.join(localAppData, 'Temp')
  for (const dir of [workspace, appData, temp, userData, markers, path.join(profile, 'Documents')]) await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(userData, 'Local State'), '{"pointer-isolation":"do-not-adopt-real-key-state"}\n', { flag: 'wx' })
  const install = path.dirname(exe), parent = path.dirname(install)
  const legacyInstall = path.join(data, 'legacy-install')
  const legacy = new Set([
    path.join(install, 'data'), path.join(parent, '黑猫-data'), path.join(legacyInstall, 'data'),
    path.join(install, 'resources', 'app.asar', 'data'), path.join(userData, 'data'),
    ...[formalAppData, appData].flatMap(dir => [path.join(dir, 'xueshu-workbench', 'data'), path.join(dir, '黑猫', 'data')])
  ])
  for (const source of legacy) await fs.writeFile(path.join(markers, createHash('sha1').update(source).digest('hex')), 'isolated smoke: no legacy import\n', { flag: 'wx' })
  await writeJson(path.join(data, 'config.json'), {
    version: 3, providers: [], workspace: { defaultRoot: workspace, roots: [workspace] }, project: workspace,
    workspaceMigrated: true, runtime: { cacheWarming: false, telemetry: false }, network: { proxyUrl: '' },
    mcpServers: createDisabledMcpServers()
  })
  const env = createIsolatedLaunchEnv({ data, appData, localAppData, profile })
  Object.assign(env, { TEMP: temp, TMP: temp, XUESHU_LEGACY_INSTALL_ROOT: legacyInstall })
  return { root, data, env, cwd: workspace }
}

export async function inspectProgram(exe) {
  const { extractFile } = await import('@electron/asar')
  const archive = path.join(path.dirname(exe), 'resources', 'app.asar')
  const pkg = JSON.parse(extractFile(archive, 'package.json'))
  const main = extractFile(archive, path.normalize(pkg.main))
  const source = main.toString('utf8'), flag = source.indexOf('process.argv.includes("--pi-tests")')
  const branch = flag < 0 ? '' : source.slice(flag, source.indexOf('process.argv.includes("--codemode-test")', flag))
  return { kind: 'packaged-program', version: pkg.version, exeSha256: sha(await fs.readFile(exe)),
    asarSha256: sha(await fs.readFile(archive)), mainSha256: sha(main),
    hasPiFlag: flag >= 0, hasHighLevel: branch.includes('runHighLevelSelfTest'), expectsQuit: /app\.quit\(\)/.test(branch) }
}

export function readSelftests(log, { data, version, requireHighLevel }) {
  const lines = log.split(/\r?\n/)
  assert.ok(lines.some(line => line.includes(` data=${data} `)), '应用未使用显式隔离数据根')
  assert.ok(lines.some(line => line.includes(`启动 v${version} packaged=true `)), '启动版本与包内版本不一致')
  assert.ok(lines.some(line => line.endsWith('主窗口已显示')), '主窗口未 ready')
  const match = lines.findLast(line => line.includes('pi 自测：faux='))?.match(/faux=(.*) compat=(.*) codemode=(.*)$/)
  assert.ok(match, '没有完成 Pi 自测')
  const checks = Object.fromEntries(['faux', 'compat', 'codemode'].map((name, index) => [name, JSON.parse(match[index + 1])]))
  for (const [name, check] of Object.entries(checks)) assert.equal(check.ok, true, `${name} 自测未通过`)
  const high = lines.findLast(line => line.includes('pi 高层自测：'))
  if (requireHighLevel) assert.ok(high, '没有执行真实高层 SDK 磁盘自测')
  if (high) {
    checks.highLevel = JSON.parse(high.slice(high.indexOf('pi 高层自测：') + 'pi 高层自测：'.length))
    assert.equal(checks.highLevel.ok, true, '高层 SDK 自测未通过')
    assert.equal(checks.highLevel.backend, 'pi-session-manager')
    assert.equal(checks.highLevel.sdkVersion, '1.7.0')
    assert.equal(checks.highLevel.requests, 6)
    assert.equal(checks.highLevel.toolExecutions, 1)
    assert.equal(checks.highLevel.realModelRequests, 0)
  }
  assert.doesNotMatch(log, /页面加载失败|退出未获准/, '应用记录了加载或退出失败')
  return checks
}

async function pointerSnapshot(pointer) {
  const bytes = await fs.readFile(pointer), stat = await fs.stat(pointer, { bigint: true })
  return { bytes, fingerprint: { sha256: sha(bytes), size: bytes.length, mtimeMs: Number(stat.mtimeNs) / 1e6, mtimeNs: stat.mtimeNs.toString() } }
}

// Exported for real-process fault-injection tests. CLI always supplies the actual
// archive identity; test programs must explicitly identify themselves as doubles.
export async function observeIsolation({ exe, args, root, data, env, cwd, pointer, program, mode = 'candidate', timeoutMs = 60000, legacyObservationMs = 1500 }) {
  assert.ok(timeoutMs > 0 && timeoutMs <= 60000, '不允许放宽 60 秒期限')
  assert.ok(['candidate', 'legacy-probe'].includes(mode))
  if (mode === 'legacy-probe') assert.equal(program.version, '0.9.37', '旧版探测只接受明确的 0.9.37')
  const evidence = { schemaVersion: 2, exe, root, logFile: path.join(data, 'logs', 'main.log'), program, mode,
    status: 'fail', candidateAccepted: false, startedAt: new Date().toISOString(), timeoutMs,
    pointerChecks: [], observations: [], realModelRequests: null,
    networkScope: 'No live model configured; high-level counter is SDK self-test evidence, not OS-wide network capture' }
  let owned, failure, before, stopReason
  const checkpoint = async stage => {
    const current = await pointerSnapshot(pointer)
    const entry = { stage, at: new Date().toISOString(), ...current.fingerprint,
      bytesUnchanged: !before || current.bytes.equals(before.bytes), timestampUnchanged: !before || current.fingerprint.mtimeNs === before.fingerprint.mtimeNs }
    evidence.pointerChecks.push(entry)
    assert.ok(entry.bytesUnchanged, `正式数据指针字节改变：${stage}`)
    assert.ok(entry.timestampUnchanged, `正式数据指针 mtime 改变：${stage}`)
    return current
  }
  const observe = async () => {
    const observation = await owned.observe()
    evidence.observations.push({ at: new Date().toISOString(), ...observation })
    assert.equal(observation.pid, owned.initial.pid)
    assert.equal(observation.creationFileTime, owned.initial.creationFileTime, '进程实例身份改变')
    return observation
  }
  try {
    before = await checkpoint('before-launch')
    await writeJson(path.join(root, 'launch.json'), { exe, args, cwd, environmentNames: Object.keys(env).sort(), program, mode })
    evidence.offlineBeforeLaunch = await captureOfflineConfig(path.join(data, 'config.json'), path.join(root, 'offline-before-launch.json'))
    assertOfflineConfigEvidence(evidence.offlineBeforeLaunch)
    owned = await startOwnedProcess({ exe, args, env, cwd, root })
    evidence.process = owned.initial
    const started = performance.now(), deadline = started + timeoutMs - owned.initial.lifetimeMs
    const requireHighLevel = mode === 'candidate' || program.hasHighLevel === true
    let readyAt, latestValidationError, rootExitObservedAt
    while (true) {
      const observation = await observe()
      const log = await readLog(evidence.logFile)
      try {
        evidence.checks = readSelftests(log, { data, version: program.version, requireHighLevel })
        readyAt ??= performance.now()
      } catch (error) { latestValidationError = error; evidence.checks = undefined }
      if (!observation.running) {
        evidence.lifecycle = 'natural-exit'; evidence.exit = observation
        assert.equal(observation.exitCode, 0, '应用非零退出')
        assert.ok(observation.lifetimeMs <= timeoutMs, '应用自然退出超出既定期限')
        // Root exit and Job drain are distinct observations. Windows accounting
        // and owned descendants may finish after the root handle is signalled.
        // Require an actually empty Job without termination, within the SAME
        // original deadline; a live orphan still fails and is cleaned up below.
        evidence.checks = readSelftests(log, { data, version: program.version, requireHighLevel })
        evidence.rootExit ??= observation
        rootExitObservedAt ??= performance.now()
        const now = performance.now()
        if (observation.activeProcesses === 0) {
          const elapsedSinceLaunchMs = now - started + owned.initial.lifetimeMs
          assert.ok(elapsedSinceLaunchMs <= timeoutMs, 'Job 自然排空超出既定期限')
          evidence.jobDrain = { natural: true, elapsedSinceLaunchMs, afterRootExitObservedMs: now - rootExitObservedAt }
          break
        }
        if (now >= deadline) throw new Error(`根进程自然退出后 Job 未在原期限内自然排空 (${timeoutMs}ms)`)
        await delay(Math.min(100, Math.max(1, deadline - now)))
        continue
      }
      if (performance.now() >= deadline) {
        evidence.lifecycle = evidence.checks ? 'selftests-complete-but-no-natural-exit' : 'startup-or-selftest-incomplete'
        throw new Error(`60 秒上限内未自然退出或完成验证 (${timeoutMs}ms): ${latestValidationError?.message ?? evidence.lifecycle}`)
      }
      if (mode === 'legacy-probe' && evidence.checks && performance.now() - readyAt >= legacyObservationMs) {
        await checkpoint('before-controlled-stop')
        assertOfflineConfig(JSON.parse(await fs.readFile(path.join(data, 'config.json'), 'utf8')))
        evidence.runningEvidence = { at: new Date().toISOString(), ...observation, observedReadyForMs: performance.now() - readyAt }
        evidence.lifecycle = 'harness-stopped-after-ready'
        evidence.quitExpectationMet = !program.expectsQuit
        stopReason = 'legacy-probe-complete'
        evidence.exit = await owned.stop()
        assert.equal(evidence.exit.activeProcesses, 0)
        break
      }
      await delay(Math.min(100, Math.max(1, deadline - performance.now())))
    }
    await checkpoint('after-exit-observation')
    const config = JSON.parse(await fs.readFile(path.join(data, 'config.json'), 'utf8'))
    assertOfflineConfig(config)
    evidence.providers = 0
    evidence.enabledMcpServers = 0
    evidence.realModelRequests = evidence.checks.highLevel?.realModelRequests ?? null
    evidence.highLevelStatus = evidence.checks.highLevel ? 'pass' : 'skip: unavailable in legacy program; candidate acceptance not granted'
    evidence.status = mode === 'candidate' ? 'pass' : 'probe-complete'
    evidence.candidateAccepted = mode === 'candidate'
  } catch (error) { failure = error }
  finally {
    // Check before AND after any failure cleanup too. A pointer failure must not
    // skip cleanup; a cleanup error must not replace the original failure.
    const failures = failure ? [failure.message] : []
    if (owned) {
      try { await checkpoint('before-job-release') } catch (error) { failures.push(error.message) }
      try {
        const remaining = await observe()
        if (remaining.activeProcesses > 0) {
          stopReason ??= failure ? 'failure-cleanup' : 'remaining-owned-descendants'
          evidence.cleanupBefore = remaining
          evidence.cleanupAfter = await owned.stop()
          assert.equal(evidence.cleanupAfter.activeProcesses, 0)
          if (!failure && mode === 'candidate') failures.push('候选自然退出后仍留有 Job 子进程，需要 harness 回收')
        }
      } catch (error) { failures.push(error.message) }
      try { await owned.dispose() } catch (error) { failures.push(error.message) }
    }
    try {
      evidence.offlineAfterRelease = await captureOfflineConfig(path.join(data, 'config.json'), path.join(root, 'offline-after-release.json'))
      assertOfflineConfigEvidence(evidence.offlineAfterRelease)
    } catch (error) { failures.push(error.message) }
    try { await checkpoint('after-job-release') } catch (error) { failures.push(error.message) }
    if (failures.length) { evidence.status = 'fail'; evidence.candidateAccepted = false; evidence.errors = failures }
    evidence.stopReason = stopReason ?? null
    evidence.finishedAt = new Date().toISOString()
    await writeJson(path.join(root, 'result.json'), evidence)
  }
  return evidence
}

async function main() {
  const [requested, option, ...extra] = process.argv.slice(2)
  assert.ok(requested && path.isAbsolute(requested), '请显式提供打包版黑猫 exe 的绝对路径')
  assert.ok(extra.length === 0 && (!option || option === '--legacy-probe'), '只接受可选的 --legacy-probe；不能更改期限或忽略候选退出')
  const exe = path.resolve(requested)
  const appData = process.env.APPDATA
  assert.ok(appData && path.isAbsolute(appData), '缺少正式 APPDATA 路径，无法核验指针隔离')
  const program = await inspectProgram(exe)
  const mode = option ? 'legacy-probe' : 'candidate'
  if (mode === 'legacy-probe') assert.equal(program.version, '0.9.37')
  const fixture = await prepareIsolation(exe, appData)
  console.error(`保留隔离证据：${fixture.root}；包版本=${program.version}；模式=${mode}`)
  const result = await observeIsolation({ ...fixture, exe, program, mode,
    pointer: path.join(appData, '黑猫', 'data-path.txt'),
    args: ['--pi-tests', '--disable-background-networking', '--disable-component-update', '--disable-domain-reliability', '--proxy-server=http://127.0.0.1:9'] })
  console.log(JSON.stringify(result, null, 2))
  if (result.status === 'fail') process.exitCode = 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error); process.exitCode = 1 })
}
