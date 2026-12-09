import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { assertOfflineConfigEvidence, captureOfflineConfig, runOwnedProcess } from './verify-packaged-pointer-isolation.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const json = bytes => JSON.parse(bytes.toString('utf8'))
const stamp = value => {
  assert.equal(typeof value, 'string', 'Missing ISO timestamp')
  const time = Date.parse(value)
  assert.ok(Number.isFinite(time) && new Date(time).toISOString() === value, 'Invalid ISO timestamp')
  return time
}

/**
 * The no-provider fixture can gain exactly one initial model setting on activation.
 * This is an actual JSONL append, never a manifest-only repair or unchanged history.
 * No caller-controlled allowlist of entry types or manifest fields is accepted.
 */
export function verifyUpgradeHistory(before, after, { startedAt, finishedAt }) {
  for (const side of [before, after]) {
    for (const name of ['session', 'manifest', 'original']) assert.ok(Buffer.isBuffer(side[name]), `Missing raw ${name} bytes`)
  }
  assert.ok(after.original.equals(before.original), 'Retained legacy original bytes changed')
  const prior = json(before.manifest), next = json(after.manifest)
  const records = before.session.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line))
  assert.equal(records[0].type, 'session', 'Missing SDK session header')
  assert.equal(records[0].id, prior.sdkSessionId, 'SDK session identity mismatch')
  for (const [side, manifest] of [[before, prior], [after, next]]) {
    assert.equal(manifest.committedBytes, side.session.length, 'Manifest must commit the complete captured JSONL')
    assert.equal(manifest.committedFingerprint, sha(side.session), 'Manifest fingerprint differs from raw JSONL')
    assert.equal(manifest.import.originalFingerprint, sha(side.original), 'Manifest original fingerprint mismatch')
  }
  const fingerprint = (side, manifest) => ({
    bytes: side.session.length, snapshot: { revision: manifest.revision, fingerprint: sha(side.session) },
    leafId: manifest.activeLeafId, manifestSha256: sha(side.manifest), originalSha256: sha(side.original)
  })
  const result = {
    before: fingerprint(before, prior), after: fingerprint(after, next), originalBytesPreserved: true,
    existingHistoryBytesPreserved: true, appendedEntries: [], historyBytesUnchanged: before.session.equals(after.session)
  }
  if (result.historyBytesUnchanged) {
    assert.ok(before.manifest.equals(after.manifest), 'Unexplained manifest-only change')
    return { ...result, change: 'unchanged' }
  }
  assert.ok(before.session.at(-1) === 10 && after.session.length > before.session.length &&
    after.session.subarray(0, before.session.length).equals(before.session), 'Existing SDK history bytes changed or truncated')
  const suffix = after.session.subarray(before.session.length).toString('utf8')
  assert.ok(suffix.endsWith('\n') && suffix.split('\n').length === 2, 'Expected exactly one complete startup metadata entry')
  const entry = JSON.parse(suffix)
  assert.deepEqual(Object.keys(entry).sort(), ['id', 'modelId', 'parentId', 'provider', 'timestamp', 'type'].sort(), 'Unexpected startup entry fields')
  assert.equal(entry.type, 'model_change', 'Startup must not append messages, tools, branches or arbitrary metadata')
  assert.equal(entry.provider, 'custom', 'Unexpected no-provider fixture model')
  assert.equal(entry.modelId, '', 'Unexpected no-provider fixture model')
  assert.match(entry.id, /^[a-f0-9]{8}$/, 'Unexpected SDK entry ID')
  assert.ok(!records.some(record => record.id === entry.id), 'Startup reused an existing entry ID')
  assert.ok(!records.some(record => record.type === 'model_change'), 'Fixture already has a model; initialization append is unexplained')
  assert.equal(entry.parentId, prior.activeLeafId, 'Startup metadata must extend the exact previous active leaf')
  assert.equal(prior.activeLeafId, records.at(-1).id, 'Fixture leaf is not its durable last entry')
  const start = stamp(startedAt), finish = stamp(finishedAt), at = stamp(entry.timestamp), updated = stamp(next.updatedAt)
  assert.ok(start <= at && at <= updated && updated <= finish, 'Metadata timestamps are outside candidate startup')
  assert.ok(updated >= stamp(prior.updatedAt), 'Manifest time moved backwards')
  assert.deepEqual(next, { ...prior, revision: prior.revision + 1, activeLeafId: entry.id,
    committedBytes: after.session.length, committedFingerprint: sha(after.session), updatedAt: next.updatedAt },
  'Manifest changes exceed the one startup model append')
  return { ...result, change: 'initial-model-setting-appended', appendedEntries: [entry] }
}

