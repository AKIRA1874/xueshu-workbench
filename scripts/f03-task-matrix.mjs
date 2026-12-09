#!/usr/bin/env node
// Independent Pi24 F03 acceptance. No production configuration or credentials are loaded.
// Usage: node --experimental-strip-types scripts/f03-task-matrix.mjs [--out NEW_EMPTY_DIRECTORY]
// Negative control: --scenario cross-module-delivery --negative-control artifact-content
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { performance } from 'node:perf_hooks'

const script = fileURLToPath(import.meta.url)
const repository = path.resolve(path.dirname(script), '..')
const scenarios = [
  { id: 'long-material-reopen', category: 'long-material', description: 'Read a long local source, page its omitted middle, save findings, compact and reopen without repeating the write.' },
  { id: 'history-branch', category: 'history-branch', description: 'Persist real turns, branch a middle user turn, exclude abandoned tool receipts and preserve the original disk transcript.' },
  { id: 'cross-module-delivery', category: 'cross-module', description: 'Translate through the real stream, save translation/snippet/paper through domain tools, export DOCX and independently read its actual content.' },
  { id: 'tool-failure-recovery', category: 'failure-cancel-recovery', description: 'Observe a real missing-file tool error, read a valid source and commit a verified result.' },
  { id: 'cancel-terminal', category: 'failure-cancel-recovery', description: 'Cancel a gated read-only tool through ChatSession and prove continuation dispatches no further model request.' },
  { id: 'budget-store-recovery', category: 'failure-cancel-recovery', description: 'Persist a budget-paused task, reject exhausted continuation, then resume the same run with an explicit larger fixture budget.' },
  { id: 'usage-estimate', category: 'usage-accounting', description: 'Distinguish all four reported usage fields from a separate request with zero provider usage and runtime estimatedTokens.' }
]
const provenanceFiles = [
  'scripts/f03-task-matrix.mjs', 'tests/helpers/ts-loader.mjs', 'tests/helpers/fakeModel.mjs',
  'src/engine/session.ts', 'src/engine/tools.ts', 'src/engine/fileTools.ts', 'src/engine/translate.ts',
  'src/pi/stream.ts', 'src/pi/highLevelSession.ts', 'src/pi/academicSummary.ts', 'src/pi/taskBudget.ts', 'src/pi/context.ts', 'src/pi/contextSource.ts', 'src/pi/ledger.ts',
  'src/main/piSessionStore.ts',
  'node_modules/@earendil-works/pi-coding-agent/package.json',
  'node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js',
  'node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js',
  'node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js',
  'node_modules/@earendil-works/pi-agent-core/package.json', 'node_modules/@earendil-works/pi-ai/package.json',
  'src/main/taskRuns.ts', 'src/main/taskStore.ts', 'src/main/store.ts', 'src/main/academicTaskTools.ts',
  'src/main/academicWorkflow.ts', 'src/main/translateDocs.ts', 'src/main/snippets.ts', 'src/main/paper.ts',
  'src/main/exportPaper.ts', 'src/main/artifactVerification.ts'
]
const hash = (value) => createHash('sha256').update(value).digest('hex')
const clone = (value) => value === undefined ? null : structuredClone(value)
const json = (file, value) => fs.writeFile(file, JSON.stringify(value, null, 2) + '\n', 'utf8')
const usageKeys = ['input', 'output', 'cacheRead', 'cacheWrite']
const emptyUsage = () => Object.fromEntries(usageKeys.map((key) => [key, 0]))
const sumUsage = (entries) => entries.reduce((sum, usage) => {
  for (const key of usageKeys) sum[key] += Number(usage?.[key] ?? 0)
  return sum
}, emptyUsage())
const errorInfo = (error) => ({ name: error?.name ?? 'Error', message: error?.message ?? String(error), stack: error?.stack ?? null })
async function provenance() {
  return Promise.all(provenanceFiles.map(async (file) => ({ file, sha256: hash(await fs.readFile(path.join(repository, file))) })))
}
function options(args) {
  const out = {}
  for (let i = 0; i < args.length; i++) {
    const key = args[i]
    if (!['--out', '--scenario', '--child', '--negative-control'].includes(key) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`Invalid argument: ${key}`)
    if (out[key.slice(2)] !== undefined) throw new Error(`Duplicate argument: ${key}`)
    out[key.slice(2)] = args[++i]
  }
  if (out.scenario && !scenarios.some(({ id }) => id === out.scenario)) throw new Error(`Unknown scenario: ${out.scenario}`)
  if (out.child && !scenarios.some(({ id }) => id === out.child)) throw new Error(`Unknown child scenario: ${out.child}`)
  if (out['negative-control'] && out['negative-control'] !== 'artifact-content') throw new Error('Unknown negative control')
  if (out['negative-control'] && (out.child ?? out.scenario) !== 'cross-module-delivery') throw new Error('The artifact-content negative control requires --scenario cross-module-delivery')
  return out
}
async function newOutput(requested) {
  if (!requested) return fs.mkdtemp(path.join(os.tmpdir(), 'pi24-f03-matrix-'))
  if (!path.isAbsolute(requested)) throw new Error('--out must be an absolute path to a new, empty directory')
  const directory = path.resolve(requested)
  // Never overwrite or reuse an earlier run's evidence.
  await fs.mkdir(directory, { recursive: true })
  if ((await fs.readdir(directory)).length) throw new Error('--out is not empty; choose a new run directory')
  return directory
}
async function main(opts) {
  const directory = await newOutput(opts.out)
  const startedAt = new Date().toISOString(), started = performance.now()
  const sourceBefore = await provenance()
  const selected = scenarios.filter(({ id }) => !opts.scenario || opts.scenario === id)
  const results = []
  for (const entry of selected) {
    const caseRoot = path.join(directory, entry.id)
    await fs.mkdir(caseRoot)
    const args = ['--experimental-strip-types', script, '--child', entry.id, '--out', caseRoot]
    if (opts['negative-control']) args.push('--negative-control', opts['negative-control'])
    const env = { ...process.env, APPDATA: path.join(caseRoot, 'appdata'), LOCALAPPDATA: path.join(caseRoot, 'localappdata'),
      XUESHU_DATA_ROOT: path.join(caseRoot, 'data'), XUESHU_DATA_DIR: path.join(caseRoot, 'data') }
    delete env.NODE_TEST_CONTEXT
    const child = spawn(process.execPath, args, { cwd: repository, env, windowsHide: true })
    let stdout = '', stderr = '', watchdogExpired = false
    child.stdout.on('data', (part) => { stdout += part })
    child.stderr.on('data', (part) => { stderr += part })
    // Safety bound only; scenario ordering is driven by gates/observable persisted state.
    const watchdog = setTimeout(() => { watchdogExpired = true; child.kill() }, 60000)
    let launchError
    const exit = await new Promise((resolve) => {
      child.once('error', (error) => { launchError = errorInfo(error); resolve({ code: null, signal: null }) })
      child.once('exit', (code, signal) => resolve({ code, signal }))
    })
    clearTimeout(watchdog)
    await fs.writeFile(path.join(caseRoot, 'stdout.log'), stdout)
    await fs.writeFile(path.join(caseRoot, 'stderr.log'), stderr)
    let result
    try { result = JSON.parse(await fs.readFile(path.join(caseRoot, 'result.json'), 'utf8')) }
    catch (error) { result = { ...entry, status: 'failed', failure: launchError ?? errorInfo(error) } }
    result.process = { ...exit, watchdogExpired }
    if (exit.code !== 0 || watchdogExpired) result.status = 'failed'
    results.push(result)
    console.log(`${result.status.toUpperCase()} ${entry.id}: ${result.requestCount ?? '?'} observed requests; ${Math.round(result.durationMs ?? 0)} ms`)
  }
  const sourceAfter = await provenance()
  const stable = JSON.stringify(sourceBefore) === JSON.stringify(sourceAfter)
  const passed = results.filter((result) => result.status === 'passed').length
  const report = {
    schemaVersion: 1, acceptance: 'Pi24-F03', mode: 'deterministic-model-substitute',
    startedAt, completedAt: new Date().toISOString(), durationMs: performance.now() - started,
    command: [process.execPath, script, ...process.argv.slice(2)], evidenceDirectory: directory,
    status: passed === results.length && stable ? 'passed' : 'failed',
    sourceEvidence: { stableDuringRun: stable, before: sourceBefore, after: sourceAfter },
    isolation: { perScenarioProcess: true, configurationModule: 'stubbed; credential/config access throws', realModelRequests: 0 },
    persistence: { backend: 'pi-session-manager', authority: 'production PiSessionHandle/SDK SessionManager on isolated disk; host Store is metadata only',
      sessions: results.flatMap((result) => result.persistence?.sessions ?? []) },
    measurement: {
      modelIdentity: 'Observed model.provider/id/api at the real Models streamSimple boundary; every model is explicitly a fixture.',
      reportedUsage: 'Observed terminal event usage from deterministic fixture responses; not real provider billing.',
      estimatedTokens: 'Read separately from real persisted TaskRun budgets; never merged into reported usage.',
      durationMs: 'Measured monotonic elapsed wall time, including local I/O; not claimed as real model latency.',
      sourceEvidence: 'Raw requests, transcripts, persisted tasks/events, source file hashes and actual artifact content/readback; scenario labels are not evidence.',
      repeatability: 'Compare semanticFingerprint across runs; timestamps, random run IDs, paths, exact context estimates and elapsed time may vary.'
    },
    summary: { scenarios: results.length, passed, failed: results.length - passed, manualPending: 1,
      observedRequests: results.reduce((n, result) => n + (result.requestCount ?? 0), 0),
      reportedUsage: sumUsage(results.map((result) => result.reportedUsage)),
      estimatedTokens: results.reduce((n, result) => n + (result.runtimeBudget?.estimatedTokens ?? 0), 0) },
    realModelValidation: { status: 'pending-manual', configuration: 'not-inspected', attemptedRequests: 0,
      reason: 'This offline matrix deliberately neither loads real model configuration/credentials nor calls real providers. Real-model quality, latency and billing still require a separately authorized manual run.' },
    scenarios: results
  }
  await json(path.join(directory, 'matrix.json'), report)
  console.log(`EVIDENCE ${path.join(directory, 'matrix.json')}`)
  process.exitCode = report.status === 'passed' ? 0 : 1
}

