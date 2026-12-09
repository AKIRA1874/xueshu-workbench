import { promises as fs } from 'fs'
import { createHash } from 'node:crypto'
import path from 'path'
import { dataDir } from './config'
import { moveToTrash } from './trash'
import { readJsonMemo, readJsonRecover, removeWithBackup, serialize, stageBytesWrite, writeJsonAtomic, writeTextAtomic } from './atomic'
import { invalidateIndex } from './indexCache'
import { createPiSessionStore, PiSessionStoreError, mapLegacyMessagesForPi } from './piSessionStore'
import type { PiSessionReadSnapshot } from './piSessionStore'
import { uiConsistentWith, uiFromTranscript } from '../shared/transcriptUi'

export const PI_SESSION_RECORD_VERSION = 3

export interface SessionMeta {
  id: string
  title: string
  project: string
  /** 归属的项目实体（projects.json 里的 id），空串表示未归类 */
  projectId: string
  /** 这条任务的工作目录；空串表示走全局默认目录 */
  workspaceDir: string
  /** 这条任务临时指定的模型；空表示跟随默认对话模型 */
  model?: { providerId: string; modelId: string } | null
  pinned: boolean
  archived: boolean
  createdAt: number
  updatedAt: number
  /** 最后一条对话消息的时间；任务列表按它排序，改配置/改名不改变顺序 */
  lastMessageAt: number
  messageCount: number
  /** Independent forks keep their parent relationship across restarts. */
  parentId?: string
  branchAt?: { parentMessageId?: string; userTurnIndex?: number; userCount?: number }
}

export interface SessionRecord extends SessionMeta {
  /** Missing on historical records; only explicit pi records resolve SDK history by id. */
  backend?: 'legacy' | 'pi-session-manager'
  schemaVersion?: number
  /** Compatibility projection. Pi records never persist this array in the host side record. */
  messages: unknown[]
  /** 界面层消息（含工具运行记录），原样返回给渲染进程 */
  ui: unknown[]
  /** Entry-keyed annotations/references only, retained even when the UI cache is rebuilt. */
  uiReferences?: Record<string, Record<string, unknown>>
  /** Unbound annotations and opaque product records retained for review. Conflicting source IDs may repeat. */
  uiUnboundReferences?: Array<{ sourceUiId: string; reference: Record<string, unknown> }>
  /** 条件写版本号：写入方带上自己读到的那一版，盘上更新就不覆盖 */
  rev?: number
  runtimeState?: unknown
}

function sessionsDir(): string {
  return path.join(dataDir(), 'sessions')
}

function sessionPath(id: string): string {
  return path.join(sessionsDir(), `${id.replace(/[^a-zA-Z0-9_-]/g, '')}.json`)
}

function piStore() { return createPiSessionStore({ dataDir: dataDir() }) }