function verifyRollbackProcessExit(exit, name) {
  assert.equal(exit?.code, 0, `${name} has no successful real process exit${exit?.error?.message ? `: ${exit.error.message}` : ''}`)
  assert.equal(exit.signal, null)
  assert.equal(exit.timedOut, false, `${name} timed out`)
  assert.equal(exit.error, null, `${name}: ${exit.error?.message}`)
  assert.ok(Number.isInteger(exit.pid) && exit.pid > 0)
  assert.equal(exit.ownership, 'windows-job', `${name} has no owned process tree`)
  assert.ok(Number.isSafeInteger(exit.timeoutMs) && exit.timeoutMs > 0 && exit.timeoutMs <= 60000)
  assert.equal(exit.jobDrain?.natural, true, `${name} has no natural Job drain`)
  assert.ok(Number.isFinite(exit.jobDrain.elapsedSinceLaunchMs) && exit.jobDrain.elapsedSinceLaunchMs >= 0 &&
    exit.jobDrain.elapsedSinceLaunchMs <= exit.timeoutMs, `${name} drained outside its original deadline`)
  assert.match(exit.process?.creationFileTime ?? '', /^\d+$/, 'Missing owned process creation identity')
  assert.equal(exit.process.pid, exit.pid)
  for (const observation of [exit.rootExit, exit.exit]) {
    assert.equal(observation?.pid, exit.pid)
    assert.equal(observation.creationFileTime, exit.process.creationFileTime)
    assert.equal(observation.running, false)
    assert.equal(observation.exitCode, 0)
  }
  assert.equal(exit.exit.activeProcesses, 0, `${name} still has owned descendants`)
  assert.ok(!exit.cleanupBefore && !exit.cleanupAfter && !exit.stopReason && !exit.cleanupErrors?.length,
    `${name} required forced cleanup`)
}

// Shared with process-backed chain tests. Every phase owns a fresh Job and keeps
// its launch/exit/output evidence, including startup, timeout and cleanup failure.
export async function launchRollbackProgram({ exe, args, env, root, prefix, configFile, timeoutMs = 60000 }) {
  assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60000, 'Rollback deadline must not exceed 60 seconds')
  // Program smokes always supply their isolated config; tool-only process doubles
  // may omit it. A missing preset would be re-enabled by production completion.
  const offlineBeforeLaunch = configFile ? await captureOfflineConfig(configFile, path.join(root, `${prefix}.offline-before-launch.json`)) : undefined
  if (configFile) {
    try { assertOfflineConfigEvidence(offlineBeforeLaunch) }
    catch (error) {
      await fs.writeFile(path.join(root, `${prefix}.exit.json`), JSON.stringify({ code: null, pid: null,
        offlineBeforeLaunch, error: { name: error.name, message: error.message }, launchRefused: true }, null, 2) + '\n', { flag: 'wx' })
      throw error
    }
  }
  const ownedRoot = path.join(root, `${prefix}.owned`)
  await fs.mkdir(ownedRoot)
  const exit = await runOwnedProcess({ exe, args, env, cwd: root, root: ownedRoot, timeoutMs })
  if (configFile) {
    exit.offlineBeforeLaunch = offlineBeforeLaunch
    try {
      exit.offlineAfterRelease = await captureOfflineConfig(configFile, path.join(root, `${prefix}.offline-after-release.json`))
      assertOfflineConfigEvidence(exit.offlineAfterRelease)
    }
    catch (error) {
      const detail = { name: error.name, message: error.message, stack: error.stack }
      if (exit.error) (exit.cleanupErrors ??= []).push(detail)
      else exit.error = detail
    }
  }
  for (const stream of ['stdout', 'stderr']) {
    const bytes = await fs.readFile(path.join(ownedRoot, `${stream}.log`)).catch(error => {
      if (error.code === 'ENOENT') return Buffer.alloc(0)
      throw error
    })
    await fs.writeFile(path.join(root, `${prefix}.${stream}.log`), bytes, { flag: 'wx' })
  }
  await fs.writeFile(path.join(root, `${prefix}.exit.json`), JSON.stringify(exit, null, 2) + '\n', { flag: 'wx' })
  verifyRollbackProcessExit(exit, prefix)
  return exit
}