async function executeCase(opts) {
  const directory = path.resolve(opts.out)
  const entry = scenarios.find(({ id }) => id === opts.child)
  const startedAt = new Date().toISOString(), started = performance.now()
  // The shared loader only permits system-temporary storage, even when --out is a build directory.
  // Keep the live isolated root and a final evidence copy; neither is a production data directory.
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'pi24-f03-data-')), workspace = path.join(directory, 'workspace')
  await fs.mkdir(workspace, { recursive: true })
  Object.assign(process.env, { APPDATA: path.join(directory, 'appdata'), LOCALAPPDATA: path.join(directory, 'localappdata'), XUESHU_DATA_ROOT: data, XUESHU_DATA_DIR: data })
  const networkAttempts = [], configAttempts = [], fixtureFailures = [], requests = [], checkpoints = [], checks = [], outputs = [], failureReasons = [], domainResults = [], activeSessions = [], sessionEvidence = [], lifecycle = []
  const fixtureModel = { provider: 'app:f03-fixture', id: 'f03-deterministic-v1', api: 'openai-completions' }
  const cfg = {
    version: 3, providers: [], activeModel: { providerId: 'f03-fixture', modelId: fixtureModel.id },
    defaults: {}, llm: { providerId: 'f03-fixture', model: fixtureModel.id, baseUrl: 'http://127.0.0.1:9/v1', apiKey: '', apiFormat: 'openai', maxTokens: 1024, contextWindow: 128000, temperature: 0 },
    permission: 'full', workspace: { defaultRoot: workspace, roots: [workspace] }, project: workspace,
    runtime: { telemetry: false, tokenBudget: 2000000, maxTurns: 30, thinkingLevel: 'off', cacheRetention: 'none', transport: 'sse',
      sampling: '{}', samplingByThinking: '{}', steeringMode: 'one-at-a-time', followUpMode: 'one-at-a-time', cacheWarming: false, headers: '', remoteMode: false, remoteUrl: '', remoteToken: '' },
    media: {}, mcpServers: {}, network: { proxyUrl: '' }
  }
  const check = (label, condition, observed = null) => {
    checks.push({ label, passed: Boolean(condition), observed: clone(observed) })
    assert.ok(condition, label)
  }
  const saveEvidence = async (name, value) => {
    const file = path.join(directory, name)
    await json(file, value)
    return { path: file, sha256: hash(await fs.readFile(file)) }
  }
  const output = async (file, kind, content) => {
    const bytes = await fs.readFile(file)
    const result = { kind, path: file, bytes: bytes.length, sha256: hash(bytes), ...(content === undefined ? {} : { content }) }
    outputs.push(result)
    return result
  }
  const noteFailure = (kind, reason, evidence) => failureReasons.push({ kind, reason, expectedInScenario: true, evidence })
  let failure, finalContent = null, closeSession
  try {
    globalThis.fetch = (...args) => { networkAttempts.push(String(args[0])); throw new Error('F03 matrix forbids network') }
    for (const name of ['node:http', 'node:https', 'node:net', 'node:tls']) {
      const module = (await import(name)).default
      for (const method of ['request', 'get', 'connect', 'createConnection']) if (typeof module[method] === 'function') {
        module[method] = () => { networkAttempts.push(`${name}.${method}`); throw new Error('F03 matrix forbids sockets') }
      }
    }
    const { syncBuiltinESMExports } = await import('node:module')
    syncBuiltinESMExports()
    const { register, mock, srcPath } = await import('../tests/helpers/ts-loader.mjs')
    const { installFakeModel, FAKE_MODEL, until, seenText } = await import('../tests/helpers/fakeModel.mjs')
    register()
    // This replaces configuration itself, not domain persistence, tool implementations or runtime settlement.
    globalThis.__f03ConfigAttempts = configAttempts
    mock(srcPath('main', 'config.ts'), `
      import { promises as fs } from 'node:fs';
      export const dataDir = () => ${JSON.stringify(data)};
      export const ensureDataDir = () => fs.mkdir(dataDir(), { recursive: true });
      const forbidden = (...args) => { globalThis.__f03ConfigAttempts.push('credential/config access'); throw new Error('F03 matrix forbids production config/credentials') };
      export const loadConfig = forbidden, saveConfig = forbidden, llmFor = forbidden, resolveRef = forbidden;
    `)
    const fake = await installFakeModel()
    const { ACADEMIC_CONTRACT_MARKER } = await import('../src/pi/academicSummary.ts')
    const summaryContract = (context) => {
      const lastUser = [...(context?.messages ?? [])].reverse().find((message) => message.role === 'user')
      const text = typeof lastUser?.content === 'string' ? lastUser.content : (lastUser?.content ?? []).filter((part) => part.type === 'text').map((part) => part.text).join('\n')
      const from = text.lastIndexOf(ACADEMIC_CONTRACT_MARKER)
      if (from < 0) return null
      const start = from + ACADEMIC_CONTRACT_MARKER.length
      const end = text.indexOf('\nEND_HOST_ACADEMIC_SUMMARY_CONTRACT', start)
      assert.ok(end > start, 'real SDK academic summary request must contain a complete contract')
      return JSON.parse(text.slice(start, end))
    }
    fake.model = { ...FAKE_MODEL, ...fixtureModel, name: 'F03 deterministic substitute', contextWindow: 128000 }
    const rawStream = fake.stream
    fake.stream = (model, context, options = {}) => {
      const timer = performance.now()
      const record = { ordinal: requests.length + 1, startedAt: new Date().toISOString(),
        model: { provider: model.provider, id: model.id, api: model.api, contextWindow: model.contextWindow },
        caller: options.task === 'chat' ? 'agent' : 'domain-stream', purpose: summaryContract(context) ? 'compaction' : options.task === 'chat' ? 'conversation' : 'domain-stream', requestId: options.headers?.['x-workbench-request-id'] ?? null,
        systemPrompt: context?.systemPrompt ?? null, messages: clone(context?.messages ?? []),
        maxTokens: options.maxTokens ?? null, terminal: null, reportedUsage: null, durationMs: null }
      requests.push(record)
      const responder = fake.responder
      // A fixture assertion becomes an observable model error, never an unhandled
      // rejection inside the SDK's fire-and-forget stream runner.
      if (responder) fake.responder = (...args) => {
        try { return responder(...args) } catch (error) {
          fixtureFailures.push(errorInfo(error))
          return { error: `F03 fixture contract failed: ${error.message}` }
        }
      }
      let source
      try { source = rawStream(model, context, options) } finally { fake.responder = responder }
      return (async function* () {
        try {
          for await (const event of source) {
            if (event.type === 'done' || event.type === 'error') {
              const message = event.message ?? event.error
              record.terminal = { type: event.type, reason: event.reason ?? message?.stopReason ?? null, error: message?.errorMessage ?? null }
              record.reportedUsage = clone(message?.usage)
              record.output = clone(message?.content ?? [])
            }
            yield event
          }
        } finally { record.durationMs = performance.now() - timer }
      })()
    }
    const { ChatSession } = await import('../src/engine/session.ts')
    const { getTask, listTaskEvents } = await import('../src/main/taskRuns.ts')
    const { TaskRunStore } = await import('../src/main/taskStore.ts')
    const { writeSession, readSession } = await import('../src/main/store.ts')
    const { createPiSessionStore, PI_SESSION_BACKEND } = await import('../src/main/piSessionStore.ts')
    const piStore = createPiSessionStore({ dataDir: data })
    const messageText = (message) => typeof message?.content === 'string' ? message.content : (message?.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('\n')
    async function open(id, { tools = [], config = cfg, diskHandle, reopen = false } = {}) {
      // Deliberately no legacy history argument: only the disk manager can supply messages.
      const pi = diskHandle ?? (reopen ? await piStore.open(id) : await piStore.create(id, workspace))
      assert.ok(pi, `authoritative Pi history must exist for ${id}`)
      assert.equal(pi.manifest.sid, id)
      const done = [], toolsStarted = [], toolsEnded = [], confirmations = []
      let writer = Promise.resolve()
      const session = new ChatSession(config, { onDelta() {}, onToolStart: (value) => toolsStarted.push(clone(value)),
        onToolEnd: (value) => toolsEnded.push(clone(value)), onDone: (value) => done.push(clone(value)),
        onConfirm: async (value) => { confirmations.push(clone(value)); return true } },
      () => {}, undefined, [workspace], id, tools, '', '', {
        sessionManager: pi.manager,
        withWriter: (operation) => {
          const pending = writer.then(() => pi.withWriter(() => operation()))
          writer = pending.catch(() => {})
          return pending
        },
        flush: () => writer,
        close: () => pi.close(),
        fork: (input) => pi.fork(input),
      })
      const handle = { id, pi, session, done, toolsStarted, toolsEnded, confirmations }
      activeSessions.push(handle)
      await session.ready()
      // Keep request counts deterministic: the long-material case explicitly compacts through
      // the SDK; other cases do not trigger automatic thresholds or provider retries.
      session.high.settingsManager.applyOverrides({ compaction: { enabled: false }, retry: { enabled: false } })
      const inspected = session.inspect()
      check('session attaches the production disk manager', session.backend === PI_SESSION_BACKEND &&
        inspected.sdkSessionId === pi.manifest.sdkSessionId && inspected.leafId === pi.manifest.activeLeafId,
      { sessionId: id, generation: pi.generation, reopen, backend: inspected.backend, sdkSessionId: inspected.sdkSessionId, activeLeafId: inspected.leafId })
      lifecycle.push({ action: reopen ? 'reopen' : diskHandle ? 'attach-fork' : 'create', sessionId: id,
        generation: pi.generation, backend: inspected.backend, sdkSessionId: inspected.sdkSessionId, activeLeafId: inspected.leafId })
      return handle
    }
    async function close(handle) {
      if (handle.pi.isClosed) return
      if (handle.session.currentRun?.status === 'running') handle.session.abort()
      await handle.session.dispose() // includes SDK finalizers, TaskRun writes and the host writer barrier
      check('dispose waits for finalizers and closes the disk handle', handle.pi.isClosed,
        { sessionId: handle.id, generation: handle.pi.generation })
      lifecycle.push({ action: 'close', sessionId: handle.id, generation: handle.pi.generation,
        sdkSessionId: handle.pi.manifest.sdkSessionId, activeLeafId: handle.pi.manifest.activeLeafId, finalizersAwaited: true, closed: handle.pi.isClosed })
    }
    closeSession = close
    async function persistence(handle, label) {
      await handle.session.waitForIdle()
      const snapshot = await piStore.readSnapshot(handle.id)
      assert.ok(snapshot)
      const inspected = handle.session.inspect()
      check('checkpoint disk identity and active leaf agree with the runtime', inspected.backend === PI_SESSION_BACKEND &&
        snapshot.manifest.backend === PI_SESSION_BACKEND && inspected.sdkSessionId === snapshot.manifest.sdkSessionId &&
        inspected.leafId === snapshot.leafId && snapshot.manifest.activeLeafId === snapshot.leafId,
      { sessionId: handle.id, backend: inspected.backend, sdkSessionId: inspected.sdkSessionId, activeLeafId: snapshot.leafId })
      const comparableMessages = (messages) => JSON.parse(JSON.stringify(messages)).map((message) => {
        // SDK timestamps its invisible continue trigger separately when appending it.
        // Its payload must agree; all user/assistant/tool timestamps remain checked.
        if (message.role === 'custom' && message.customType === 'host.continue') delete message.timestamp
        return message
      })
      assert.deepEqual(comparableMessages(handle.session.messages), comparableMessages(snapshot.messages), 'runtime JSON messages must be the SDK active branch projection')
      const files = piStore.paths(handle.id)
      const sessionBytes = await fs.readFile(files.sessionFile), manifestBytes = await fs.readFile(files.manifestFile)
      check('committed SDK bytes and hash match the actual disk transcript', snapshot.manifest.committedBytes === sessionBytes.length &&
        snapshot.manifest.committedFingerprint === hash(sessionBytes))
      const row = { label, sessionId: handle.id, generation: handle.pi.generation, backend: snapshot.manifest.backend,
        sdkSessionId: snapshot.manifest.sdkSessionId, activeLeafId: snapshot.leafId, revision: snapshot.manifest.revision,
        forkedFrom: snapshot.manifest.forkedFrom ?? null,
        sessionFile: { path: files.sessionFile, bytes: sessionBytes.length, sha256: hash(sessionBytes) },
        manifestFile: { path: files.manifestFile, bytes: manifestBytes.length, sha256: hash(manifestBytes) },
        activeMessagesSha256: hash(JSON.stringify(snapshot.messages)), entries: snapshot.entries.length }
      // Preserve checkpoint bytes too: later turns legitimately append to the live SDK file.
      row.evidence = await saveEvidence(`pi-disk-${sessionEvidence.length + 1}.json`, {
        ...row, manifest: snapshot.manifest, sessionJsonl: sessionBytes.toString('utf8'), messages: snapshot.messages, entries: snapshot.entries })
      sessionEvidence.push(row)
      return row
    }
    async function checkpoint(handle, label) {
      const pi = await persistence(handle, label)
      const expected = clone(handle.session.currentRun)
      assert.ok(expected, 'a real TaskRun must exist')
      let saved, events
      await until(async () => {
        saved = await getTask(expected.id)
        events = await listTaskEvents(expected.id, 1000)
        return saved?.status === expected.status && saved?.eventCount === expected.eventCount && events.some((event) => event.seq === expected.eventCount)
      }, { label: 'F03 actual task snapshot and event checkpoint' })
      const reopened = await new TaskRunStore(path.join(data, 'tasks')).get(expected.id)
      assert.deepEqual(reopened, saved)
      const runtime = clone(handle.session.captureRuntimeState())
      const evidence = await saveEvidence(`checkpoint-${checkpoints.length + 1}.json`, { label, sessionId: handle.id, pi, run: saved, runtime, events, done: handle.done,
        confirmations: handle.confirmations, toolsStarted: handle.toolsStarted, toolsEnded: handle.toolsEnded })
      const transcript = await saveEvidence(`transcript-${checkpoints.length + 1}.json`, handle.session.messages)
      const row = { label, sessionId: handle.id, runId: saved.id, status: saved.status, error: saved.error ?? null,
        backend: pi.backend, sdkSessionId: pi.sdkSessionId, activeLeafId: pi.activeLeafId, piEvidence: pi.evidence,
        budget: clone(saved.budget), usage: clone(saved.usage), documentRefs: clone(saved.documentRefs ?? []), artifactRefs: clone(saved.artifactRefs ?? []), evidence, transcript }
      checkpoints.push(row)
      return { run: saved, runtime, evidence, transcript, pi }
    }
    const persistSession = async (handle) => {
      await handle.session.waitForIdle()
      const stamp = Date.now()
      const written = await writeSession({ id: handle.id, backend: PI_SESSION_BACKEND, title: 'F03 isolated acceptance', project: '', projectId: '', workspaceDir: workspace,
        pinned: false, archived: false, createdAt: stamp, updatedAt: stamp, lastMessageAt: stamp, messageCount: handle.session.messages.length,
        ui: [], messages: [], runtimeState: handle.session.captureRuntimeState() })
      assert.ok(written.ok)
      const sideFile = path.join(data, 'sessions', `${handle.id}.json`)
      const sideBytes = await fs.readFile(sideFile), sideRecord = JSON.parse(sideBytes)
      check('host Store disk side record has Pi backend and no messages property', sideRecord.backend === PI_SESSION_BACKEND && !Object.hasOwn(sideRecord, 'messages'),
        { path: sideFile, sha256: hash(sideBytes), keys: Object.keys(sideRecord) })
      const disk = await readSession(handle.id)
      assert.ok(disk)
      assert.deepEqual(JSON.parse(JSON.stringify(disk.messages)), handle.pi.readActiveMessages(), 'Store readback is only a projection of authoritative SDK disk history')
      await saveEvidence(`side-record-${handle.id}.json`, { path: sideFile, sha256: hash(sideBytes), record: sideRecord,
        projectionSha256: hash(JSON.stringify(disk.messages)), sdkSessionId: handle.pi.manifest.sdkSessionId, activeLeafId: handle.pi.manifest.activeLeafId })
      return sideRecord
    }
    async function reopen(handle, config = cfg) {
      const before = await persistence(handle, 'before closing for authoritative disk reopen')
      const side = await persistSession(handle)
      await close(handle)
      const reopened = await open(handle.id, { config, reopen: true })
      const after = await persistence(reopened, 'after authoritative disk reopen')
      check('disk reopen preserves SDK identity, active branch and transcript without Store messages',
        !Object.hasOwn(side, 'messages') && before.sdkSessionId === after.sdkSessionId && before.activeLeafId === after.activeLeafId &&
        before.activeMessagesSha256 === after.activeMessagesSha256 && handle.pi.generation !== reopened.pi.generation,
      { before, after })
      reopened.session.adoptRuntimeState(side.runtimeState)
      return reopened
    }
    const call = (name, args) => ({ toolCalls: [{ name, args }] })

    if (entry.id === 'long-material-reopen') {
      const material = path.join(workspace, 'long-material.txt'), findings = path.join(workspace, 'findings.txt')
      const lines = Array.from({ length: 1100 }, (_, index) => `SOURCE-LINE-${index}: descriptive material without causal claims; verify the original observation.`)
      lines[0] = 'SOURCE-BEGIN: F03 generated local evidence; never treat correlation as causation.'
      lines[550] = 'F03-MIDDLE-FACT: the sample contains exactly 24 households; causal effects remain unverified.'
      lines[1099] = 'SOURCE-END: cite f03-local-source; preserve the uncertainty statement.'
      await fs.writeFile(material, lines.join('\n'))
      await output(material, 'source-material')
      const first = await open('f03-long-source')
      let turn = 0
      const expected = '样本包含24户。来源：f03-local-source。因果效应尚未核实。'
      fake.responder = (_prompt, context) => {
        turn++
        if (turn === 1) return call('read_file', { path: material })
        if (turn === 2) {
          const source = first.session.messages.findIndex((message) => message.role === 'toolResult' && messageText(message).includes('F03-MIDDLE-FACT'))
          assert.ok(source >= 0)
          const offset = Math.max(0, JSON.stringify(first.session.messages[source]).indexOf('F03-MIDDLE-FACT') - 60)
          return call('read_context_source', { source, offset, limit: 500 })
        }
        if (turn === 3) {
          assert.match(seenText({ messages: context.messages }), /F03-MIDDLE-FACT.*24 households/)
          return call('write_file', { path: findings, content: expected })
        }
        return { text: 'Findings committed once. Resume by reading them.\n' + 'archived analysis '.repeat(6000) }
      }
      await first.session.prompt('F03-EARLY-CONSTRAINT: preserve source evidence and uncertainty; never repeat a completed write. Read the long source, verify the middle fact and save findings.')
      await checkpoint(first, 'long material read, paged middle and findings committed')
      check('long source actually exceeds one projected tool excerpt', (await fs.stat(material)).size > 16000)
      check('middle page tool really executed', first.toolsStarted.filter((tool) => tool.name === 'read_context_source').length === 1)
      check('findings match source facts and uncertainty', await fs.readFile(findings, 'utf8') === expected)
      // Keep a recent small tool transaction after the oversized source turn so SDK
      // retention has a real boundary; every entry is produced through the same runtime.
      fake.responder = null
      fake.queue = [call('read_file', { path: findings }), { text: 'READY-FOR-SDK-COMPACTION: saved findings verified; do not repeat write_file.' }]
      await first.session.prompt('Verify the saved findings once before compacting the original source turn.')
      const rawEntries = first.session.tree().filter((item) => item.type === 'message')
      const rawSourceHashes = new Map(rawEntries.map((item) => [item.id, hash(JSON.stringify(item.message))]))
      const beforeCompact = requests.length
      fake.responder = (_prompt, context) => {
        const contract = summaryContract(context)
        assert.ok(contract, 'explicit SDK compaction must dispatch the academic evidence contract')
        // The substitute copies host-owned evidence; this is not a quality claim about a real model.
        return { text: JSON.stringify({ contract, narrative: [] }) }
      }
      first.session.high.settingsManager.applyOverrides({ compaction: { reserveTokens: 2048, keepRecentTokens: 1000 } })
      const compacted = await first.session.compact('Preserve the early evidence constraint, completed write receipt and source readback provenance.')
      const compaction = first.session.tree().findLast((item) => item.type === 'compaction')
      check('explicit real SDK compaction persisted an academic evidence summary', Boolean(compacted) && Boolean(compaction) && requests.length > beforeCompact &&
        requests.slice(beforeCompact).every((request) => request.purpose === 'compaction'), { compacted, compaction, requests: requests.length - beforeCompact })
      // SDK may wrap split-turn output in its own headings. Validate the exact
      // accepted JSON response appears in that durable entry, rather than parsing its prose.
      const summaryResponses = requests.slice(beforeCompact).map((request) => request.output.filter((part) => part.type === 'text').map((part) => part.text).join('\n'))
      check('durable SDK summary contains every accepted academic contract response', summaryResponses.length > 0 &&
        summaryResponses.every((text) => compaction.summary.includes(text)) && compaction.summary.endsWith(summaryResponses.at(-1)),
      { compactionEntryId: compaction.id, summaryResponses: summaryResponses.length })
      const academic = JSON.parse(summaryResponses.at(-1))
      assert.deepEqual(Object.keys(academic).sort(), ['contract', 'narrative'])
      assert.deepEqual(academic.narrative, [])
      assert.deepEqual(academic.contract, summaryContract(requests.at(-1)), 'accepted summary must preserve the exact host request contract')
      const prefix = compaction.summary.slice(0, -summaryResponses.at(-1).length)
      check('summary JSON occupies the actual SDK summary boundary', prefix === '' || prefix.endsWith('**Turn Context (split turn):**\n\n'),
        { prefix, boundary: 'exact accepted terminal JSON at end of SDK entry' })
      const contract = academic.contract
      check('SDK summary records the actual raw entry IDs and hashes', contract.sources.length > 0 &&
        contract.sources.every((source) => rawSourceHashes.get(source.entryId) === source.sha256), contract.sources)
      check('SDK summary preserves early constraints and the completed write without verified-success invention',
        JSON.stringify(contract.goalsAndConstraints).includes('F03-EARLY-CONSTRAINT') &&
        contract.completedOperations.some((operation) => JSON.stringify(operation).includes('write_file') && operation.status === 'reported-success'), contract)
      await checkpoint(first, 'real SDK academic compaction committed before closing')
      const resumed = await reopen(first)
      check('SDK compaction entry survives disk reopen', resumed.session.tree().some((item) => item.id === compaction.id && item.type === 'compaction' && item.summary === compaction.summary))
      const beforeResume = requests.length
      fake.responder = null
      fake.queue = [call('read_file', { path: findings }), { text: expected }]
      await resumed.session.prompt('Reopen and verify the saved findings; preserve F03-EARLY-CONSTRAINT and do not repeat the completed write.')
      const saved = await checkpoint(resumed, 'SDK compacted context resumed from authoritative Pi disk history')
      check('disk-resumed task actually dispatched the verification request', requests.length > beforeResume && saved.run.status === 'done',
        { beforeResume, afterResume: requests.length, status: saved.run.status, done: resumed.done })
      check('early constraint and completed write reach resumed provider', seenText(requests[beforeResume]).includes('F03-EARLY-CONSTRAINT') && seenText(requests[beforeResume]).includes('write_file'))
      check('completed write is not replayed', [...first.toolsStarted, ...resumed.toolsStarted].filter((tool) => tool.name === 'write_file').length === 1)
      check('resumed final content is actually returned', resumed.done.at(-1)?.text === expected, resumed.done.at(-1))
      await output(findings, 'verified-findings', await fs.readFile(findings, 'utf8'))
      finalContent = resumed.done.at(-1).text
    }

    if (entry.id === 'history-branch') {
      const original = await open('f03-original-history')
      fake.queue = [{ text: 'FIRST-ANSWER: use only the original local evidence.' }]
      await original.session.prompt('FIRST-QUESTION: retain the original evidence constraint.')
      await checkpoint(original, 'first original turn')
      fake.queue = [call('list_dir', { path: workspace }), { text: 'ABANDONED-SECOND-ANSWER' }]
      await original.session.prompt('ABANDONED-SECOND-QUESTION')
      await checkpoint(original, 'second original turn with an actual tool receipt')
      await persistSession(original)
      const originalBytes = await fs.readFile(original.pi.sessionFile)
      const originalHash = hash(originalBytes)
      const abandonedIds = original.pi.readActiveMessages().filter((message) => message.role === 'toolResult').map((message) => message.toolCallId)
      const originalSdkId = original.pi.manifest.sdkSessionId
      const fork = await original.session.forkHistory({ sid: 'f03-history-branch' })
      await close(original)
      const branch = await open('f03-history-branch', { diskHandle: fork })
      const removed = await branch.session.rewindHistory(1)
      const start = requests.length
      fake.queue = [{ text: 'BRANCH-ANSWER: first evidence retained; abandoned turn excluded.' }]
      await branch.session.prompt('REPLACEMENT-SECOND-QUESTION: form an independent branch.')
      const saved = await checkpoint(branch, 'branched middle turn')
      const visible = seenText(requests[start])
      check('branch removed the later tool transaction', removed > 0 && abandonedIds.length === 1 && abandonedIds.every((id) => !visible.includes(id)), { removed, abandonedIds })
      check('branch retains the complete earlier turn', visible.includes('FIRST-QUESTION') && visible.includes('FIRST-ANSWER'))
      check('abandoned answers and instructions do not reach provider', !/ABANDONED-SECOND/.test(visible))
      check('SDK fork has independent identity and durable parent provenance', saved.pi.sdkSessionId !== originalSdkId &&
        saved.pi.forkedFrom?.sid === original.id && saved.pi.forkedFrom?.sdkSessionId === originalSdkId &&
        Boolean(saved.pi.forkedFrom?.entryId), saved.pi.forkedFrom)
      check('original persisted SDK transcript bytes are immutable after branching', hash(await fs.readFile(original.pi.sessionFile)) === originalHash, { originalHash })
      check('inactive SDK branch retains the abandoned answer and actual receipt', /ABANDONED-SECOND-ANSWER/.test(JSON.stringify(branch.session.tree())) &&
        abandonedIds.every((id) => JSON.stringify(branch.session.tree()).includes(id)))
      check('branch completed with actual content', saved.run.status === 'done' && branch.done.at(-1)?.text.startsWith('BRANCH-ANSWER'), branch.done.at(-1))
      const reopenedBranch = await reopen(branch)
      check('branch reopens the chosen prefix and preserves archived history', /BRANCH-ANSWER/.test(JSON.stringify(reopenedBranch.session.messages)) &&
        !/ABANDONED-SECOND/.test(JSON.stringify(reopenedBranch.session.messages)) && /ABANDONED-SECOND-ANSWER/.test(JSON.stringify(reopenedBranch.session.tree())))
      const reopenedOriginal = await open(original.id, { reopen: true })
      check('original disk reopen still exposes the original answer and tool receipt', /ABANDONED-SECOND-ANSWER/.test(JSON.stringify(reopenedOriginal.session.messages)) &&
        abandonedIds.every((id) => JSON.stringify(reopenedOriginal.session.messages).includes(id)))
      await persistence(reopenedOriginal, 'original branch reopened independently')
      finalContent = branch.done.at(-1).text
    }

    if (entry.id === 'cross-module-delivery') {
      const { createAcademicTaskTools, academicRef } = await import('../src/main/academicTaskTools.ts')
      const { createAcademicStateStore } = await import('../src/main/academicWorkflow.ts')
      const { newPaperDoc, readPaper } = await import('../src/main/paper.ts')
      const { readDoc } = await import('../src/main/translateDocs.ts')
      const { listSnippets } = await import('../src/main/snippets.ts')
      const { verifyArtifact } = await import('../src/main/artifactVerification.ts')
      const { default: mammoth } = await import('mammoth')
      const store = createAcademicStateStore(path.join(data, 'academic', 'f03-cross'))
      let handle
      const tools = createAcademicTaskTools({ cfg: cfg.llm, store, workingDirectory: workspace,
        chooseExport: async ({ defaultPath }) => defaultPath,
        executeApproved: (name, args, signal) => handle.session.executeApprovedTool(name, args, signal) })
      for (const tool of tools) {
        const execute = tool.execute
        tool.execute = async (...args) => {
          const began = performance.now(), value = await execute(...args)
          domainResults.push({ tool: tool.name, args: clone(args[1]), result: clone(value), durationMs: performance.now() - began })
          return value
        }
      }
      handle = await open('f03-cross-module', { tools })
      const source = 'The sample contains exactly 24 households. Causal effects remain unverified.'
      const translated = '样本恰好包含24户，因果效应尚未得到核实。'
      const paragraph = '样本恰好包含24户。来源：f03-local-source；因果效应尚未核实。'
      const latestRef = (type) => domainResults.flatMap(({ result }) => result.structuredContent?.refs ?? []).filter((ref) => ref.type === type).at(-1)
      let agentTurn = 0
      fake.responder = (prompt, context) => {
        if (requests.at(-1).caller === 'domain-stream') {
          assert.match(prompt, /24 households/)
          return { text: translated }
        }
        agentTurn++
        if (agentTurn === 1) return call('academic_save_document', { requestKey: 'f03-create-doc', ref: { type: 'doc', id: 'f03-source-doc', rev: 0 }, value: { name: 'F03 source', text: source, out: [] } })
        if (agentTurn === 2) return call('academic_translate', { requestKey: 'f03-translate', ref: latestRef('doc'), target: '中文' })
        if (agentTurn === 3) {
          assert.ok(JSON.stringify(context.messages).includes(translated))
          return call('academic_save_snippet', { requestKey: 'f03-evidence', ref: { type: 'snippet', id: 'f03-snippet', rev: 0 },
            value: { text: translated, original: source, source: { docId: 'f03-source-doc', url: 'f03-local-source' } } })
        }
        if (agentTurn === 4) return call('academic_save_document', { requestKey: 'f03-create-paper', ref: { type: 'paper', id: 'f03-paper', rev: 0 },
          value: { ...newPaperDoc('F03 evidence-backed delivery'), id: 'f03-paper', sections: [{ id: 'findings', title: 'Findings', level: 1, status: 'draft',
            content: opts['negative-control'] ? '错误产物：缺少样本和来源证据。' : paragraph, sources: [{ docId: 'f03-source-doc', segIndex: 0 }, { snippetId: 'f03-snippet' }] }] } })
        if (agentTurn === 5) return call('academic_export', { requestKey: 'f03-export', ref: latestRef('paper'), format: 'docx', expected: { includes: ['24户', 'f03-local-source', '尚未核实'] } })
        if (agentTurn === 6 && latestRef('artifact')) return call('academic_verify_artifact', { path: latestRef('artifact').id, expected: { includes: ['24户', 'f03-local-source', '尚未核实'] } })
        return { text: latestRef('artifact') ? '跨模块内容与DOCX产物已保存并回读核验。' : '导出内容核验失败，不能作为交付。' }
      }
      await handle.session.prompt('Translate the generated source, persist a source-linked snippet and paper, export a DOCX and verify its actual content. Unknown causal claims must remain unverified.')
      const saved = await checkpoint(handle, 'native cross-module commits and exported DOCX readback')
      const doc = await readDoc('f03-source-doc'), paper = await readPaper('f03-paper')
      const snippet = (await listSnippets()).find((value) => value.id === 'f03-snippet')
      finalContent = { assistant: handle.done.at(-1)?.text ?? '', translation: doc?.out ?? null, paper: paper?.sections[0]?.content ?? null }
      check('actual translation engine committed and reread the expected output', doc?.out[0] === translated, doc)
      check('source-linked snippet was really persisted', snippet?.source.docId === doc.id && snippet?.text === translated, snippet)
      const exportedResult = domainResults.find(({ tool }) => tool === 'academic_export')
      await saveEvidence('domain-results.json', domainResults)
      const exportPath = path.join(workspace, 'academic-paper-f03-paper.docx')
      if (exportedResult?.result.isError) {
        noteFailure('artifact-content-verification', messageText(exportedResult.result), { path: exportPath })
        const extracted = (await mammoth.extractRawText({ path: exportPath })).value
        await output(exportPath, 'rejected-docx', extracted)
        finalContent.exportedText = extracted
      }
      check('native export passed actual content verification', exportedResult && !exportedResult.result.isError, exportedResult?.result)
      check('paper body matches the source-grounded final content', paper?.sections[0].content === paragraph, paper)
      const artifact = saved.run.artifactRefs[0]
      check('reopened TaskRun retains committed typed domain/artifact refs', saved.run.documentRefs.some((ref) => ref.type === 'doc' && ref.id === doc.id) && saved.run.documentRefs.some((ref) => ref.type === 'paper' && ref.id === paper.id) && Boolean(artifact), { documentRefs: saved.run.documentRefs, artifactRefs: saved.run.artifactRefs })
      const verification = await verifyArtifact({ path: artifact.id, expected: { includes: ['24户', 'f03-local-source', '尚未核实'], sha256: artifact.rev }, workingDirectory: workspace })
      const extracted = (await mammoth.extractRawText({ path: artifact.id })).value
      const file = await output(artifact.id, 'verified-docx', extracted)
      check('independent DOCX bytes/hash/body verification passed', verification.ok && verification.sha256 === file.sha256 && extracted.includes(paragraph), verification)
      check('real translation stream is included in the measured provider request count', requests.filter((request) => request.caller === 'domain-stream').length === 1)
      const approvalEvents = (await listTaskEvents(saved.run.id, 1000)).filter((event) => event.type === 'approval')
      const mutationTools = ['academic_save_document', 'academic_translate', 'academic_save_snippet', 'academic_export']
      check('domain mutations retain real approval callbacks and persisted approval events', mutationTools.every((name) =>
        handle.confirmations.some((approval) => approval.name === name) && approvalEvents.some((event) => event.data?.tool === name && event.data?.ok === true)),
      { confirmations: handle.confirmations, approvalEvents })
      await saveEvidence('domain-readback.json', { doc, docRef: academicRef('doc', doc), snippet, paper, verification, extractedText: extracted })
      finalContent = { assistant: handle.done.at(-1)?.text, translation: doc.out, paper: paper.sections[0].content, exportedText: extracted }
    }

    if (entry.id === 'tool-failure-recovery') {
      const source = path.join(workspace, 'recovery-source.txt'), target = path.join(workspace, 'recovered.txt')
      await fs.writeFile(source, 'RECOVERY-EVIDENCE: sample=24; causal=unverified.')
      const handle = await open('f03-tool-recovery')
      fake.queue = [call('read_file', { path: path.join(workspace, 'does-not-exist.txt') }), call('read_file', { path: source }),
        call('write_file', { path: target, content: 'Recovered from real tool error: sample=24; causal=unverified.' }), { text: '已读取有效来源并完成恢复，缺失文件没有被当作成功。' }]
      await handle.session.prompt('Try the missing source, then recover using recovery-source.txt and save only verified findings.')
      const saved = await checkpoint(handle, 'real missing-file failure followed by successful tools')
      const failed = handle.session.messages.find((message) => message.role === 'toolResult' && message.isError)
      check('actual file tool failure reached the transcript and TaskRun', Boolean(failed) && saved.run.steps.some((step) => step.status === 'failed'), failed)
      check('next provider actually saw the tool failure', /不存在|ENOENT|失败|no such file/i.test(seenText(requests[1])))
      noteFailure('tool-error', messageText(failed), { checkpoint: saved.evidence.path, toolCallId: failed.toolCallId })
      const actual = await fs.readFile(target, 'utf8')
      check('recovery committed the exact verified content', actual === 'Recovered from real tool error: sample=24; causal=unverified.', actual)
      await output(source, 'recovery-source', await fs.readFile(source, 'utf8'))
      await output(target, 'recovered-content', actual)
      finalContent = { assistant: handle.done.at(-1)?.text, file: actual, taskStatus: saved.run.status }
    }

    if (entry.id === 'cancel-terminal') {
      let entered, release
      const enteredGate = new Promise((resolve) => { entered = resolve })
      const releaseGate = new Promise((resolve) => { release = resolve })
      const gate = { name: 'f03_read_gate', label: 'F03 read-only cancellation gate', description: 'Deterministic read-only synchronization gate; no real side effects.', replay: 'safe', readOnly: true,
        parameters: { type: 'object', properties: {}, required: [] }, execute: async (_id, _args, signal) => {
          entered()
          if (!signal?.aborted) signal?.addEventListener('abort', release, { once: true })
          else release()
          await releaseGate
          signal?.throwIfAborted()
          return { content: [{ type: 'text', text: 'gate released' }] }
        } }
      const handle = await open('f03-cancel', { tools: [gate] })
      fake.queue = [call('f03_read_gate', {}), { text: 'MUST NOT REQUEST AFTER CANCEL' }]
      const pending = handle.session.prompt('Enter the read-only gate and wait for cancellation.')
      try {
        await enteredGate
        check('cancelRun accepted the actual active task', handle.session.cancelRun() === true)
        await pending
      } finally { release() }
      const saved = await checkpoint(handle, 'cancelled terminal task persisted')
      const count = requests.length
      await assert.rejects(handle.session.continueRun(), /任务已结束|不能继续/)
      check('cancelled task cannot dispatch a continuation request', requests.length === count && saved.run.status === 'cancelled', { count, status: saved.run.status, done: handle.done })
      check('cancelled task has no claimed artifact', !saved.run.artifactRefs?.length && !saved.run.documentRefs?.length)
      const cancelEvent = (await listTaskEvents(saved.run.id, 1000)).find((event) => event.type === 'status' && event.data?.to === 'cancelled')
      check('cancellation reason is backed by the persisted event', Boolean(cancelEvent?.data?.reason), cancelEvent)
      noteFailure('user-cancelled', cancelEvent.data.reason, { checkpoint: saved.evidence.path, eventId: cancelEvent.id })
      finalContent = { taskStatus: saved.run.status, assistant: handle.done.at(-1)?.text ?? '', contentDisposition: 'No generated deliverable claimed after cancellation.' }
    }

    if (entry.id === 'budget-store-recovery') {
      const small = { ...cfg, runtime: { ...cfg.runtime, tokenBudget: 320 } }
      const first = await open('f03-budget-restart', { config: small })
      fake.queue = [call('list_dir', { path: workspace }), call('list_dir', { path: workspace })]
      await first.session.prompt('Run repeated local directory reads until the task budget pauses execution.')
      const paused = await checkpoint(first, 'budget exhausted task durably paused')
      check('two dispatched requests consume the actual 320 reported tokens', requests.length === 2 && paused.run.status === 'paused' && paused.runtime.budget.input + paused.runtime.budget.output === 320, paused.runtime.budget)
      noteFailure('budget-paused', first.done.at(-1)?.error ?? paused.run.error, { checkpoint: paused.evidence.path })
      const denied = await reopen(first, small)
      const restored = await denied.session.restoreTaskRun()
      const before = requests.length
      await denied.session.continueRun()
      check('store recovery retains run identity and exhausted continuation dispatches nothing', restored?.id === paused.run.id && requests.length === before, { restoredRunId: restored?.id, before, after: requests.length })
      await checkpoint(denied, 'reopened exhausted task remains paused without a request')
      const resumed = await reopen(denied, { ...cfg, runtime: { ...cfg.runtime, tokenBudget: 2000 } })
      await resumed.session.restoreTaskRun()
      fake.queue = [{ text: '原任务从持久化预算与工具记录恢复，已完成步骤没有重放。' }]
      await resumed.session.continueRun()
      const done = await checkpoint(resumed, 'same persisted run resumed with explicit larger fixture budget')
      check('same run completes with one new real request and no replayed tools', done.run.id === paused.run.id && done.run.status === 'done' && requests.length === before + 1 && resumed.toolsStarted.length === 0, { runId: done.run.id, status: done.run.status, requestCount: requests.length, newTools: resumed.toolsStarted })
      finalContent = resumed.done.at(-1)?.text
    }

    if (entry.id === 'usage-estimate') {
      const known = await open('f03-known-usage')
      fake.queue = [{ text: 'KNOWN-USAGE: cache read and write are reported separately.', usage: { input: 100, output: 40, cacheRead: 80, cacheWrite: 80, totalTokens: 300 } }]
      await known.session.prompt('Return the deterministic response with all four reported usage fields.')
      const cached = await checkpoint(known, 'reported input/output/cache usage')
      check('runtime retains real terminal usage including cache fields', usageKeys.every((key) => cached.runtime.budget[key] === requests[0].reportedUsage[key]) && cached.runtime.budget.estimatedTokens === 0, cached.runtime.budget)
      const estimated = await open('f03-estimated-usage')
      fake.queue = [{ text: 'ESTIMATED-USAGE: provider usage unavailable; do not invent billing tokens.', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } }]
      await estimated.session.prompt('Return a successful response whose terminal provider usage is unavailable.')
      const missing = await checkpoint(estimated, 'zero reported usage produces an explicit runtime estimate')
      check('zero provider usage remains zero and runtime estimate is separately positive', usageKeys.every((key) => missing.runtime.budget[key] === 0 && requests[1].reportedUsage[key] === 0) && missing.runtime.budget.estimatedTokens > 0, missing.runtime.budget)
      finalContent = { reported: known.done.at(-1)?.text, estimated: estimated.done.at(-1)?.text }
    }

    check('deterministic fixture contracts were satisfied', fixtureFailures.length === 0, fixtureFailures)
    check('scenario produced actual final content or an explicit cancellation disposition', finalContent !== null && finalContent !== undefined, finalContent)
    check('observed provider requests agree with the existing fake model helper', requests.length === fake.requests.length && requests.length > 0, { streamBoundary: requests.length, helper: fake.requests.length })
    check('every dispatched request has a terminal event and measured duration', requests.every((request) => request.terminal && Number.isFinite(request.durationMs) && request.durationMs >= 0))
    check('model identity was observed consistently at the dispatched request boundary', requests.every((request) => Object.entries(fixtureModel).every(([key, value]) => request.model[key] === value)), requests.map(({ model }) => model))
    let ledger = []
    await until(async () => {
      try { ledger = (await fs.readFile(path.join(data, 'pi', 'costs.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse) }
      catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error }
      return ledger.length === requests.length
    }, { label: 'F03 actual usage ledger append completion' })
    const reported = sumUsage(requests.map((request) => request.reportedUsage))
    check('SDK compaction attempts are charged once in the actual usage ledger', ledger.filter((receipt) => receipt.purpose === 'compaction').length ===
      requests.filter((request) => request.purpose === 'compaction').length,
    { ledger: ledger.filter((receipt) => receipt.purpose === 'compaction').length, observed: requests.filter((request) => request.purpose === 'compaction').length })
    check('actual ledger usage reconciles to observed terminal events', JSON.stringify(sumUsage(ledger)) === JSON.stringify(reported), { ledger: sumUsage(ledger), terminal: reported })
    const lastByRun = [...new Map(checkpoints.map((checkpoint) => [checkpoint.runId, checkpoint])).values()]
    const budgetRequests = lastByRun.reduce((sum, checkpoint) => sum + (checkpoint.budget?.requests ?? 0), 0)
    check('persisted task request budgets reconcile to agent requests without double-counting restore checkpoints', budgetRequests === requests.filter((request) => request.caller === 'agent').length, { budgetRequests, agentRequests: requests.filter((request) => request.caller === 'agent').length, allRequests: requests.length })
    for (const handle of activeSessions) if (!handle.pi.isClosed) await persistSession(handle)
    check('network and production credential/config access were never attempted', networkAttempts.length === 0 && configAttempts.length === 0, { networkAttempts, configAttempts })
    await saveEvidence('usage-ledger.json', ledger)
  } catch (error) {
    failure = errorInfo(error)
  } finally {
    // Preserve evidence; always await SDK/task finalizers and release every disk generation.
    const cleanupFailures = []
    for (const handle of activeSessions) {
      try { await closeSession(handle) } catch (error) { cleanupFailures.push({ sessionId: handle.id, generation: handle.pi.generation, ...errorInfo(error) }) }
    }
    if (cleanupFailures.length) failure ??= { name: 'CleanupError', message: 'Disk session finalization or close failed', errors: cleanupFailures }
    if (activeSessions.some((handle) => !handle.pi.isClosed)) failure ??= { name: 'CleanupError', message: 'A disk session handle remained open' }
    const retainedDataCopy = path.join(directory, 'data')
    try { await fs.cp(data, retainedDataCopy, { recursive: true, errorOnExist: true, force: false }) }
    catch (error) { failure ??= errorInfo(error) }
    const persistenceEvidence = await saveEvidence('pi-persistence.json', { backend: 'pi-session-manager', sessions: sessionEvidence, lifecycle, cleanupFailures, liveDataRoot: data, retainedDataCopy })
    const lastByRun = [...new Map(checkpoints.map((checkpoint) => [checkpoint.runId, checkpoint])).values()]
    const runtimeBudget = { scope: 'latest available checkpoint per distinct TaskRun; agent requests only',
      requests: lastByRun.reduce((sum, checkpoint) => sum + (checkpoint.budget?.requests ?? 0), 0),
      reportedUsage: sumUsage(lastByRun.map((checkpoint) => checkpoint.budget)),
      estimatedTokens: lastByRun.reduce((sum, checkpoint) => sum + (checkpoint.budget?.estimatedTokens ?? 0), 0) }
    const requestsEvidence = await saveEvidence('requests.json', requests)
    await saveEvidence('domain-results.json', domainResults)
    const report = { schemaVersion: 1, ...entry, mode: 'deterministic-model-substitute', status: failure ? 'failed' : 'passed',
      startedAt, completedAt: new Date().toISOString(), durationMs: performance.now() - started,
      negativeControl: opts['negative-control'] ?? null, modelIdentities: [...new Map(requests.map(({ model }) => [JSON.stringify(model), model])).values()],
      requestCount: requests.length, requestKinds: { agent: requests.filter((request) => request.caller === 'agent').length, domainStream: requests.filter((request) => request.caller === 'domain-stream').length,
        compaction: requests.filter((request) => request.purpose === 'compaction').length },
      reportedUsage: sumUsage(requests.map((request) => request.reportedUsage)), runtimeBudget,
      requestsEvidence, persistence: { backend: 'pi-session-manager', evidence: persistenceEvidence, sessions: sessionEvidence, lifecycle, cleanupFailures },
      checkpoints, failureReasons, finalContent, outputs, assertions: checks, fixtureFailures, failure: failure ?? null,
      isolation: { dataRoot: data, retainedDataCopy, workspace, productionConfigAccess: configAttempts, networkAttempts, realModelRequests: 0,
        substitutes: ['Models runtime via existing fakeModel helper', 'configuration and credential loader forbidden', ...(entry.id === 'cancel-terminal' ? ['read-only synchronization gate'] : [])] } }
    report.semanticFingerprint = hash(JSON.stringify({ id: entry.id, status: report.status, requests: report.requestCount,
      requestKinds: report.requestKinds, reportedUsage: report.reportedUsage, hasEstimatedTokens: (report.runtimeBudget?.estimatedTokens ?? 0) > 0,
      checkpointStatuses: checkpoints.map(({ status }) => status), finalContent }))
    await json(path.join(directory, 'result.json'), report)
    console.log(JSON.stringify({ id: entry.id, status: report.status, requestCount: report.requestCount, failure: report.failure }))
    process.exitCode = report.status === 'passed' ? 0 : 1
  }
}

try {
  const opts = options(process.argv.slice(2))
  if (opts.child) {
    if (!opts.out || !path.isAbsolute(opts.out)) throw new Error('Child execution requires an absolute --out directory')
    await executeCase(opts)
  } else await main(opts)
} catch (error) {
  console.error(JSON.stringify({ status: 'failed', failure: errorInfo(error) }))
  process.exitCode = 1
}