// Only verified Pi side metadata may be used as an in-process last-good value.
// The durable SDK directory, not this cache, fences legacy backup recovery.
const lastPiMetadata = new Map<string, SessionRecord>()
async function optionalText(file: string): Promise<string | null> {
  try { return await fs.readFile(file, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}
function metadataOf(text: string | null, id: string): SessionRecord | null {
  if (text === null) return null
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) && value.id === id ? value as SessionRecord : null
  } catch { return null }
}
/** Never let readJsonRecover restore a legacy .bak over a possibly committed Pi record. */
async function readStoredRecord(id: string, memo = false): Promise<SessionRecord | null> {
  const file = sessionPath(id)
  return serialize(file, async () => {
    const files = piStore().paths(id)
    let piEvidence = false
    try { await fs.stat(files.directory); piEvidence = true } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (!piEvidence) {
      if (memo) return readJsonMemo<SessionRecord>(file)
      return (await readJsonRecover<SessionRecord>(file)).data
    }
    const raw = await optionalText(file)
    const primary = metadataOf(raw, id)
    if (primary?.backend === 'pi-session-manager') {
      lastPiMetadata.set(file, primary)
      return primary
    }
    // A failed/prepared import must leave its complete legacy primary readable.
    // This is an explicit primary read, never a backup/cache-based downgrade.
    if (primary && (primary.backend === undefined || primary.backend === 'legacy') && Array.isArray(primary.messages) && Array.isArray(primary.ui)) return primary
    const backupText = await optionalText(`${file}.bak`)
    const backup = metadataOf(backupText, id)
    if (backup?.backend === 'pi-session-manager') {
      await writeTextAtomic(file, backupText!, { bak: false })
      lastPiMetadata.set(file, backup)
      return backup
    }
    // New Pi histories are created before their very first host side record.
    if (raw === null && backupText === null && !lastPiMetadata.has(file)) {
      try { await fs.stat(files.originalFile) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
    }
    const cached = lastPiMetadata.get(file)
    if (cached && backupText === null) return cached
    if (cached && backup === null) return cached
    throw new PiSessionStoreError('PI_METADATA_RECOVERY_REQUIRED', 'Pi history exists but host metadata is damaged/missing; legacy backup recovery is forbidden. Use explicit read/export; no source or SDK history was overwritten')
  })
}

function validUiRows(value: unknown): value is Array<Record<string, unknown>> {
  return Array.isArray(value) && value.every((raw) => {
    if (!raw || typeof raw !== 'object') return false
    const row = raw as { id?: unknown; role?: unknown; content?: unknown; tools?: unknown }
    return typeof row.id === 'string' && ['user', 'assistant'].includes(String(row.role)) &&
      typeof row.content === 'string' && Array.isArray(row.tools) && row.tools.every((tool) =>
        tool && typeof tool === 'object' && typeof tool.id === 'string' && typeof tool.name === 'string' &&
        ['running', 'done', 'error'].includes(String(tool.status)))
  })
}

/** Do not duplicate transcript text, model tool arguments/results or draft state in the reference index. */
function uiReference(row: Record<string, unknown>): Record<string, unknown> {
  const { id: _id, entryId: _entryId, role: _role, content: _content, tools, streaming: _streaming,
    error: _error, interrupted: _interrupted, ...reference } = row
  const toolReferences = Array.isArray(tools) ? tools.filter((tool) =>
    tool && typeof tool === 'object' && !Array.isArray(tool) && typeof tool.id === 'string').map((tool) => {
    const { name: _name, args: _args, status: _status, preview: _preview, ...annotation } = tool
    return annotation
  }).filter((tool) => Object.keys(tool).length > 1) : []
  return { ...reference, ...(toolReferences.length ? { tools: toolReferences } : {}) }
}

/** Merge annotations by canonical toolCallId without dropping a neighbouring tool's receipt. */
function mergeUiReference(previous: Record<string, unknown> | undefined, next: Record<string, unknown>): Record<string, unknown> {
  const tools = new Map<string, Record<string, unknown>>()
  for (const reference of [previous, next]) {
    for (const raw of Array.isArray(reference?.tools) ? reference.tools : []) {
      if (raw && typeof raw === 'object' && typeof raw.id === 'string') tools.set(raw.id, { ...tools.get(raw.id), ...raw })
    }
  }
  return { ...previous, ...next, ...(tools.size ? { tools: [...tools.values()] } : {}) }
}

/** Import is the one explicit legacy identity bridge, verified against the exact retained SDK prefix. */
async function importedPiUi(snapshot: PiSessionReadSnapshot): Promise<Array<{ sourceUiId: string; row: Record<string, unknown> }>> {
  if (!snapshot.manifest.import) return []
  const original = JSON.parse(await fs.readFile(piStore().paths(snapshot.manifest.sid).originalFile, 'utf8'))
  if (!original || !Array.isArray(original.messages) || !validUiRows(original.ui)) return []
  const imported = mapLegacyMessagesForPi(original.messages)
  const prefix = snapshot.entries.slice(0, imported.length)
  if (prefix.length !== imported.length || prefix.some((entry, index) =>
    entry.type !== 'message' || JSON.stringify(entry.message) !== JSON.stringify(imported[index]))) return []
  const legacy = uiFromTranscript(original.messages)
  if (legacy.length !== original.ui.length || legacy.some((row, index) =>
    row.role !== original.ui[index].role || row.content !== original.ui[index].content)) return []
  const bound = uiFromTranscript(prefix.map((entry) => entry.type === 'message' ? { ...entry.message, entryId: entry.id } : {}))
  return bound.map((row, index) => ({ sourceUiId: String(original.ui[index].id),
    row: { ...original.ui[index], id: row.id, entryId: row.entryId } }))
}

async function piUiProjection(value: unknown, snapshot: PiSessionReadSnapshot,
  references?: SessionRecord['uiReferences'], unbound?: SessionRecord['uiUnboundReferences']
): Promise<{ ui: unknown[]; uiReferences: NonNullable<SessionRecord['uiReferences']>; uiUnboundReferences: NonNullable<SessionRecord['uiUnboundReferences']> }> {
  // One malformed cached row must not discard valid, identity-bound attachments on its neighbours.
  const cachedRows = Array.isArray(value) ? value : []
  const ui = cachedRows.filter((row): row is Record<string, unknown> => validUiRows([row]))
  // Conflicting rows can share a renderer ID. Keep each distinct reference rather
  // than selecting the last attachment and silently discarding the others.
  const unboundReferences = new Map<string, { sourceUiId: string; reference: Record<string, unknown> }>()
  const preserveReference = (sourceUiId: string, reference: Record<string, unknown>): void => {
    if (!Object.keys(reference).length) return
    const retained = { sourceUiId, reference }
    unboundReferences.set(JSON.stringify(retained), retained)
  }
  for (const entry of Array.isArray(unbound) ? unbound : []) {
    if (entry && typeof entry.sourceUiId === 'string' && entry.reference && typeof entry.reference === 'object' && !Array.isArray(entry.reference)) {
      preserveReference(entry.sourceUiId, uiReference(entry.reference))
    }
  }
  const entries = new Map(snapshot.entries.map((entry) => [entry.id, entry]))
  const uiReferences: NonNullable<SessionRecord['uiReferences']> = Object.create(null)
  if (references && typeof references === 'object' && !Array.isArray(references)) {
    for (const [entryId, reference] of Object.entries(references)) {
      if (!reference || typeof reference !== 'object' || Array.isArray(reference)) continue
      if (entries.has(entryId)) uiReferences[entryId] = uiReference(reference)
      else preserveReference(`pi-${encodeURIComponent(entryId)}`, uiReference(reference))
    }
  }
  const imported = await importedPiUi(snapshot)
  const byUiId = new Map(snapshot.entries.map((entry) => [`pi-${encodeURIComponent(entry.id)}`, entry.id]))
  // Imported metadata seeds missing annotations only; newer saved annotations win.
  const importedIds = new Map(imported.map(({ sourceUiId, row }) => [sourceUiId, String(row.entryId)]))
  for (const { row } of imported) {
    const entryId = String(row.entryId)
    if (!uiReferences[entryId]) uiReferences[entryId] = uiReference(row)
  }
  const binding = (row: Record<string, unknown>): string | undefined => {
    const canonicalId = byUiId.get(String(row.id))
    const entryId = typeof row.entryId === 'string' ? row.entryId : canonicalId ?? importedIds.get(String(row.id))
    const entry = entryId ? entries.get(entryId) : undefined
    // Neither an unrelated SDK entry nor a conflicting canonical UI ID proves ownership.
    if (!entryId || (canonicalId && canonicalId !== entryId) || entry?.type !== 'message' || entry.message.role !== row.role) return undefined
    return entryId
  }
  const owners = new Map<string, number>()
  for (const row of ui) {
    const entryId = binding(row)
    if (entryId) owners.set(entryId, (owners.get(entryId) ?? 0) + 1)
  }
  for (const row of cachedRows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    if (typeof row.id !== 'string' || !['user', 'assistant'].includes(String(row.role))) {
      // Unknown product records are opaque review data, never model history or a
      // guessed annotation on a same-text SDK row. Hashing only identifies repeats.
      const sourceUiId = typeof row.id === 'string' ? row.id : `opaque-${createHash('sha256').update(JSON.stringify(row)).digest('hex')}`
      preserveReference(sourceUiId, { preservedRecord: row })
      continue
    }
    const entryId = validUiRows([row]) ? binding(row) : undefined
    if (!entryId || owners.get(entryId) !== 1) {
      preserveReference(row.id, uiReference(row))
      continue
    }
    const reference = uiReference(row)
    // Resolve only the exact reference now proven to belong to this entry. Other
    // conflicting records with the same UI ID must remain available for review.
    unboundReferences.delete(JSON.stringify({ sourceUiId: row.id, reference }))
    uiReferences[entryId] = mergeUiReference(uiReferences[entryId], reference)
  }
  const projected = uiFromTranscript(snapshot.uiMessages)
  const annotated = projected.map((row) => {
    const reference = row.entryId ? uiReferences[row.entryId] : undefined
    const toolReferences = Array.isArray(reference?.tools) ? reference.tools : []
    return { ...reference, ...row, tools: row.tools.map((tool) => ({
      ...toolReferences.find((reference) => reference.id === tool.id), ...tool
    })) }
  })
  // Match the persisted representation at this boundary: optional undefined keys are
  // absent after JSON round trips. Canonical IDs, text, tool arguments/results stay exact.
  return JSON.parse(JSON.stringify({ ui: uiConsistentWith(annotated, snapshot.uiMessages, { authoritative: true }), uiReferences,
    uiUnboundReferences: [...unboundReferences.values()] }))
}

async function piSnapshot(id: string): Promise<PiSessionReadSnapshot> {
  const snapshot = await piStore().readSnapshot(id)
  if (!snapshot) throw new PiSessionStoreError('SESSION_NOT_FOUND', `Pi history for ${id} is missing; host messages cannot restore it`)
  return snapshot
}

export function newSessionId(): string {
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

export async function listSessions(): Promise<SessionMeta[]> {
  try {
    const files = await fs.readdir(sessionsDir())
    const metas: SessionMeta[] = []
    for (const file of files) {
      // 草稿、回滚点、半截临时文件都不算正式会话
      if (!file.endsWith('.json') || file.endsWith('.draft.json') || file.endsWith('.bak')) continue
      try {
        const cached = await readStoredRecord(file.slice(0, -5), true)
        if (!cached || !cached.id) continue
        const parsed = cached.backend === 'pi-session-manager' ? await readSession(cached.id) : cached
        if (!parsed) continue
        metas.push({
          id: parsed.id,
          title: parsed.title ?? '未命名任务',
          project: parsed.project ?? '',
          projectId: String(parsed.projectId ?? ''),
          workspaceDir: String(parsed.workspaceDir ?? ''),
          pinned: Boolean(parsed.pinned),
          archived: Boolean(parsed.archived),
          createdAt: parsed.createdAt ?? 0,
          updatedAt: parsed.updatedAt ?? 0,
          lastMessageAt: parsed.lastMessageAt ?? parsed.updatedAt ?? 0,
          messageCount: Array.isArray(parsed.ui) ? parsed.ui.length : 0,
          model: parsed.model ?? null,
          ...(parsed.parentId ? { parentId: parsed.parentId, branchAt: parsed.branchAt } : {})
        })
      } catch {
        // 单个文件坏掉不影响列表
      }
    }
    return metas
      .filter((m) => m.messageCount > 0 || m.pinned)
      .sort((a, b) => b.lastMessageAt - a.lastMessageAt)
  } catch {
    return []
  }
}

export async function readSession(id: string): Promise<SessionRecord | null> {
  const data = await readStoredRecord(id)
  if (!data || typeof data !== 'object' || !data.id) return null
  if (data.backend === 'pi-session-manager') {
    if (data.id !== id) throw new PiSessionStoreError('INVALID_SESSION_RECORD', 'Pi side record ID does not match its host SID')
    const snapshot = await piSnapshot(id)
    const { ui, uiReferences, uiUnboundReferences } = await piUiProjection(data.ui, snapshot, data.uiReferences, data.uiUnboundReferences)
    // Never mutate atomic.ts's last-good metadata cache into a second history cache.
    return { ...data, schemaVersion: data.schemaVersion ?? PI_SESSION_RECORD_VERSION, messages: snapshot.messages, ui, uiReferences, uiUnboundReferences, messageCount: ui.length }
  }
  // Missing backend remains on the legacy path; opening it never imports or creates SDK data.
  return { ...data, schemaVersion: data.schemaVersion ?? 2,
    messages: Array.isArray(data.messages) ? data.messages : [], ui: Array.isArray(data.ui) ? data.ui : [] }
}

export async function writeSession(
  record: SessionRecord,
  /** 调用方读到的版本；盘上比它新就说明有更晚的写入，直接放弃这次覆盖 */
  expectRev?: number
): Promise<{ ok: boolean; rev: number }> {
  const file = sessionPath(record.id)
  return serialize(file, async () => {
    // CAS reads only metadata. A stale host write cannot even attempt an SDK write/import.
    const prev = await readStoredRecord(record.id)
    const diskRev = Number(prev?.rev ?? 0)
    if (expectRev !== undefined && expectRev !== diskRev) return { ok: false, rev: diskRev }
    if (prev?.backend === 'pi-session-manager' && record.backend === 'legacy') {
      throw new PiSessionStoreError('BACKEND_DOWNGRADE', 'Pi history cannot be replaced by a legacy message snapshot')
    }
    const backend = prev?.backend === 'pi-session-manager' ? prev.backend : record.backend
    let next: Omit<SessionRecord, 'messages'> & { messages?: unknown[] }
    if (backend === 'pi-session-manager') {
      const snapshot = await piSnapshot(record.id)
      // Older side records can predate the separate reference index. Preserve their
      // verified annotations even when an old metadata-only caller supplies ui: [].
      const previous = prev ? await piUiProjection(prev.ui, snapshot, prev.uiReferences, prev.uiUnboundReferences) : undefined
      const references = { ...previous?.uiReferences }
      for (const [entryId, reference] of Object.entries(record.uiReferences ?? {})) {
        if (reference && typeof reference === 'object' && !Array.isArray(reference)) references[entryId] = mergeUiReference(references[entryId], reference)
      }
      const { ui, uiReferences, uiUnboundReferences } = await piUiProjection(record.ui, snapshot,
        references, [...previous?.uiUnboundReferences ?? [], ...record.uiUnboundReferences ?? []])
      const { messages: _discarded, ...sideRecord } = record
      next = { ...sideRecord, backend, schemaVersion: PI_SESSION_RECORD_VERSION, ui, uiReferences, uiUnboundReferences, messageCount: ui.length, rev: diskRev + 1 }
    } else {
      next = { ...record, rev: diskRev + 1 }
    }
    await writeJsonAtomic(file, next)
    invalidateIndex('sessions')
    return { ok: true, rev: diskRev + 1 }
  })
}

/** Explicit user-reviewed snapshot required for a legacy backend rollback. */
export interface PiSessionRollbackExpectation {
  hostRev: number
  hostSha256: string
  sdkSha256: string
  originalSha256: string
}

/**
 * The only supported Pi -> legacy write. Keeps the complete SDK directory and a
 * durable exact-byte host receipt; never replays tasks or tools. The caller must
 * hold its runtime mutation gate throughout, including all boundary callbacks.
 */
export async function rollbackPiSessionRecord(
  id: string,
  expected: PiSessionRollbackExpectation,
  assertBoundary: () => Promise<void>
): Promise<{ ok: boolean; rev: number; sha256: string }> {
  const sdk = piStore()
  const paths = sdk.paths(id) // Validate SID before deriving the host path.
  const file = sessionPath(id)
  const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
  function fail(code: string, message: string): never { throw new PiSessionStoreError(code, message) }
  if (!expected || !Number.isSafeInteger(expected.hostRev) || expected.hostRev < 0 ||
      ![expected.hostSha256, expected.sdkSha256, expected.originalSha256].every((value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) ||
      typeof assertBoundary !== 'function') fail('INVALID_REQUEST', 'Rollback requires explicit host rev and host/SDK/original SHA-256 values plus a runtime boundary')
  return serialize(file, async () => {
    await assertBoundary()
    const unlock = await sdk.lock(id)
    let committed = false
    const nextRev = expected.hostRev + 1
    let nextHash = ''
    try {
      const before = await fs.readFile(file)
      const current = metadataOf(before.toString('utf8'), id)
      if (!current || current.backend !== 'pi-session-manager') fail('ROLLBACK_REQUIRES_PI', 'Only an intact, explicitly converted Pi host record can be rolled back')
      if (current.rev !== expected.hostRev || hash(before) !== expected.hostSha256) fail('CAS_CONFLICT', 'Host metadata changed since the reviewed rollback snapshot')
      if (!Number.isSafeInteger(nextRev)) fail('INVALID_SOURCE', 'Host revision cannot be incremented safely')
      const snapshot = await sdk.readSnapshot(id)
      if (!snapshot?.manifest.import || snapshot.manifest.import.status !== 'complete') fail('NOT_IMPORTED', 'Rollback requires a complete retained legacy import')
      const originalBytes = await fs.readFile(paths.originalFile)
      if (hash(originalBytes) !== expected.originalSha256 || snapshot.manifest.import.originalFingerprint !== expected.originalSha256) fail('SOURCE_CHANGED', 'Retained original does not match the explicitly reviewed source hash')
      const original = metadataOf(originalBytes.toString('utf8'), id)
      if (!original || !Array.isArray(original.messages) || !Array.isArray(original.ui) ||
          ![undefined, 'legacy'].includes(original.backend) || ![undefined, 1, 2].includes(original.schemaVersion)) fail('INVALID_SOURCE', 'Retained source is not a supported legacy host record')
      // Inspect every durable entry, including inactive branches and valid crash
      // suffixes. Matching the active message projection alone would lose history.
      const originalSdkMessages = mapLegacyMessagesForPi(original.messages)
      if (snapshot.entries.some((entry) => entry.type !== 'message') || snapshot.entries.length !== original.messages.length ||
          JSON.stringify(snapshot.messages) !== JSON.stringify(originalSdkMessages) ||
          JSON.stringify(snapshot.entries.map((entry) => entry.type === 'message' ? entry.message : null)) !== JSON.stringify(originalSdkMessages)) {
        fail('SDK_HISTORY_ADVANCED', 'SDK history contains new messages, branches or other entries; export it instead of rolling back')
      }
      if (snapshot.snapshot.fingerprint !== expected.sdkSha256) fail('HISTORY_CHANGED', 'SDK history changed since the reviewed rollback snapshot')
      const rollbackProjection = await piUiProjection(current.ui, snapshot, current.uiReferences)
      // Usage is a rebuildable SDK annotation; legacy rows retain their original
      // accounting boundary, while every other visible field must still match.
      const withoutUsage = (rows: unknown[]) => rows.map((raw) => {
        const { usage: _usage, ...row } = raw as Record<string, unknown>
        return row
      })
      if (!Array.isArray(current.ui) || JSON.stringify(withoutUsage(rollbackProjection.ui)) !== JSON.stringify(withoutUsage(current.ui))) fail('UI_REQUIRES_REVIEW', 'Rollback would alter the current UI projection; export for review')
      if (!validUiRows(original.ui) || original.ui.length !== current.ui.length) fail('UI_REQUIRES_REVIEW', 'Original UI identity mapping is incomplete')
      const legacyUi = current.ui.map((raw, index) => {
        const { entryId: _entryId, usage: _usage, ...row } = raw as Record<string, unknown>
        const originalRow = original.ui[index] as Record<string, unknown>
        return { ...row, id: originalRow.id, ...(Object.hasOwn(originalRow, 'usage') ? { usage: structuredClone(originalRow.usage) } : {}) }
      })
      if (current.runtimeState !== undefined && (!current.runtimeState || typeof current.runtimeState !== 'object' || Array.isArray(current.runtimeState) ||
          Object.keys(current.runtimeState).some((key) => key !== 'disabledTools') ||
          ((current.runtimeState as { disabledTools?: unknown }).disabledTools !== undefined &&
           (!Array.isArray((current.runtimeState as { disabledTools?: unknown }).disabledTools) ||
            !(current.runtimeState as { disabledTools: unknown[] }).disabledTools.every((name) => typeof name === 'string'))))) fail('UNSUPPORTED_RUNTIME', 'Pending or unsupported runtime state must be reviewed before rollback')
      // Preserve current metadata, attachments and model selection. Only restore
      // the unchanged original transcript and its legacy schema/backend marker.
      const next = { ...current, backend: 'legacy' as const, schemaVersion: original.schemaVersion ?? 2, messages: original.messages, ui: legacyUi, rev: nextRev }
      const nextBytes = Buffer.from(JSON.stringify(next, null, 2))
      nextHash = hash(nextBytes)
      const receipt = path.join(paths.directory, 'rollback-preserved', `${expected.hostSha256}.json`)
      await writeJsonAtomic(receipt, { format: 'heimao-pi-rollback-preservation-v1', sessionId: id,
        expected, hostBytesBase64: before.toString('base64'), rollbackHostSha256: nextHash, rollbackHostRev: nextRev }, { bak: false })
      const staged = await stageBytesWrite(file, nextBytes)
      try {
        await assertBoundary()
        if (!before.equals(await fs.readFile(file))) fail('CAS_CONFLICT', 'Host bytes changed before rollback commit')
        const finalSnapshot = await sdk.readSnapshot(id)
        if (!finalSnapshot || finalSnapshot.snapshot.fingerprint !== expected.sdkSha256 || finalSnapshot.manifest.import?.originalFingerprint !== expected.originalSha256) fail('HISTORY_CHANGED', 'SDK/original changed before rollback commit')
        await staged.commit()
        committed = true
      } finally { await staged.abort() }
      lastPiMetadata.delete(file)
      invalidateIndex('sessions')
      if (!(await fs.readFile(file)).equals(nextBytes)) fail('COMMIT_REVIEW_REQUIRED', 'Rollback committed but host readback differs; inspect the preserved receipt')
      await assertBoundary()
      return { ok: true, rev: nextRev, sha256: nextHash }
    } catch (error) {
      // A rename can complete before its promise/caller is interrupted. Never
      // report an unchanged backend merely because the return path failed.
      if (!committed && nextHash) {
        try { committed = hash(await fs.readFile(file)) === nextHash } catch { /* Keep the explicit uncertainty/error. */ }
      }
      const failure = error instanceof Error ? error : new Error(String(error))
      if (committed) {
        lastPiMetadata.delete(file)
        invalidateIndex('sessions')
        Object.assign(failure, { rollbackCommitted: true, hostRev: nextRev, hostSha256: nextHash })
      }
      throw failure
    } finally {
      try { await unlock() } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error))
        if (committed) Object.assign(failure, { rollbackCommitted: true, hostRev: nextRev, hostSha256: nextHash })
        throw failure
      }
    }
  })
}