export const rollbackPhaseOrder = ['upgrade', 'rollback', 'returnCandidate']

export function createRollbackPhases(hasCandidate) {
  return Object.fromEntries(rollbackPhaseOrder.map(name => [name,
    !hasCandidate && name !== 'rollback'
      ? { status: 'skip', reason: 'No --new-exe supplied; this is an old-program-only smoke, not a complete rollback chain' }
      : { status: 'pending' }]))
}

// Both the real packaged-program smoke and the process-backed contract tests use
// this sequencer. A failed or incompletely verified phase never starts the next.
export async function runRollbackProgramChain({ hasCandidate, phases, upgrade, rollback, returnCandidate, onPhase = async () => {} }) {
  const operations = { upgrade, rollback, returnCandidate }
  for (const name of rollbackPhaseOrder) {
    const phase = phases[name]
    assert.ok(phase, `Missing ${name} phase`)
    if (!hasCandidate && name !== 'rollback') {
      assert.equal(phase.status, 'skip')
      await onPhase(name, phase)
      continue
    }
    try {
      assert.equal(typeof operations[name], 'function', `Missing ${name} operation`)
      phase.status = 'running'
      phase.startedAt = new Date().toISOString()
      await onPhase(name, phase)
      const result = await operations[name]()
      assert.ok(result && typeof result === 'object', `${name} did not return verified evidence`)
      Object.assign(phase, result, { status: 'pass', finishedAt: new Date().toISOString() })
      await onPhase(name, phase)
    } catch (error) {
      phase.status = 'fail'
      phase.finishedAt = new Date().toISOString()
      phase.error = { message: error.message }
      for (const remaining of rollbackPhaseOrder.slice(rollbackPhaseOrder.indexOf(name) + 1)) {
        if (phases[remaining].status === 'pending') {
          phases[remaining] = { status: 'skip', reason: `${name} failed; subsequent program was not launched` }
          await onPhase(remaining, phases[remaining])
        }
      }
      await onPhase(name, phase)
      throw error
    }
  }
  return { completeChain: Boolean(hasCandidate), coverage: hasCandidate ? 'candidate-old-candidate' : 'old-program-only',
    status: hasCandidate ? 'pass-with-editing-unsupported' : 'partial-with-editing-unsupported' }
}

// Synthetic history only: a settled estimated receipt is a durable budget floor.
// Seed that floor before startup so exact preservation assertions do not mistake
// legitimate receipt recovery (the old fixture's 7 -> 27) for a new request.
export function createRollbackTaskAccounting(runId, receipt) {
  assert.equal(receipt?.status, 'settled', 'Rollback accounting requires a settled historical receipt')
  assert.equal(receipt.usage?.estimated, true, 'Rollback historical receipt must remain explicitly synthetic/estimated')
  const tokens = Object.fromEntries(['input', 'output', 'cacheRead', 'cacheWrite'].map(key => {
    const value = receipt.usage[key]
    assert.ok(Number.isSafeInteger(value) && value >= 0, `Invalid rollback historical ${key}`)
    return [key, value]
  }))
  const estimatedTokens = Object.values(tokens).reduce((sum, value) => sum + value, 0)
  assert.ok(estimatedTokens > 0, 'Nonempty historical estimate required')
  return { usage: { ...tokens, cost: 0.125 },
    budget: { runId, requests: 2, ...tokens, estimatedTokens } }
}

