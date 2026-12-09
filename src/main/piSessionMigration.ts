import { promises as fs } from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { serialize } from './atomic'
import { createPiSessionStore, PiSessionStoreError, mapLegacyMessagesForPi, readableLegacyMessages } from './piSessionStore'
import type { SessionRecord, PiSessionRollbackExpectation, rollbackPiSessionRecord } from './store'
import type { TaskRun } from '../shared/taskRun'
import { uiConsistentWith, uiFromTranscript, userTurnsOf, transcriptUserTurnsOf } from '../shared/transcriptUi'

export interface PiSessionMigrationRequest {
  sessionId: string
  /** Export is read-only and includes every SDK branch, including post-migration history. */
  action?: 'convert' | 'export-readable' | 'rollback'
  /** Rollback is never implicit; use the exact hashes from a reviewed conversion/export. */
  expected?: PiSessionRollbackExpectation
}
export interface PiSessionMigrationArchive {
  format: 'heimao-pi-readable-v1'
  sessionId: string
  files: { name: string; sha256: string; bytesBase64: string }[]
  /** Unavailable when SDK validation fails; raw files are still returned. */
  activeMessages?: unknown[]
  readability: {
    hostJson: 'valid' | 'invalid' | 'missing'
    originalJson: 'valid' | 'invalid' | 'missing'
    manifestJson: 'valid' | 'invalid' | 'missing'
    sdkSnapshot: 'valid' | 'invalid'
  }
  limitations: string[]
}
export interface PiSessionMigrationResult {
  ok: boolean
  sessionId: string
  status: 'converted' | 'already-pi' | 'exported' | 'rolled-back' | 'rejected' | 'failed' | 'committed-needs-review'
  phase: 'preflight' | 'import' | 'verify' | 'commit' | 'export' | 'rollback'
  code?: string
  error?: string
  source?: { rev: number; sha256: string }
  hostRev?: number
  hostSha256?: string
  sdk?: { revision: number; sha256: string; originalSha256?: string }
  /** No runtime or UI is switched by this endpoint. Open the session explicitly afterwards. */
  requiresReopen: boolean
  preservation: string[]
  limitations: string[]
  archive?: PiSessionMigrationArchive
}
export interface PiSessionMigrationServices {
  dataDir: string
  readSession(id: string): Promise<SessionRecord | null>
  writeSession(record: SessionRecord, expectRev: number): Promise<{ ok: boolean; rev: number }>
  rollbackSession?: typeof rollbackPiSessionRecord
  listTasks(id: string): Promise<TaskRun[]>
  /** Must synchronously reject active sessions, owners, pending approvals and switching. */
  assertBoundary(id: string): void
}