/** 生成中的增量草稿：只存界面消息，不碰 pi transcript，代价很小 */
const DRAFT_TAIL = '.draft.json'

export interface SessionDraft {
  id: string
  title: string
  ui: unknown[]
  at: number
}

export async function writeSessionDraft(id: string, title: string, ui: unknown[]): Promise<void> {
  const file = path.join(sessionsDir(), `${id.replace(/[^a-zA-Z0-9_-]/g, '')}${DRAFT_TAIL}`)
  await writeJsonAtomic(file, { id, title, ui, at: Date.now() } satisfies SessionDraft, { bak: false })
}

export async function readSessionDraft(id: string): Promise<SessionDraft | null> {
  const file = path.join(sessionsDir(), `${id.replace(/[^a-zA-Z0-9_-]/g, '')}${DRAFT_TAIL}`)
  const { data } = await readJsonRecover<SessionDraft>(file)
  return data && Array.isArray(data.ui) ? data : null
}

export async function clearSessionDraft(id: string): Promise<void> {
  const file = path.join(sessionsDir(), `${id.replace(/[^a-zA-Z0-9_-]/g, '')}${DRAFT_TAIL}`)
  await removeWithBackup(file)
}

export async function deleteSession(id: string): Promise<void> {
  const record = await readSession(id)
  const ok = await moveToTrash({
    id,
    type: 'task',
    title: record?.title ?? '未命名任务',
    projectId: record?.projectId ?? ''
  })
  if (!ok) {
    if (record?.backend === 'pi-session-manager') throw new PiSessionStoreError('TRASH_FAILED', 'Pi side record and SDK history must move to trash together')
    await removeWithBackup(sessionPath(id)).catch(() => undefined)
  }
  await clearSessionDraft(id).catch(() => undefined)
  invalidateIndex('sessions')
}