export function verifyRollbackTaskAccounting(before, after) {
  assert.deepEqual(after?.usage, before.usage, `Rollback changed historical usage for ${before.id}`)
  assert.deepEqual(after?.budget, before.budget, `Rollback changed historical budget for ${before.id}`)
}

const contentOnly = files => files.map(({ path, size, sha256 }) => ({ path, size, sha256 }))

// Startup acquires/releases one SDK writer lease even when it appends no entry,
// then persists the same host projection. Bind the exact captured bytes to their
// tree hashes; only one revision/time commit and the exact backup rotation are
// admissible. No caller-supplied field/path allowlist is accepted.
export function verifyReturnedMetadata(before, after, startup) {
  const allowed = { sessions: new Set(), sdkFiles: new Set() }
  const result = { host: 'unchanged', sdk: 'unchanged' }
  if (!before.metadata && !after.metadata) return { allowed, result }
  assert.ok(before.metadata && after.metadata, 'Missing raw return metadata')
  const sid = before.metadata.sid
  assert.match(sid, /^[\w-]+$/, 'Invalid return metadata session ID')
  assert.equal(after.metadata.sid, sid)
  const names = { host: ['sessions', `${sid}.json`], backup: ['sessions', `${sid}.json.bak`],
    manifest: ['sdkFiles', path.join(sid, 'manifest.json')], session: ['sdkFiles', path.join(sid, 'session.jsonl')],
    original: ['sdkFiles', path.join(sid, 'legacy.original.json')] }
  const capture = state => Object.fromEntries(Object.entries(names).map(([name, [tree, file]]) => {
    const encoded = state.metadata[name]
    assert.equal(typeof encoded, 'string', `Missing raw ${name}`)
    const bytes = Buffer.from(encoded, 'base64')
    assert.equal(bytes.toString('base64'), encoded, `Invalid raw ${name} encoding`)
    const entry = state[tree].find(item => item.path === file)
    assert.ok(entry, `Missing captured ${name} file`)
    assert.equal(entry.size, bytes.length, `Raw ${name} size differs from captured tree`)
    assert.equal(entry.sha256, sha(bytes), `Raw ${name} hash differs from captured tree`)
    return [name, { bytes, entry }]
  }))
  const prior = capture(before), next = capture(after)
  for (const name of ['session', 'original']) {
    assert.ok(next[name].bytes.equals(prior[name].bytes), `Returned candidate changed authoritative ${name} bytes`)
    assert.deepEqual(next[name].entry, prior[name].entry, `Returned candidate changed authoritative ${name} metadata`)
  }
  const manifests = [json(prior.manifest.bytes), json(next.manifest.bytes)]
  const hosts = [json(prior.host.bytes), json(next.host.bytes)]
  for (const [index, side] of [prior, next].entries()) {
    assert.equal(hosts[index].id, sid)
    assert.equal(hosts[index].backend, 'pi-session-manager')
    assert.equal(manifests[index].sid, sid)
    assert.equal(manifests[index].committedBytes, side.session.bytes.length)
    assert.equal(manifests[index].committedFingerprint, sha(side.session.bytes))
    assert.equal(manifests[index].import.originalFingerprint, sha(side.original.bytes))
  }
  const checkTime = (previous, current, fileTime) => {
    const start = stamp(startup?.startedAt), finish = stamp(startup?.finishedAt)
    assert.ok(Number.isFinite(previous) && Number.isFinite(current) && current >= previous &&
      start <= current && current <= finish && start <= fileTime && fileTime <= finish,
    'Return metadata timestamp is outside the process or moved backwards')
  }
  if (!next.host.bytes.equals(prior.host.bytes)) {
    const [a, b] = hosts
    assert.ok(Number.isSafeInteger(a.rev) && a.rev >= 1)
    const expected = { ...a, updatedAt: b.updatedAt, rev: a.rev + 1 }
    assert.deepEqual(b, expected, 'Returned host changes exceed one revision/time commit')
    assert.ok(next.host.bytes.equals(Buffer.from(JSON.stringify(expected, null, 2))), 'Returned host serialization differs')
    checkTime(a.updatedAt, b.updatedAt, next.host.entry.mtimeMs)
    assert.ok(next.backup.bytes.equals(prior.host.bytes), 'Returned host backup is not the exact prior primary')
    assert.deepEqual(next.backup.entry, { ...prior.host.entry, path: names.backup[1] }, 'Returned host backup rotation changed prior bytes or mtime')
    allowed.sessions.add(names.host[1]); allowed.sessions.add(names.backup[1])
    result.host = { change: 'single-revision-time-commit', beforeRev: a.rev, afterRev: b.rev,
      beforeSha256: sha(prior.host.bytes), afterSha256: sha(next.host.bytes), exactPreviousPrimaryBackup: true }
  } else {
    assert.deepEqual(next.host.entry, prior.host.entry, 'Unexplained host mtime rewrite')
    assert.deepEqual(next.backup, prior.backup, 'Unexplained host backup change')
  }
  if (!next.manifest.bytes.equals(prior.manifest.bytes)) {
    const [a, b] = manifests
    assert.ok(Number.isSafeInteger(a.revision) && a.revision >= 1)
    const expected = { ...a, revision: a.revision + 1, updatedAt: b.updatedAt }
    assert.deepEqual(b, expected, 'Returned SDK manifest changes exceed one revision/time commit')
    assert.ok(next.manifest.bytes.equals(Buffer.from(JSON.stringify(expected, null, 2) + '\n')), 'Returned manifest serialization differs')
    checkTime(stamp(a.updatedAt), stamp(b.updatedAt), next.manifest.entry.mtimeMs)
    allowed.sdkFiles.add(names.manifest[1])
    result.sdk = { change: 'single-revision-time-commit', beforeRevision: a.revision, afterRevision: b.revision,
      beforeSha256: sha(prior.manifest.bytes), afterSha256: sha(next.manifest.bytes), historyBytesAndMtimesUnchanged: true }
  } else assert.deepEqual(next.manifest.entry, prior.manifest.entry, 'Unexplained SDK manifest mtime rewrite')
  return { allowed, result }
}