const preservation = [
  'Exact source bytes retained in legacy.original.json; never restore them over SDK history.',
  'Messages imported only through PiSessionStore.importLegacy; SDK JSONL is the single history authority.',
  'UI (including attachment references), model selection, source and other host metadata retained verbatim or conversion rejected.',
  'Only disabledTools runtime state is supported; queued/context/budget/codemode or unknown runtime fields are rejected.',
  'No model requests, tools, attachment reads, runtime activation or automatic legacy replay.'
]
const limitations = [
  'No UI/runtime switch: explicitly reopen after a successful commit.',
  'export-readable returns exact original, host metadata, manifest and complete SDK JSONL plus a readable active projection; attachment references are retained, external files and task records are not bundled.',
  'Legacy notice entries are stored as versioned SDK custom notice messages; the readable export restores their original notice fields without dispatching any notification or model action.',
  'Explicit rollback requires reviewed host rev and host/SDK/original hashes, an idle runtime, and no new SDK messages or entries; SDK history and the exact pre-rollback host bytes remain retained.',
  'IPC serializes activation/new/fork/resume against migration and rejects existing runtime owners; all model/tool execution remains outside this endpoint.',
  'Nonzero legacy fork usage requires an exact branchAt/parent-prefix proof; legacy.parent.original.json retains that evidence and is included in readable exports. Unverifiable boundaries are refused without rewriting history or settling requests.'
]
const hash = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
function reject(code: string, message: string): never { throw new PiSessionStoreError(code, message) }
function revision(record: Record<string, unknown>): number {
  const rev = record.rev ?? 0
  if (!Number.isSafeInteger(rev) || Number(rev) < 0) reject('INVALID_SOURCE', 'Source rev must be a nonnegative integer')
  return Number(rev)
}
function parseSource(bytes: Buffer, sid: string): SessionRecord {
  let record: unknown
  try { record = JSON.parse(bytes.toString('utf8')) } catch { reject('INVALID_SOURCE', 'Source is not valid JSON; no backup fallback was attempted') }
  if (!object(record) || record.id !== sid) reject('INVALID_SOURCE', 'Source ID does not match the explicitly requested sessionId')
  revision(record)
  if (record.backend !== undefined && record.backend !== 'legacy' && record.backend !== 'pi-session-manager') reject('UNSUPPORTED_BACKEND', 'Unknown source backend')
  return record as unknown as SessionRecord
}
function validateLegacy(record: SessionRecord): void {
  if (!Array.isArray(record.messages) || !Array.isArray(record.ui)) reject('INVALID_SOURCE', 'Source messages and UI must be arrays')
  if (record.schemaVersion !== undefined && ![1, 2].includes(record.schemaVersion)) reject('UNSUPPORTED_SOURCE', 'Only legacy schema versions 1 and 2 can be converted')
  if (typeof record.workspaceDir !== 'string' || !path.isAbsolute(record.workspaceDir)) reject('CWD_REQUIRED', 'An explicit absolute workspaceDir is required; no config default is read')
  if (record.model !== undefined && record.model !== null && (!object(record.model) || typeof record.model.providerId !== 'string' || typeof record.model.modelId !== 'string')) reject('UNSUPPORTED_MODEL', 'Invalid model selection; no replacement model is selected')
  if (record.runtimeState !== undefined) {
    if (!object(record.runtimeState) || Object.keys(record.runtimeState).some((key) => key !== 'disabledTools') ||
        (record.runtimeState.disabledTools !== undefined && (!Array.isArray(record.runtimeState.disabledTools) || !record.runtimeState.disabledTools.every((name) => typeof name === 'string')))) {
      reject('UNSUPPORTED_RUNTIME', 'Runtime state other than disabledTools needs explicit migration semantics')
    }
  }
  const pending = new Map<string, string>()
  const seen = new Set<string>()
  for (const raw of record.messages) {
    if (!object(raw) || typeof raw.role !== 'string') reject('INVALID_MESSAGE', 'Malformed source message')
    if (raw.role === 'assistant' && Array.isArray(raw.content)) for (const block of raw.content) {
      if (object(block) && block.type === 'toolCall') {
        if (typeof block.id !== 'string' || typeof block.name !== 'string' || seen.has(block.id)) reject('UNCERTAIN_TOOL_CALLS', 'Tool call IDs must be unique and complete')
        seen.add(block.id); pending.set(block.id, block.name)
      }
    }
    if (raw.role === 'toolResult') {
      if (typeof raw.toolCallId !== 'string' || pending.get(raw.toolCallId) !== raw.toolName) reject('UNCERTAIN_TOOL_CALLS', 'Tool result has no matching unresolved call/name')
      pending.delete(raw.toolCallId)
    }
  }
  if (pending.size) reject('DANGLING_TOOL_CALLS', `Unresolved tool calls: ${[...pending.keys()].join(', ')}`)
  const validUi = record.ui.every((row) => object(row) && typeof row.id === 'string' && ['user', 'assistant'].includes(String(row.role)) && typeof row.content === 'string' &&
    row.streaming !== true && Array.isArray(row.tools) && row.tools.every((tool) => object(tool) && typeof tool.id === 'string' && typeof tool.name === 'string' && ['done', 'error'].includes(String(tool.status))))
  if (!validUi || userTurnsOf(record.ui) > transcriptUserTurnsOf(record.messages) || !same(uiConsistentWith(record.ui, record.messages), record.ui)) {
    reject('UI_REQUIRES_REVIEW', 'Store projection would change UI fields or drop rows; source and attachment references retained, conversion refused')
  }
}