/** 只改元信息（重命名 / 换项目 / 置顶 / 归档 / 换目录），不动对话内容 */
export async function patchSession(
  id: string,
  patch: {
    title?: string
    projectId?: string
    workspaceDir?: string
    model?: { providerId: string; modelId: string } | null
    pinned?: boolean
    archived?: boolean
  }
): Promise<void> {
  // 元信息改动要和正文写入抢同一份文件：带 rev 重试，避免用旧内容盖掉刚写的新对话
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const record = await readSession(id)
    if (!record) return
    const next: SessionRecord = {
      ...record,
      title: patch.title !== undefined ? String(patch.title).trim() || record.title : record.title,
      projectId: patch.projectId !== undefined ? String(patch.projectId) : (record.projectId ?? ''),
      workspaceDir: patch.workspaceDir !== undefined ? String(patch.workspaceDir) : (record.workspaceDir ?? ''),
      model: patch.model !== undefined ? patch.model : (record.model ?? null),
      pinned: patch.pinned !== undefined ? Boolean(patch.pinned) : Boolean(record.pinned),
      archived: patch.archived !== undefined ? Boolean(patch.archived) : Boolean(record.archived)
    }
    // 置顶/归档只改排序与归档标记，不算「内容变更」；改名与换项目也不动任何时间字段
    next.updatedAt = record.updatedAt
    next.lastMessageAt = record.lastMessageAt
    const res = await writeSession(next, Number(record.rev ?? 0))
    if (res.ok) return
  }
}