export function verifyReturnedExport(beforeFiles, afterFiles, before, after, startup) {
  verifyReturnedMetadata(before, after, startup)
  assert.deepEqual(afterFiles.map(file => file.name), beforeFiles.map(file => file.name), 'Returned export file inventory changed')
  for (const name of ['host.json', 'manifest.json', 'session.jsonl', 'legacy.original.json']) {
    assert.equal(beforeFiles.filter(file => file.name === name).length, 1, `Missing or duplicate exported ${name}`)
  }
  for (const [index, previous] of beforeFiles.entries()) {
    const current = afterFiles[index]
    for (const file of [previous, current]) assert.equal(sha(Buffer.from(file.bytesBase64, 'base64')), file.sha256, 'Exported bytes/hash disagree')
    const metadata = { 'host.json': 'host', 'manifest.json': 'manifest' }[previous.name]
    if (metadata) {
      assert.equal(previous.bytesBase64, before.metadata[metadata], 'Export baseline differs from raw pre-process state')
      assert.equal(current.bytesBase64, after.metadata[metadata], 'Returned export differs from raw post-process state')
    } else assert.deepEqual(current, previous, `Returned export changed ${previous.name}`)
  }
  return { completeReadableExportUnchanged: isDeepStrictEqual(afterFiles, beforeFiles),
    completeReadableExportPreserved: true, exportMetadataOnlyChanges: beforeFiles.filter((file, index) =>
      file.sha256 !== afterFiles[index].sha256).map(file => file.name) }
}