/** Explicit, isolated-data-capable orchestration. Construction never reads config or creates a runtime. */
export async function migratePiSession(request: PiSessionMigrationRequest, services: PiSessionMigrationServices): Promise<PiSessionMigrationResult> {
  const sid = typeof request?.sessionId === 'string' ? request.sessionId : ''
  const result: PiSessionMigrationResult = { ok: false, sessionId: sid, status: 'rejected', phase: 'preflight', requiresReopen: true, preservation: [...preservation], limitations: [...limitations] }
  let committed = false
  try {
    if (!/^[a-zA-Z0-9_-]{1,160}$/.test(sid) || (request.action !== undefined && !['convert', 'export-readable', 'rollback'].includes(request.action))) reject('INVALID_REQUEST', 'Provide an explicit valid sessionId and supported action')
    if (request.action === 'rollback' && (!request.expected || !Number.isSafeInteger(request.expected.hostRev) || request.expected.hostRev < 0 ||
        ![request.expected.hostSha256, request.expected.sdkSha256, request.expected.originalSha256].every((value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)))) reject('INVALID_REQUEST', 'Rollback requires an explicit host revision and host/SDK/original SHA-256 values')
    if (!services.dataDir || !path.isAbsolute(services.dataDir)) reject('INVALID_DATA_DIR', 'An explicit absolute data directory is required')
    const file = path.join(services.dataDir, 'sessions', `${sid}.json`)
    const sdk = createPiSessionStore({ dataDir: services.dataDir })
    // Same key and reentrant lock used by Store CAS: host writes cannot interleave
    // between the raw-byte snapshot, import, verification and backend commit.
    return await serialize(file, async () => {
      const boundary = async () => {
        services.assertBoundary(sid)
        if (request.action !== 'export-readable') {
          // TaskRunStore.list intentionally tolerates corrupt records for the task UI;
          // conversion must not mistake unreadable pending work for an empty list.
          const taskRoot = path.join(services.dataDir, 'tasks')
          let taskFiles: string[] = []
          try { taskFiles = await fs.readdir(taskRoot) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
          for (const name of taskFiles.filter((name) => name.endsWith('.json'))) {
            let raw: unknown
            try { raw = JSON.parse(await fs.readFile(path.join(taskRoot, name), 'utf8')) } catch { reject('TASK_STATE_UNCERTAIN', 'Unreadable task record; conversion cannot prove this session is idle') }
            if (!object(raw) || typeof raw.sessionId !== 'string' || typeof raw.status !== 'string') reject('TASK_STATE_UNCERTAIN', 'Malformed task record; conversion refused')
            if (raw.sessionId === sid && !['done', 'cancelled'].includes(raw.status)) reject('OPEN_TASK', 'Task is unresolved or resumable')
          }
          const runs = await services.listTasks(sid)
          // paused/failed are resumable even when all recorded steps look complete.
          if (runs.some((run) => run.sessionId !== sid || !['done', 'cancelled'].includes(run.status))) reject('OPEN_TASK', 'An active, planned, paused, failed or unknown task can still resume; cancel/finish it before migration')
        }
        services.assertBoundary(sid)
      }
      await boundary()
      if (request.action === 'rollback') {
        if (!services.rollbackSession) reject('ROLLBACK_UNAVAILABLE', 'The host has not wired the explicit safe rollback service')
        result.phase = 'rollback'
        const restored = await services.rollbackSession(sid, request.expected!, boundary)
        if (!restored.ok) reject('CAS_CONFLICT', 'Host refused the reviewed rollback snapshot')
        committed = true
        result.hostRev = restored.rev; result.hostSha256 = restored.sha256
        result.ok = true; result.status = 'rolled-back'
        return result
      }
      if (request.action === 'export-readable') {
        result.phase = 'export'
        const unlock = await sdk.lock(sid)
        try {
          await boundary()
          const paths = sdk.paths(sid)
          const files: PiSessionMigrationArchive['files'] = []
          for (const [name, filename] of [
            ['host.json', file], ['legacy.original.json', paths.originalFile], ['manifest.json', paths.manifestFile], ['session.jsonl', paths.sessionFile],
            ['legacy.parent.original.json', path.join(paths.directory, 'legacy.parent.original.json')]
          ]) {
            try {
              const bytes = await fs.readFile(filename)
              files.push({ name, sha256: hash(bytes), bytesBase64: bytes.toString('base64') })
            } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
          }
          const receiptRoot = path.join(paths.directory, 'rollback-preserved')
          let receipts: string[] = []
          try { receipts = await fs.readdir(receiptRoot) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
          for (const name of receipts.filter((name) => /^[a-f0-9]{64}\.json$/.test(name)).sort()) {
            const bytes = await fs.readFile(path.join(receiptRoot, name))
            files.push({ name: `rollback-preserved/${name}`, sha256: hash(bytes), bytesBase64: bytes.toString('base64') })
          }
          const hostFile = files.find((entry) => entry.name === 'host.json')
          if (hostFile) {
            result.hostSha256 = hostFile.sha256
            try {
              const host = parseSource(Buffer.from(hostFile.bytesBase64, 'base64'), sid)
              result.hostRev = revision(host as unknown as Record<string, unknown>)
            } catch { /* Raw export remains available even when metadata is damaged. */ }
          }
          const jsonState = (name: string): 'valid' | 'invalid' | 'missing' => {
            const entry = files.find((entry) => entry.name === name)
            if (!entry) return 'missing'
            try { JSON.parse(Buffer.from(entry.bytesBase64, 'base64').toString('utf8')); return 'valid' } catch { return 'invalid' }
          }
          // Set the raw archive before SDK validation. Even invalid SDK bytes are
          // available for explicit review, never repaired/replayed by this API.
          result.archive = { format: 'heimao-pi-readable-v1', sessionId: sid, files,
            readability: { hostJson: jsonState('host.json'), originalJson: jsonState('legacy.original.json'), manifestJson: jsonState('manifest.json'), sdkSnapshot: 'invalid' },
            limitations: [...limitations, 'JSON readability is syntactic only. SDK snapshot validity includes manifest, parent chain and retained-original fingerprint validation.'] }
          const snapshot = await sdk.readSnapshot(sid)
          if (!snapshot?.manifest.import) reject('NOT_IMPORTED', 'No retained legacy import exists for this session; any available raw files are attached for review')
          if (files.find((entry) => entry.name === 'session.jsonl')?.sha256 !== snapshot.snapshot.fingerprint ||
              files.find((entry) => entry.name === 'legacy.original.json')?.sha256 !== snapshot.manifest.import.originalFingerprint ||
              (snapshot.manifest.import.inheritedUsage && files.find((entry) => entry.name === 'legacy.parent.original.json')?.sha256 !==
                snapshot.manifest.import.inheritedUsage.parentOriginalFingerprint)) reject('HISTORY_CHANGED', 'SDK export changed while reading; raw bytes attached without claiming a readable projection')
          await boundary()
          result.archive.activeMessages = readableLegacyMessages(snapshot.messages)
          result.archive.readability.sdkSnapshot = 'valid'
          result.sdk = { revision: snapshot.snapshot.revision, sha256: snapshot.snapshot.fingerprint, originalSha256: snapshot.manifest.import.originalFingerprint }
          result.ok = true; result.status = 'exported'
          return result
        } finally { await unlock() }
      }
      const sourceBytes = await fs.readFile(file)
      const source = parseSource(sourceBytes, sid)
      const sourceRev = revision(source as unknown as Record<string, unknown>)
      result.source = { rev: sourceRev, sha256: hash(sourceBytes) }
      const unchanged = async () => {
        if (!sourceBytes.equals(await fs.readFile(file))) reject('SOURCE_CHANGED', 'Source bytes/hash or rev changed; neither original nor SDK history was overwritten')
      }
      if (source.backend === 'pi-session-manager') {
        result.phase = 'verify'
        // Do not call importLegacy on this path, even when SDK data is broken.
        const snapshot = await sdk.readSnapshot(sid)
        if (!snapshot) reject('SESSION_NOT_FOUND', 'Pi history missing; original is available only for explicit read/export, never automatic replay')
        await unchanged(); await boundary()
        result.sdk = { revision: snapshot.snapshot.revision, sha256: snapshot.snapshot.fingerprint, originalSha256: snapshot.manifest.import?.originalFingerprint }
        result.ok = true; result.status = 'already-pi'; result.hostRev = sourceRev; result.hostSha256 = hash(sourceBytes)
        return result
      }
      validateLegacy(source)
      const sdkMessages = mapLegacyMessagesForPi(source.messages)
      result.phase = 'import'
      const existing = await sdk.readSnapshot(sid)
      if (existing && (existing.manifest.import?.originalFingerprint !== hash(sourceBytes) || existing.manifest.cwd !== source.workspaceDir)) {
        reject('SOURCE_CHANGED', 'Interrupted import belongs to different source bytes, rev or workspace; SDK history retained for explicit export')
      }
      const handle = await sdk.importLegacy({ sid, cwd: source.workspaceDir, messages: source.messages, sourcePath: file, sourceFormatVersion: source.schemaVersion ?? 2 })
      handle.close()
      const unlock = await sdk.lock(sid)
      try {
        result.phase = 'verify'
        const snapshot = await sdk.readSnapshot(sid)
        if (!snapshot?.manifest.import || snapshot.manifest.import.originalFingerprint !== hash(sourceBytes) || snapshot.manifest.import.status !== 'complete') reject('IMPORT_MISMATCH', 'Imported original does not match source snapshot')
        result.sdk = { revision: snapshot.snapshot.revision, sha256: snapshot.snapshot.fingerprint, originalSha256: snapshot.manifest.import.originalFingerprint }
        // A retry may find new SDK messages/branches. Never replay or overwrite them,
        // nor silently project legacy UI against that newer history.
        if (snapshot.entries.some((entry) => entry.type !== 'message') || !same(snapshot.messages, sdkMessages) ||
            !same(snapshot.entries.map((entry) => entry.type === 'message' ? entry.message : null), sdkMessages) || snapshot.entries.length !== source.messages.length) reject('SDK_HISTORY_ADVANCED', 'SDK history has advanced since import; export/review it before committing the host backend')
        await unchanged(); await boundary()
        result.phase = 'commit'
        const saved = await services.writeSession({ ...source, backend: 'pi-session-manager' }, sourceRev)
        if (!saved.ok) reject('CAS_CONFLICT', `Host CAS refused revision ${sourceRev}; current rev is ${saved.rev}`)
        committed = true
        result.hostRev = saved.rev
        // The verified exact import prefix supplies identity. Every annotation is
        // still compared; only the deliberate legacy -> SDK identity bridge changes.
        const projected = uiFromTranscript(snapshot.uiMessages)
        const expectedUi = uiConsistentWith(source.ui.map((raw, index) => ({
          ...(raw as Record<string, unknown>), id: projected[index].id, entryId: projected[index].entryId
        })), snapshot.uiMessages, { authoritative: true })
        const readback = await services.readSession(sid)
        if (!readback || readback.backend !== 'pi-session-manager' || readback.rev !== saved.rev || !same(readback.messages, snapshot.messages) || !isDeepStrictEqual(JSON.parse(JSON.stringify(readback.ui)), JSON.parse(JSON.stringify(expectedUi)))) reject('COMMIT_REVIEW_REQUIRED', 'Host commit completed but readback differs; SDK and original retained, no rollback attempted')
        const committedBytes = await fs.readFile(file)
        const committedHost = parseSource(committedBytes, sid)
        if (committedHost.backend !== 'pi-session-manager' || committedHost.rev !== saved.rev) reject('COMMIT_REVIEW_REQUIRED', 'Host bytes differ after commit; review before any rollback')
        result.hostSha256 = hash(committedBytes)
        services.assertBoundary(sid)
        result.ok = true; result.status = 'converted'
        return result
      } finally { await unlock() }
    })
  } catch (error) {
    if ((error as { rollbackCommitted?: boolean }).rollbackCommitted) {
      committed = true
      result.hostRev = (error as { hostRev?: number }).hostRev
      result.hostSha256 = (error as { hostSha256?: string }).hostSha256
    }
    result.code = (error as { code?: string }).code ?? 'MIGRATION_FAILED'
    result.error = error instanceof Error ? error.message : String(error)
    if (!committed && result.phase === 'commit') {
      // writeSession may have durably renamed the host file before throwing.
      // Report uncertainty honestly and never compensate by restoring legacy.
      try {
        const disk = parseSource(await fs.readFile(path.join(services.dataDir, 'sessions', `${sid}.json`)), sid)
        if (disk.backend === 'pi-session-manager') { committed = true; result.hostRev = disk.rev }
      } catch { /* The caller must explicitly inspect/export an uncertain commit. */ }
    }
    result.status = committed ? 'committed-needs-review' : result.phase === 'preflight' ? 'rejected' : 'failed'
    return result
  }
}