export function verifyReturnedState(before, after, { startup } = {}) {
  const trees = ['sessions', 'sdkFiles', 'attachments', 'workspaceFiles', 'taskFiles', 'ledgerFiles']
  for (const side of [before, after]) {
    for (const name of trees) {
      assert.ok(Array.isArray(side[name]), `Missing ${name} tree`)
      const names = new Set()
      for (const file of side[name]) {
        assert.equal(typeof file.path, 'string')
        assert.ok(!names.has(file.path), `Duplicate ${name} path`)
        names.add(file.path)
        assert.match(file.sha256, /^[a-f0-9]{64}$/)
        assert.ok(Number.isFinite(file.size) && file.size >= 0)
        assert.ok(Number.isFinite(file.mtimeMs))
      }
    }
    assert.ok(side.sessions.length && side.sdkFiles.length, 'Empty session/SDK fixture cannot prove preservation')
    assert.ok(side.attachments.length && side.workspaceFiles.length, 'Missing physical attachment fixtures')
    assert.ok(side.ledgerFiles.some(file => file.path === 'costs.jsonl') &&
      side.ledgerFiles.some(file => /^requests[\\/][a-f0-9-]+\.json$/.test(file.path)), 'Missing nonempty historical ledger/receipt fixture')
    assert.ok(side.taskFiles.length >= 6, 'Missing TaskRun/event files')
    assert.ok(Array.isArray(side.tasks) && side.tasks.length === 3 && new Set(side.tasks.map(task => task.id)).size === 3, 'Expected three distinct fixture TaskRuns')
    assert.ok(side.taskEvents && typeof side.taskEvents === 'object', 'Missing task events')
    for (const task of side.tasks) {
      assert.ok(task.usage?.input > 0 && task.budget?.requests > 0, 'Nonzero historical usage/budget fixture required')
      assert.ok(['paused', 'plan'].includes(task.status), 'Returned candidate must not run or finish a fixture task')
      assert.ok(Array.isArray(side.taskEvents[task.id]), `Missing events for ${task.id}`)
      assert.ok(!side.taskEvents[task.id].some(event => ['resume', 'step_start', 'step_end', 'tool_end'].includes(event.type)), 'Task replay observed')
    }
  }
  const metadata = verifyReturnedMetadata(before, after, startup)
  for (const name of trees.filter(name => name !== 'taskFiles')) {
    assert.deepEqual(after[name].map(file => file.path), before[name].map(file => file.path), `Returned candidate changed ${name} file inventory`)
    const unchanged = files => files.filter(file => !metadata.allowed[name]?.has(file.path))
    assert.deepEqual(unchanged(after[name]), unchanged(before[name]), `Returned candidate changed ${name} bytes or mtimes`)
  }
  assert.deepEqual(contentOnly(after.taskFiles), contentOnly(before.taskFiles), 'Returned candidate changed TaskRun/event file bytes')
  assert.deepEqual(after.tasks, before.tasks, 'Returned candidate changed TaskRun, usage or budget')
  assert.deepEqual(after.taskEvents, before.taskEvents, 'Returned candidate replayed or changed task events')
  assert.deepEqual(after.hostAnnotations, before.hostAnnotations, 'Returned candidate changed attachments or unknown host/UI annotations')
  assert.ok(before.hostAnnotations?.unknownHost && Array.isArray(before.hostAnnotations?.unknownUi) && before.hostAnnotations.unknownUi.length > 0 &&
    Array.isArray(before.hostAnnotations?.attachments) && before.hostAnnotations.attachments.length > 0, 'Missing unknown host/UI and attachment fixtures')
  assert.deepEqual(after.unknownSdkRecords, before.unknownSdkRecords, 'Returned candidate changed unknown SDK records')
  assert.ok(Array.isArray(before.unknownSdkRecords) && before.unknownSdkRecords.length > 0, 'Missing unknown SDK record fixture')
  const rewrites = after.taskFiles.filter((file, index) => file.mtimeMs !== before.taskFiles[index].mtimeMs)
    .map(file => ({ path: file.path, sha256: file.sha256 }))
  return { completeSdkTreeUnchanged: isDeepStrictEqual(after.sdkFiles, before.sdkFiles),
    sessionsBytesAndMtimesUnchanged: isDeepStrictEqual(after.sessions, before.sessions),
    sdkHistoryBytesAndMtimesUnchanged: true, hostSessionDataPreserved: true, startupMetadata: metadata.result,
    attachmentBytesAndMtimesUnchanged: true,
    workspaceBytesAndMtimesUnchanged: true, unknownHostUiAndSdkRecordsPreserved: true, taskRunBytesUnchanged: true,
    syntheticHistoricalUsageAndBudgetPreserved: true, tasksNotReplayed: true, requestAndUsageLedgerUnchanged: true,
    ledgerFileCount: before.ledgerFiles.length, taskMtimeOnlyRewrites: rewrites }
}

// Consumers must request complete-chain acceptance explicitly; an old-only smoke
// is useful evidence but must never turn an M24/H05 full-chain gate green.
export function acceptRollbackEvidence(evidence, { requireCompleteChain = true } = {}) {
  assert.equal(evidence.schemaVersion, 2, 'Three-stage evidence schema required')
  const hasCandidate = evidence.coverage === 'candidate-old-candidate'
  assert.ok(hasCandidate || evidence.coverage === 'old-program-only', 'Unknown rollback coverage')
  assert.equal(evidence.completeChain, hasCandidate, 'Inconsistent complete-chain claim')
  if (requireCompleteChain) assert.ok(hasCandidate, 'Complete candidate -> old -> candidate chain required')
  assert.equal(evidence.status, hasCandidate ? 'pass-with-editing-unsupported' : 'partial-with-editing-unsupported')
  assert.equal(evidence.compatibility?.status, 'unsupported', 'Old editing must remain explicitly unsupported')
  assert.equal(evidence.compatibility?.code, 'OLD_PROGRAM_PI_EDIT_UNSUPPORTED')
  assert.equal(evidence.version?.package, '0.9.37')
  let previousFinish = -Infinity
  for (const name of rollbackPhaseOrder) {
    const phase = evidence.phases?.[name]
    assert.ok(phase, `Missing ${name} phase evidence`)
    if (!hasCandidate && name !== 'rollback') { assert.equal(phase.status, 'skip'); continue }
    assert.equal(phase.status, 'pass', `${name} did not pass`)
    const start = stamp(phase.startedAt), finish = stamp(phase.finishedAt)
    assert.ok(start >= previousFinish && finish >= start, 'Program phases overlap or are out of order')
    previousFinish = finish
    verifyRollbackProcessExit(phase.exit, name)
    let offlineTime = start
    for (const checkpoint of ['offlineBeforeLaunch', 'offlineAfterRelease']) {
      const offline = phase.exit[checkpoint]
      assertOfflineConfigEvidence(offline)
      assert.equal(path.resolve(offline.configFile), path.resolve(evidence.data, 'config.json'), 'Offline snapshot must use the shared isolated configuration')
      const capturedAt = stamp(offline.capturedAt)
      assert.ok(capturedAt >= offlineTime && capturedAt <= finish, 'Offline capture is outside its phase or out of order')
      offlineTime = capturedAt
    }
    assert.equal(phase.data, evidence.data, 'Program phases must share the same isolated data')
    assert.equal(phase.programVersion, name === 'rollback' ? '0.9.37' : evidence.upgrade?.packageVersion)
    assert.equal(phase.formalPointerUnchanged, true, `${name} has no pointer integrity check`)
    for (const test of ['faux', 'compat', 'codemode']) assert.equal(phase.selftests?.[test]?.ok, true, `${name} ${test} failed`)
    assert.equal(phase.realModelRequests, 0)
    assert.equal(phase.outboundProxyAttempts, 0)
    assert.equal(phase.tasksNotReplayed, true)
    if (name !== 'rollback') {
      assert.equal(phase.highLevel?.ok, true)
      assert.equal(phase.highLevel?.realModelRequests, 0)
    }
  }
  for (const name of ['formalPointerBytesUnchanged', 'formalPointerHashAndMtimeUnchanged', 'formalProgramHashAndMtimeUnchanged', 'copiedProgramHashAndMtimeUnchanged']) assert.equal(evidence.checks?.[name], true, `Missing ${name}`)
  if (hasCandidate) {
    for (const name of ['candidateSourceHashAndMtimeUnchanged', 'candidateCopiedHashAndMtimeUnchanged']) assert.equal(evidence.checks?.[name], true, `Missing ${name}`)
    assert.notEqual(evidence.upgrade?.packageVersion, '0.9.37')
    assert.match(evidence.upgrade?.asarSha256, /^[a-f0-9]{64}$/)
    assert.match(evidence.upgrade?.exeSha256, /^[a-f0-9]{64}$/)
    assert.equal(evidence.phases.upgrade.asarSha256, evidence.upgrade.asarSha256)
    assert.equal(evidence.phases.upgrade.exeSha256, evidence.upgrade.exeSha256)
    assert.equal(evidence.phases.returnCandidate.install, evidence.phases.upgrade.install, 'Return must use the same copied candidate installation')
    assert.equal(evidence.phases.returnCandidate.asarSha256, evidence.upgrade.asarSha256, 'Returned program differs from upgraded candidate')
    assert.equal(evidence.phases.returnCandidate.exeSha256, evidence.upgrade.exeSha256, 'Returned executable differs from upgraded candidate')
    for (const name of ['sdkHistoryBytesAndMtimesUnchanged', 'hostSessionDataPreserved', 'attachmentBytesAndMtimesUnchanged',
      'workspaceBytesAndMtimesUnchanged', 'unknownHostUiAndSdkRecordsPreserved', 'taskRunBytesUnchanged',
      'syntheticHistoricalUsageAndBudgetPreserved', 'tasksNotReplayed', 'requestAndUsageLedgerUnchanged']) {
      assert.equal(evidence.phases.returnCandidate.checks?.[name], true, `Missing return verification: ${name}`)
    }
    const returned = evidence.phases.returnCandidate
    if (returned.startup) assert.ok(stamp(returned.startup.startedAt) >= stamp(returned.startedAt) &&
      stamp(returned.startup.finishedAt) <= stamp(returned.finishedAt), 'Return startup window is outside its phase')
    const returnChecks = verifyReturnedState(returned.before, returned.after, { startup: returned.startup })
    for (const [name, value] of Object.entries(returnChecks)) assert.deepEqual(returned.checks?.[name], value, `Return verification differs: ${name}`)
    if (returned.before.metadata) {
      assert.ok(returned.exports, 'Missing raw returned export evidence')
      const exportChecks = verifyReturnedExport(returned.exports.before, returned.exports.after, returned.before, returned.after, returned.startup)
      for (const [name, value] of Object.entries(exportChecks)) assert.deepEqual(returned.checks?.[name], value, `Return export verification differs: ${name}`)
    }
    for (const name of ['originalBytesPreserved', 'activeAndInactiveHistoryPreserved', 'completeReadableExportPreserved']) {
      assert.equal(returned.checks?.[name], true, `Missing return verification: ${name}`)
    }
  }
  assert.ok(!evidence.error && !evidence.integrityError, 'Rollback evidence contains an error')
  return { accepted: true, completeChain: hasCandidate, coverage: evidence.coverage, editing: 'unsupported', realModelRequests: 0 }
}

// Read-only offline acceptance. Old-only results require explicit opt-in.
// node scripts/pi-program-rollback-history.mjs --accept <absolute result.json> [--allow-partial]
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2)
    assert.ok((args.length === 2 || (args.length === 3 && args[2] === '--allow-partial')) &&
      args[0] === '--accept' && path.isAbsolute(args[1]), 'Use --accept <absolute result.json> [--allow-partial]')
    const evidence = JSON.parse(await fs.readFile(args[1], 'utf8'))
    console.log(JSON.stringify(acceptRollbackEvidence(evidence, { requireCompleteChain: args[2] !== '--allow-partial' }), null, 2))
  } catch (error) {
    console.error(JSON.stringify({ accepted: false, error: error.message }))
    process.exitCode = 1
  }
}
