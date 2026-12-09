import { promises as fs } from 'node:fs'
import type { Stats } from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { SessionManager, CURRENT_SESSION_VERSION, buildSessionProjection } from '@earendil-works/pi-coding-agent'
import type { SessionEntry } from '@earendil-works/pi-coding-agent'

export const PI_SESSION_FORMAT_VERSION = 1 as const
export const PI_SESSION_BACKEND = 'pi-session-manager' as const
const BRANCH_MARKER = 'heimao.branch.v1'
const USER_ABORT_MARKER = 'host.turn-abort'
type Message = Parameters<SessionManager['appendMessage']>[0]

export class PiSessionStoreError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'PiSessionStoreError'
    this.code = code
  }
}

export interface PiSessionSnapshot {
  revision: number
  /** Includes all SDK entries, including inactive branches. */
  fingerprint: string
}
export interface PiLegacyImport {
  formatVersion: 1
  sourceFormatVersion: number
  fingerprint: string
  originalFile: 'legacy.original.json'
  originalFingerprint: string
  /** Original input fingerprint remains unchanged; only legacy notice entries are mapped. */
  noticeMappingVersion?: 1
  sourcePath?: string
  status: 'complete' | 'uncertain-tool-calls'
  danglingToolCallIds: string[]
  /** Verified legacy fork prefix; raw usage stays in SDK history and is only excluded from child totals. */
  inheritedUsage?: {
    formatVersion: 1
    parentSid: string
    parentOriginalFile: 'legacy.parent.original.json'
    parentOriginalFingerprint: string
    messageCount: number
    throughEntryId: string | null
  }
}
export interface PiSessionManifest {
  formatVersion: 1
  backend: typeof PI_SESSION_BACKEND
  sid: string
  sdkSessionId: string
  sessionFile: 'session.jsonl'
  cwd: string
  revision: number
  activeLeafId: string | null
  /** A committed prefix, not a second transcript. Valid SDK suffixes survive a crash. */
  committedBytes: number
  committedFingerprint: string
  createdAt: string
  updatedAt: string
  previousBackend?: 'legacy-messages'
  import?: PiLegacyImport
  forkedFrom?: { sid: string; entryId: string | null; sdkSessionId: string }
}
export interface PiSessionReadSnapshot {
  /** The committed manifest as read from disk; its leaf is an observation of that prefix. */
  manifest: PiSessionManifest
  /** Current durable SDK leaf, including a complete uncheckpointed suffix. */
  leafId: string | null
  messages: Message[]
  /** UI-only provenance; never persist these extra fields into the SDK transcript. */
  uiMessages: unknown[]
  entries: SessionEntry[]
  snapshot: PiSessionSnapshot
}
export interface PiSessionPaths {
  directory: string
  manifestFile: string
  sessionFile: string
  originalFile: string
  lockFile: string
  recoveryGuardFile: string
  recoveryDirectory: string
}
export interface PiLegacyInput {
  sid: string
  cwd: string
  messages: unknown[]
  /** Exact source bytes are retained when supplied. This file is never modified. */
  sourcePath?: string
  sourceFormatVersion?: number
}
export interface PiTurnTarget {
  userEntryId: string
  parentEntryId: string | null
  userTurnIndex: number
  /** Last entry belonging to this user turn on the selected branch. */
  endEntryId: string
}
export interface PiWriterLease {
  manager: SessionManager
  /** Checkpoint while retaining ownership. */
  commit(): Promise<PiSessionSnapshot>
  /** Always checkpoint durable SDK writes, even if the enclosing run failed. */
  release(): Promise<void>
}

function fail(code: string, message: string): never { throw new PiSessionStoreError(code, message) }
function hash(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex') }
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function validHash(value: unknown): value is string { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) }
function validDate(value: unknown): value is string { return typeof value === 'string' && Number.isFinite(Date.parse(value)) }
function validSid(sid: string): void {
  if (typeof sid !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(sid)) fail('INVALID_SID', 'Host session ID must contain 1–160 letters, digits, underscores or hyphens')
}
function jsonClone<T>(value: T): T {
  try { return JSON.parse(JSON.stringify(value)) as T } catch { return fail('INVALID_FORMAT', 'Session data must be JSON serializable') }
}
function parseJson(value: string, label: string): unknown {
  try { return JSON.parse(value) } catch { return fail('INVALID_FORMAT', `Invalid JSON in ${label}`) }
}
function validateManifest(value: unknown, sid: string): PiSessionManifest {
  if (!object(value) || value.formatVersion !== 1 || value.backend !== PI_SESSION_BACKEND || value.sid !== sid ||
      typeof value.sdkSessionId !== 'string' || !value.sdkSessionId || value.sessionFile !== 'session.jsonl' ||
      typeof value.cwd !== 'string' || !Number.isSafeInteger(value.revision) || Number(value.revision) < 1 ||
      !(value.activeLeafId === null || typeof value.activeLeafId === 'string') ||
      !Number.isSafeInteger(value.committedBytes) || Number(value.committedBytes) < 1 ||
      !validHash(value.committedFingerprint) || !validDate(value.createdAt) || !validDate(value.updatedAt)) {
    fail('INVALID_MANIFEST', `Invalid or unsupported manifest for ${sid}`)
  }
  if (value.previousBackend !== undefined && value.previousBackend !== 'legacy-messages') fail('INVALID_MANIFEST', 'Unknown previous backend')
  if (value.import !== undefined) {
    const imported = value.import
    if (!object(imported) || imported.formatVersion !== 1 || !Number.isSafeInteger(imported.sourceFormatVersion) ||
        Number(imported.sourceFormatVersion) < 1 || imported.originalFile !== 'legacy.original.json' ||
        !validHash(imported.fingerprint) || !validHash(imported.originalFingerprint) ||
        !(imported.noticeMappingVersion === undefined || imported.noticeMappingVersion === 1) ||
        !['complete', 'uncertain-tool-calls'].includes(String(imported.status)) ||
        !Array.isArray(imported.danglingToolCallIds) || !imported.danglingToolCallIds.every((id) => typeof id === 'string') ||
        !(imported.sourcePath === undefined || typeof imported.sourcePath === 'string') || value.previousBackend !== 'legacy-messages') {
      fail('INVALID_MANIFEST', 'Invalid legacy import descriptor')
    }
    if (imported.inheritedUsage !== undefined) {
      const inherited = imported.inheritedUsage
      if (!object(inherited) || inherited.formatVersion !== 1 || typeof inherited.parentSid !== 'string' ||
          inherited.parentSid === sid || inherited.parentOriginalFile !== 'legacy.parent.original.json' ||
          !validHash(inherited.parentOriginalFingerprint) || !Number.isSafeInteger(inherited.messageCount) ||
          Number(inherited.messageCount) < 0 || (inherited.messageCount === 0 ? inherited.throughEntryId !== null :
            typeof inherited.throughEntryId !== 'string' || !inherited.throughEntryId)) fail('INVALID_MANIFEST', 'Invalid legacy inheritance boundary')
      validSid(inherited.parentSid)
    }
  }
  if (value.forkedFrom !== undefined) {
    const parent = value.forkedFrom
    if (!object(parent) || typeof parent.sid !== 'string' || typeof parent.sdkSessionId !== 'string' ||
        !(parent.entryId === null || typeof parent.entryId === 'string')) fail('INVALID_MANIFEST', 'Invalid fork descriptor')
    validSid(parent.sid)
  }
  return value as unknown as PiSessionManifest
}

/** The SDK intentionally tolerates malformed JSONL. The host must fail closed instead. */
function validateTranscript(bytes: Buffer, expectedSessionId?: string): void {
  if (!bytes.length || bytes[bytes.length - 1] !== 10) fail('INVALID_TRANSCRIPT', 'SDK transcript is empty or has an incomplete final line; original retained')
  const lines = bytes.toString('utf8').split('\n').filter((line) => line.trim())
  const header = parseJson(lines[0], 'SDK header')
  if (!object(header) || header.type !== 'session' || header.version !== CURRENT_SESSION_VERSION ||
      typeof header.id !== 'string' || typeof header.cwd !== 'string' || !validDate(header.timestamp) ||
      (expectedSessionId !== undefined && header.id !== expectedSessionId)) fail('INVALID_TRANSCRIPT', 'Unsupported or mismatched SDK header')
  const ids = new Set<string>()
  const supported = new Set(['message', 'thinking_level_change', 'model_change', 'usage', 'compaction', 'branch_summary', 'custom', 'label', 'session_info', 'custom_message', 'context_edit'])
  for (let i = 1; i < lines.length; i += 1) {
    const entry = parseJson(lines[i], `SDK entry ${i}`)
    if (!object(entry) || typeof entry.type !== 'string' || !supported.has(entry.type) ||
        typeof entry.id !== 'string' || !entry.id || ids.has(entry.id) || !validDate(entry.timestamp) ||
        !(entry.parentId === null || (typeof entry.parentId === 'string' && ids.has(entry.parentId)))) {
      fail('INVALID_TRANSCRIPT', `Invalid SDK entry or parent chain at line ${i + 1}`)
    }
    if (entry.type === 'message') validateMessage(entry.message)
    if (entry.type === 'model_change' && (typeof entry.provider !== 'string' || typeof entry.modelId !== 'string')) fail('INVALID_TRANSCRIPT', 'Invalid model entry')
    if (entry.type === 'thinking_level_change' && typeof entry.thinkingLevel !== 'string') fail('INVALID_TRANSCRIPT', 'Invalid thinking entry')
    if (entry.type === 'custom' && typeof entry.customType !== 'string') fail('INVALID_TRANSCRIPT', 'Invalid custom entry')
    if (entry.type === 'context_edit' && (typeof entry.targetId !== 'string' || !ids.has(entry.targetId) ||
        !(entry.replacement === null || (object(entry.replacement) && 'content' in entry.replacement)))) fail('INVALID_TRANSCRIPT', 'Invalid context edit')
    if (entry.type === 'label' && (typeof entry.targetId !== 'string' || !ids.has(entry.targetId))) fail('INVALID_TRANSCRIPT', 'Invalid label target')
    if (entry.type === 'compaction' && (typeof entry.summary !== 'string' || typeof entry.firstKeptEntryId !== 'string' ||
        !(entry.firstKeptEntryId === entry.id || ids.has(entry.firstKeptEntryId)) || typeof entry.tokensBefore !== 'number')) fail('INVALID_TRANSCRIPT', 'Invalid compaction entry')
    ids.add(entry.id)
  }
}
function validateMessage(value: unknown): asserts value is Message {
  if (!object(value) || typeof value.role !== 'string' || !['system', 'user', 'assistant', 'toolResult', 'custom', 'bashExecution'].includes(value.role)) fail('INVALID_MESSAGE', 'Unsupported legacy/SDK message role; source retained')
  if (value.role === 'system') {
    // SDK prompt updates are text-only; null section values delete named sections.
    if (!(typeof value.content === 'string' || (Array.isArray(value.content) && value.content.every((block) =>
      object(block) && block.type === 'text' && typeof block.text === 'string' &&
      (block.textSignature === undefined || typeof block.textSignature === 'string'))))) fail('INVALID_MESSAGE', 'System message content must be text or text blocks')
    if (value.sections !== undefined && (!object(value.sections) ||
        !Object.values(value.sections).every((section) => typeof section === 'string' || section === null))) fail('INVALID_MESSAGE', 'System message sections must map names to text or null')
    if (typeof value.timestamp !== 'number' || !Number.isFinite(value.timestamp)) fail('INVALID_MESSAGE', 'System message timestamp must be finite')
    return
  }
  if (value.role === 'bashExecution') {
    if (typeof value.command !== 'string' || typeof value.output !== 'string') fail('INVALID_MESSAGE', 'Invalid bash execution message')
    return
  }
  if (!(typeof value.content === 'string' || Array.isArray(value.content))) fail('INVALID_MESSAGE', 'Message content must be text or blocks')
  if (value.role === 'toolResult' && (typeof value.toolCallId !== 'string' || typeof value.toolName !== 'string')) fail('INVALID_MESSAGE', 'Tool result is missing its stable call ID/name')
  if (Array.isArray(value.content)) {
    for (const block of value.content) {
      if (!object(block) || typeof block.type !== 'string') fail('INVALID_MESSAGE', 'Invalid message content block')
      if (block.type === 'toolCall' && (typeof block.id !== 'string' || typeof block.name !== 'string' || !object(block.arguments))) fail('INVALID_MESSAGE', 'Invalid tool call')
    }
  }
}
/** Pure format conversion only: never dispatch a notice, model request or runtime action. */
export function mapLegacyMessagesForPi(messages: readonly unknown[]): Message[] {
  return messages.map((raw) => {
    if (object(raw) && raw.role === 'notice') {
      if (typeof raw.content !== 'string' || typeof raw.timestamp !== 'number' || !Number.isFinite(raw.timestamp) ||
          !(raw.level === undefined || ['info', 'warn', 'error'].includes(String(raw.level)))) fail('INVALID_MESSAGE', 'Legacy notice requires text, a finite timestamp and an optional info/warn/error level')
      const mapped = { role: 'custom', customType: 'notice', content: raw.content, display: true,
        details: { ...(raw.level === undefined ? {} : { level: raw.level }), heimaoLegacyNotice: { formatVersion: 1, message: raw } }, timestamp: raw.timestamp }
      validateMessage(mapped)
      return mapped
    }
    validateMessage(raw)
    return raw
  })
}

/**
 * Human-readable export restores only an exact, versioned legacy notice mapping.
 * SDK/runtime messages stay canonical custom messages; raw history is untouched.
 * A changed custom message is shown as-is rather than hidden behind its old source.
 */
export function readableLegacyMessages(messages: readonly unknown[]): unknown[] {
  return messages.map((raw) => {
    if (!object(raw) || raw.role !== 'custom' || raw.customType !== 'notice' || !object(raw.details)) return raw
    const marker = raw.details.heimaoLegacyNotice
    if (!object(marker) || marker.formatVersion !== 1 || !object(marker.message) || marker.message.role !== 'notice') return raw
    try {
      return JSON.stringify(mapLegacyMessagesForPi([marker.message])[0]) === JSON.stringify(raw) ? jsonClone(marker.message) : raw
    } catch { return raw }
  })
}

function legacyNeedsUsageBoundary(source: unknown): source is Record<string, unknown> & { messages: unknown[] } {
  if (!object(source) || (source.parentId === undefined && source.branchAt === undefined) || !Array.isArray(source.messages)) return false
  // Preserve historical metadata-only/all-zero imports. Unknown nonzero values are not proof of zero spend.
  return source.messages.some((raw) => object(raw) && object(raw.usage) &&
    [raw.usage.input, raw.usage.output, raw.usage.cacheRead, raw.usage.cacheWrite,
      object(raw.usage.cost) ? raw.usage.cost.total : undefined].some((value) => value !== undefined && value !== 0))
}

/** A legacy fork copied an exact message prefix, selected by its persisted parent UI identity and user count. */
function legacyInheritedMessageCount(source: Record<string, unknown> & { messages: unknown[] }, parent: unknown): number {
  const invalid = (): never => fail('LEGACY_USAGE_BOUNDARY_UNVERIFIED', 'Cannot prove the legacy fork usage boundary from its parent original and branchAt; retain/export the source for review')
  const branch = source.branchAt
  if (typeof source.parentId !== 'string' || source.parentId === source.id || !/^[a-zA-Z0-9_-]{1,160}$/.test(source.parentId) ||
      !object(branch) || !Number.isSafeInteger(branch.userCount) || Number(branch.userCount) < 0 ||
      branch.userTurnIndex !== Number(branch.userCount) - 1 || !object(parent) || parent.id !== source.parentId ||
      (parent.backend !== undefined && parent.backend !== 'legacy') || !Array.isArray(parent.messages)) return invalid()
  const count = Number(branch.userCount)
  const users = parent.messages.flatMap((message, index) => object(message) && message.role === 'user' ? [index] : [])
  if (count > users.length) return invalid()
  let end = users[count] ?? parent.messages.length
  if (branch.parentMessageId !== undefined) {
    if (typeof branch.parentMessageId !== 'string' || !branch.parentMessageId || !Array.isArray(parent.ui)) return invalid()
    const matches = parent.ui.filter((row) => object(row) && row.id === branch.parentMessageId)
    if (matches.length !== 1) return invalid()
    const selected = matches[0] as Record<string, unknown>
    const at = parent.ui.indexOf(selected)
    if (!['user', 'assistant'].includes(String(selected.role)) ||
        parent.ui.slice(0, at + 1).filter((row) => object(row) && row.role === 'user').length !== count) return invalid()
    if (selected.role === 'user') {
      if (count === 0) return invalid()
      end = users[count - 1] + 1
    }
  }
  if (source.messages.length < end || JSON.stringify(source.messages.slice(0, end)) !== JSON.stringify(parent.messages.slice(0, end))) return invalid()
  return end
}

function danglingCalls(messages: readonly Message[]): string[] {
  const pending = new Set<string>()
  for (const message of messages) {
    if (message.role === 'assistant') for (const block of message.content) if (block.type === 'toolCall') pending.add(block.id)
    if (message.role === 'toolResult') pending.delete(message.toolCallId)
  }
  return [...pending]
}
interface WriterLockRecord { formatVersion: 1; pid: number; token: string; at: string }
function parseWriterLock(bytes: Buffer): WriterLockRecord | null {
  let value: unknown
  try { value = JSON.parse(bytes.toString('utf8')) } catch { return null }
  if (!object(value) || value.formatVersion !== 1 || !Number.isSafeInteger(value.pid) || Number(value.pid) < 1 ||
      Number(value.pid) > 2147483647 || typeof value.token !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value.token) || !validDate(value.at)) return null
  return value as unknown as WriterLockRecord
}
function provenDead(pid: number): boolean {
  try { process.kill(pid, 0); return false } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' }
}
function fileIdentity(stat: Stats): { dev: number; ino: number; birthtimeMs: number; size: number; mtimeMs: number; ctimeMs: number } {
  return { dev: stat.dev, ino: stat.ino, birthtimeMs: stat.birthtimeMs, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs }
}
function sameFile(first: Stats, second: Stats): boolean { return JSON.stringify(fileIdentity(first)) === JSON.stringify(fileIdentity(second)) }
async function readIdentifiedFile(file: string): Promise<{ bytes: Buffer; stat: Stats }> {
  const fd = await fs.open(file, 'r')
  try {
    const before = await fd.stat()
    const bytes = await fd.readFile()
    const after = await fd.stat()
    const current = await fs.stat(file)
    if (!sameFile(before, after) || !sameFile(after, current) || bytes.length !== after.size) fail('READ_SNAPSHOT_BUSY', 'File changed while taking a read-only snapshot')
    return { bytes, stat: after }
  } finally { await fd.close() }
}
async function exists(file: string): Promise<boolean> {
  try { await fs.stat(file); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}
async function syncFile(file: string): Promise<void> {
  const fd = await fs.open(file, 'r+')
  try { await fd.sync() } finally { await fd.close() }
}
async function syncDirectory(directory: string): Promise<void> {
  // Windows does not expose directory fsync through Node. File flush + same-volume rename still apply.
  if (process.platform === 'win32') return
  const fd = await fs.open(directory, 'r')
  try { await fd.sync() } finally { await fd.close() }
}
async function atomicJson(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    const fd = await fs.open(temporary, 'wx')
    try { await fd.writeFile(`${JSON.stringify(value, null, 2)}\n`); await fd.sync() } finally { await fd.close() }
    await fs.rename(temporary, file)
    await syncDirectory(path.dirname(file))
  } finally { await fs.rm(temporary, { force: true }).catch(() => undefined) }
}

/** Required dataDir keeps construction side-effect free and tests isolated from real data/config. */
export function createPiSessionStore(options: { dataDir: string }): PiSessionStore { return new PiSessionStore(options) }

export class PiSessionStore {
  readonly root: string
  constructor(options: { dataDir: string }) {
    if (!options.dataDir) fail('INVALID_DATA_DIR', 'An explicit dataDir is required')
    this.root = path.resolve(options.dataDir, 'pi-sessions')
  }
  paths(sid: string): PiSessionPaths {
    validSid(sid)
    const directory = path.join(this.root, sid)
    return { directory, manifestFile: path.join(directory, 'manifest.json'), sessionFile: path.join(directory, 'session.jsonl'), originalFile: path.join(directory, 'legacy.original.json'), lockFile: path.join(this.root, `${sid}.writer.lock`), recoveryGuardFile: path.join(this.root, `${sid}.writer.recovery.lock`), recoveryDirectory: path.join(this.root, '.writer-recoveries') }
  }
  /** A formatted dead-PID lock can be reclaimed; neither age nor EPERM proves death. */
  async recoverAbandonedWriter(sid: string): Promise<boolean> {
    const files = this.paths(sid)
    await fs.mkdir(this.root, { recursive: true })
    let guard
    try { guard = await fs.open(files.recoveryGuardFile, 'wx') } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw error
    }
    try {
      const recoveryToken = randomUUID()
      await guard.writeFile(JSON.stringify({ formatVersion: 1, pid: process.pid, token: recoveryToken, at: new Date().toISOString() }))
      await guard.sync()
      let original
      try { original = await readIdentifiedFile(files.lockFile) } catch (error) {
        if (['ENOENT', 'READ_SNAPSHOT_BUSY'].includes(String((error as NodeJS.ErrnoException).code))) return false
        throw error
      }
      const owner = parseWriterLock(original.bytes)
      if (!owner || !provenDead(owner.pid)) return false
      const unchanged = async (): Promise<boolean> => {
        try {
          const current = await readIdentifiedFile(files.lockFile)
          return sameFile(original.stat, current.stat) && original.bytes.equals(current.bytes)
        } catch (error) {
          if (['ENOENT', 'READ_SNAPSHOT_BUSY'].includes(String((error as NodeJS.ErrnoException).code))) return false
          throw error
        }
      }
      if (!await unchanged() || !provenDead(owner.pid)) return false
      await fs.mkdir(files.recoveryDirectory, { recursive: true })
      const receiptFile = path.join(files.recoveryDirectory, `${sid}-${recoveryToken}.json`)
      const evidence = { formatVersion: 1, sid, recoveryToken, recoveringPid: process.pid, owner,
        originalBytesBase64: original.bytes.toString('base64'), originalFingerprint: hash(original.bytes),
        originalIdentity: fileIdentity(original.stat), at: new Date().toISOString() }
      // Durable evidence precedes removal. A crash cannot erase the original lock record.
      await atomicJson(receiptFile, { ...evidence, status: 'prepared' })
      if (!await unchanged() || !provenDead(owner.pid)) {
        await atomicJson(receiptFile, { ...evidence, status: 'aborted-owner-changed' })
        return false
      }
      await fs.unlink(files.lockFile)
      await syncDirectory(this.root)
      await atomicJson(receiptFile, { ...evidence, status: 'recovered', recoveredAt: new Date().toISOString() })
      return true
    } finally { await guard.close(); await fs.unlink(files.recoveryGuardFile) }
  }
  /** Only a proven dead process can be recovered automatically; no timeout steals live ownership. */
  async lock(sid: string): Promise<() => Promise<void>> {
    const files = this.paths(sid)
    await fs.mkdir(this.root, { recursive: true })
    let fd
    try { fd = await fs.open(files.lockFile, 'wx') } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (!await this.recoverAbandonedWriter(sid)) fail('WRITER_BUSY', `Session ${sid} has a live, uncertain or malformed writer lock`)
      try { fd = await fs.open(files.lockFile, 'wx') } catch (retryError) {
        if ((retryError as NodeJS.ErrnoException).code === 'EEXIST') fail('WRITER_BUSY', `Session ${sid} was acquired by another writer after recovery`)
        throw retryError
      }
    }
    try { await fd.writeFile(JSON.stringify({ formatVersion: 1, pid: process.pid, token: randomUUID(), at: new Date().toISOString() })); await fd.sync() }
    catch (error) { await fd.close(); await fs.rm(files.lockFile, { force: true }); throw error }
    return async () => { await fd.close(); await fs.unlink(files.lockFile) }
  }
  private async legacyParentOriginal(source: Record<string, unknown> & { messages: unknown[] }): Promise<Buffer> {
    if (typeof source.parentId !== 'string' || source.parentId === source.id || !/^[a-zA-Z0-9_-]{1,160}$/.test(source.parentId)) {
      fail('LEGACY_USAGE_BOUNDARY_UNVERIFIED', 'Legacy fork parent identity is missing or invalid')
    }
    try {
      const bytes = await fs.readFile(path.join(path.dirname(this.root), 'sessions', `${source.parentId}.json`))
      const parent = parseJson(bytes.toString('utf8'), 'legacy fork parent')
      if (object(parent) && parent.id === source.parentId && parent.backend === 'pi-session-manager') {
        const manifest = await this.readManifest(source.parentId)
        if (!manifest?.import) fail('LEGACY_USAGE_BOUNDARY_UNVERIFIED', 'Legacy parent original is unavailable after conversion')
        const original = await fs.readFile(this.paths(source.parentId).originalFile)
        if (hash(original) !== manifest.import.originalFingerprint) fail('LEGACY_USAGE_BOUNDARY_UNVERIFIED', 'Legacy parent original fingerprint changed')
        return original
      }
      return bytes
    } catch (error) {
      if (error instanceof PiSessionStoreError && error.code === 'LEGACY_USAGE_BOUNDARY_UNVERIFIED') throw error
      fail('LEGACY_USAGE_BOUNDARY_UNVERIFIED', 'Cannot read a verified legacy fork parent original; source retained')
    }
  }
  private async validateImportedUsage(manifest: PiSessionManifest, entries: SessionEntry[], directory: string): Promise<void> {
    if (!manifest.import) return
    const original = await fs.readFile(path.join(directory, manifest.import.originalFile))
    if (hash(original) !== manifest.import.originalFingerprint) fail('INVALID_IMPORT', 'Retained original does not match the import manifest')
    const source = parseJson(original.toString('utf8'), 'legacy original')
    const inherited = manifest.import.inheritedUsage
    if (!inherited) {
      if (legacyNeedsUsageBoundary(source)) fail('LEGACY_USAGE_BOUNDARY_UNVERIFIED', 'Legacy fork import has no verified inherited usage boundary; explicit review required')
      return
    }
    if (!object(source) || source.id !== manifest.sid || !Array.isArray(source.messages) || source.parentId !== inherited.parentSid) fail('INVALID_IMPORT', 'Legacy inheritance source does not match its session/parent identity')
    let parentBytes: Buffer
    try { parentBytes = await fs.readFile(path.join(directory, inherited.parentOriginalFile)) }
    catch { fail('INVALID_IMPORT', 'Retained legacy parent original is missing or unreadable; usage boundary cannot be verified') }
    if (hash(parentBytes) !== inherited.parentOriginalFingerprint) fail('INVALID_IMPORT', 'Retained legacy parent original fingerprint changed')
    const count = legacyInheritedMessageCount(source as Record<string, unknown> & { messages: unknown[] }, parseJson(parentBytes.toString('utf8'), 'legacy parent original'))
    const messages = mapLegacyMessagesForPi(source.messages.slice(0, count))
    if (count !== inherited.messageCount || (count ? entries[count - 1]?.id : null) !== inherited.throughEntryId ||
        entries.slice(0, count).length !== count || entries.slice(0, count).some((entry, index) => entry.type !== 'message' ||
          entry.parentId !== (index ? entries[index - 1].id : null) || JSON.stringify(entry.message) !== JSON.stringify(messages[index]))) {
      fail('INVALID_IMPORT', 'Legacy inheritance anchor does not match the exact imported prefix')
    }
  }
  async readManifest(sid: string): Promise<PiSessionManifest | null> {
    const file = this.paths(sid).manifestFile
    try { return validateManifest(parseJson(await fs.readFile(file, 'utf8'), 'manifest'), sid) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
  }
  /**
   * No writer lock, manifest update or SDK manager creation. Safe inside an existing
   * lease: metadata/UI persistence can read the latest complete durable SDK prefix.
   */
  async readSnapshot(sid: string): Promise<PiSessionReadSnapshot | null> {
    const files = this.paths(sid)
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        let manifestRead
        try { manifestRead = await readIdentifiedFile(files.manifestFile) } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          if (await exists(files.directory)) fail('INVALID_MANIFEST', `Session directory ${sid} has no committed manifest`)
          return null
        }
        const manifest = validateManifest(parseJson(manifestRead.bytes.toString('utf8'), 'manifest'), sid)
        const transcript = await readIdentifiedFile(files.sessionFile)
        const manifestAfter = await readIdentifiedFile(files.manifestFile)
        const transcriptAfter = await fs.stat(files.sessionFile)
        if (!sameFile(manifestRead.stat, manifestAfter.stat) || !manifestRead.bytes.equals(manifestAfter.bytes) ||
            !sameFile(transcript.stat, transcriptAfter)) continue
        const bytes = transcript.bytes
        validateTranscript(bytes, manifest.sdkSessionId)
        if (bytes.length < manifest.committedBytes || hash(bytes.subarray(0, manifest.committedBytes)) !== manifest.committedFingerprint) fail('HISTORY_CHANGED', 'Committed SDK history was replaced or truncated')
        const entries = bytes.toString('utf8').split('\n').filter((line) => line.trim()).slice(1).map((line) => JSON.parse(line) as SessionEntry)
        await this.validateImportedUsage(manifest, entries, files.directory)
        const leafId = entries.at(-1)?.id ?? null
        if (bytes.length === manifest.committedBytes && leafId !== manifest.activeLeafId) fail('INVALID_MANIFEST', 'Manifest leaf does not match committed SDK history')
        const projection = buildSessionProjection(entries, leafId)
        return { manifest, leafId, entries, messages: projection.messages as Message[], uiMessages: transcriptForUi(projection), snapshot: { revision: manifest.revision, fingerprint: hash(bytes) } }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'READ_SNAPSHOT_BUSY') throw error
      }
    }
    return fail('READ_SNAPSHOT_BUSY', 'SDK history kept changing while taking a read-only snapshot; retry after the current append')
  }
  /** A read is a stable snapshot only while no lease is held by another writer. */
  async open(sid: string): Promise<PiSessionHandle | null> {
    const unlock = await this.lock(sid)
    try { return await this.load(sid) } finally { await unlock() }
  }
  async load(sid: string): Promise<PiSessionHandle | null> {
    const files = this.paths(sid)
    let manifest = await this.readManifest(sid)
    if (!manifest) {
      if (await exists(files.directory)) fail('INVALID_MANIFEST', `Session directory ${sid} exists without a committed manifest`)
      return null
    }
    const bytes = await fs.readFile(files.sessionFile)
    validateTranscript(bytes, manifest.sdkSessionId)
    if (bytes.length < manifest.committedBytes || hash(bytes.subarray(0, manifest.committedBytes)) !== manifest.committedFingerprint) fail('HISTORY_CHANGED', 'Committed SDK history was replaced or truncated')
    const manager = SessionManager.open(files.sessionFile, files.directory)
    await this.validateImportedUsage(manifest, manager.getEntries(), files.directory)
    const prefix = bytes.length === manifest.committedBytes
    if (prefix && manager.getLeafId() !== manifest.activeLeafId) fail('INVALID_MANIFEST', 'Manifest leaf does not match committed SDK history')
    // Appended entries may have reached disk before a crash interrupted manifest replacement.
    // Reconcile the observation from the SDK log; the manifest never selects another leaf.
    if (!prefix) {
      await syncFile(files.sessionFile)
      manifest = { ...manifest, revision: manifest.revision + 1, activeLeafId: manager.getLeafId(), committedBytes: bytes.length, committedFingerprint: hash(bytes), updatedAt: new Date().toISOString() }
      await atomicJson(files.manifestFile, manifest)
    }
    return new PiSessionHandle(this, manager, manifest, { revision: manifest.revision, fingerprint: hash(bytes) })
  }
  async create(sid: string, cwd: string): Promise<PiSessionHandle>
  async create(input: { sid: string; cwd: string }): Promise<PiSessionHandle>
  async create(sidOrInput: string | { sid: string; cwd: string }, cwd?: string): Promise<PiSessionHandle> {
    const input = typeof sidOrInput === 'string' ? { sid: sidOrInput, cwd: cwd ?? '' } : sidOrInput
    const unlock = await this.lock(input.sid)
    try {
      if (await exists(this.paths(input.sid).directory)) fail('SESSION_EXISTS', `Session ${input.sid} already exists`)
      return await this.publish(input.sid, input.cwd, async (stage) => this.emptyManager(stage, input.cwd))
    } finally { await unlock() }
  }
  private async emptyManager(directory: string, cwd: string): Promise<SessionManager> {
    if (typeof cwd !== 'string' || !cwd) fail('INVALID_CWD', 'A working directory is required')
    const file = path.join(directory, 'session.jsonl')
    // Public open(empty) lets the SDK initialize and flush its own current-format header.
    const fd = await fs.open(file, 'wx'); await fd.close()
    return SessionManager.open(file, directory, cwd)
  }
  private async publish(sid: string, cwd: string, initialize: (stage: string) => Promise<SessionManager>, extra: Partial<PiSessionManifest> = {}): Promise<PiSessionHandle> {
    const files = this.paths(sid)
    const stage = await fs.mkdtemp(path.join(this.root, `.stage-${sid}-`))
    let published = false
    try {
      let manager = await initialize(stage)
      const sourceFile = manager.getSessionFile()
      if (!sourceFile) fail('NOT_PERSISTED', 'SDK did not provide a session file')
      const fixedFile = path.join(stage, 'session.jsonl')
      if (path.resolve(sourceFile) !== path.resolve(fixedFile)) await fs.rename(sourceFile, fixedFile)
      manager = SessionManager.open(fixedFile, stage, cwd)
      const bytes = await fs.readFile(fixedFile)
      validateTranscript(bytes, manager.getSessionId())
      await syncFile(fixedFile)
      const now = new Date().toISOString()
      const manifest: PiSessionManifest = { ...extra, formatVersion: 1, backend: PI_SESSION_BACKEND, sid, sdkSessionId: manager.getSessionId(), sessionFile: 'session.jsonl', cwd: manager.getCwd(), revision: 1, activeLeafId: manager.getLeafId(), committedBytes: bytes.length, committedFingerprint: hash(bytes), createdAt: now, updatedAt: now }
      validateManifest(manifest, sid)
      // Original + SDK file are durable before the backend switch becomes visible.
      await atomicJson(path.join(stage, 'manifest.json'), manifest)
      await fs.rename(stage, files.directory)
      published = true
      await syncDirectory(this.root)
      const handle = await this.load(sid)
      if (!handle) fail('INVALID_MANIFEST', 'Published session could not be reopened')
      return handle
    } finally { if (!published) await fs.rm(stage, { recursive: true, force: true }).catch(() => undefined) }
  }
  async importLegacy(input: PiLegacyInput): Promise<PiSessionHandle> {
    const sourceFormatVersion = input.sourceFormatVersion ?? 2
    if (!Number.isSafeInteger(sourceFormatVersion) || ![1, 2].includes(sourceFormatVersion)) fail('INVALID_FORMAT', 'Only legacy message formats 1 and 2 are supported')
    if (!Array.isArray(input.messages)) fail('INVALID_MESSAGE', 'Legacy messages must be an array')
    const messages = jsonClone(input.messages)
    const sdkMessages = mapLegacyMessagesForPi(messages)
    // Keep idempotency tied to the original input, not the converted projection.
    const fingerprint = hash(JSON.stringify({ sourceFormatVersion, messages }))
    const unlock = await this.lock(input.sid)
    try {
      const existing = await this.load(input.sid)
      if (existing) {
        if (existing.manifest.import?.fingerprint === fingerprint) return existing
        fail('IMPORT_CONFLICT', 'Session already exists with different history; source retained')
      }
      const original = input.sourcePath ? await fs.readFile(input.sourcePath) : Buffer.from(`${JSON.stringify({ formatVersion: sourceFormatVersion, messages }, null, 2)}\n`)
      const source = parseJson(original.toString('utf8'), 'legacy original')
      if (input.sourcePath) {
        const sourceMessages = Array.isArray(source) ? source : object(source) ? source.messages : undefined
        if (JSON.stringify(sourceMessages) !== JSON.stringify(messages)) fail('IMPORT_CONFLICT', 'Source file messages do not match the supplied import snapshot')
      }
      if (legacyNeedsUsageBoundary(source) && source.id !== input.sid) fail('LEGACY_USAGE_BOUNDARY_UNVERIFIED', 'Legacy fork source identity does not match the requested session')
      const parentOriginal = legacyNeedsUsageBoundary(source) ? await this.legacyParentOriginal(source) : undefined
      const inheritedCount = parentOriginal ? legacyInheritedMessageCount(source as Record<string, unknown> & { messages: unknown[] },
        parseJson(parentOriginal.toString('utf8'), 'legacy parent original')) : undefined
      const dangling = danglingCalls(sdkMessages)
      const descriptor: PiLegacyImport = { formatVersion: 1, sourceFormatVersion, fingerprint, originalFile: 'legacy.original.json', originalFingerprint: hash(original),
        ...(messages.some((message) => object(message) && message.role === 'notice') ? { noticeMappingVersion: 1 as const } : {}),
        ...(input.sourcePath ? { sourcePath: path.resolve(input.sourcePath) } : {}), status: dangling.length ? 'uncertain-tool-calls' : 'complete', danglingToolCallIds: dangling }
      return await this.publish(input.sid, input.cwd, async (stage) => {
        const originalFile = path.join(stage, 'legacy.original.json')
        await fs.writeFile(originalFile, original, { flag: 'wx' })
        await syncFile(originalFile)
        if (parentOriginal) {
          const parentFile = path.join(stage, 'legacy.parent.original.json')
          await fs.writeFile(parentFile, parentOriginal, { flag: 'wx' })
          await syncFile(parentFile)
        }
        const manager = await this.emptyManager(stage, input.cwd)
        const entryIds = sdkMessages.map((message) => manager.appendMessage(message))
        if (parentOriginal && inheritedCount !== undefined) descriptor.inheritedUsage = {
          formatVersion: 1, parentSid: String((source as Record<string, unknown>).parentId),
          parentOriginalFile: 'legacy.parent.original.json', parentOriginalFingerprint: hash(parentOriginal),
          messageCount: inheritedCount, throughEntryId: inheritedCount ? entryIds[inheritedCount - 1] : null
        }
        return manager
      }, { previousBackend: 'legacy-messages', import: descriptor })
    } finally { await unlock() }
  }
  async fork(source: PiSessionHandle, input: { sid: string; entryId?: string | null; cwd?: string }): Promise<PiSessionHandle> {
    if (input.sid === source.manifest.sid) fail('INVALID_FORK', 'An independent fork needs a new host session ID')
    const lease = await source.acquireWriter()
    try {
      const entryId = input.entryId === undefined ? lease.manager.getLeafId() : input.entryId
      if (entryId !== null && !lease.manager.getEntry(entryId)) fail('ENTRY_NOT_FOUND', `Unknown fork entry ${entryId}`)
      const unlock = await this.lock(input.sid)
      try {
        if (await exists(this.paths(input.sid).directory)) fail('SESSION_EXISTS', `Session ${input.sid} already exists`)
        const cwd = input.cwd ?? lease.manager.getCwd()
        return await this.publish(input.sid, cwd, async (stage) => {
          if (entryId === null) return this.emptyManager(stage, cwd)
          const fork = SessionManager.forkFrom(source.sessionFile, cwd, stage)
          const copiedFile = fork.getSessionFile()!
          fork.createBranchedSession(entryId)
          await fs.rm(copiedFile, { force: true })
          return fork
        }, { forkedFrom: { sid: source.manifest.sid, entryId, sdkSessionId: lease.manager.getSessionId() } })
      } finally { await unlock() }
    } finally { await lease.release() }
  }
}

export class PiSessionHandle {
  readonly store: PiSessionStore
  readonly generation = randomUUID()
  private currentManager: SessionManager
  private currentManifest: PiSessionManifest
  private currentSnapshot: PiSessionSnapshot
  private leased = false
  private closed = false
  constructor(store: PiSessionStore, manager: SessionManager, manifest: PiSessionManifest, snapshot: PiSessionSnapshot) {
    this.store = store; this.currentManifest = manifest; this.currentSnapshot = snapshot
    // Keep one object identity for AgentSession's whole lifetime. A closed generation can
    // never append, even if an old async callback still holds its manager reference.
    const writes = new Set(['setSessionFile', 'newSession', 'branch', 'resetLeaf', 'branchWithSummary', 'createBranchedSession'])
    const methods = new Map<PropertyKey, unknown>()
    this.currentManager = new Proxy(manager, { get: (target, property) => {
      const value = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      if (!methods.has(property)) methods.set(property, (...args: unknown[]) => {
        const writing = typeof property === 'string' && (writes.has(property) || property.startsWith('append') || property.startsWith('_'))
        if (writing && this.closed) fail('SESSION_CLOSED', 'This SDK manager generation is closed')
        if (writing && !this.leased) fail('WRITER_LEASE_REQUIRED', 'SDK writes require handle.withWriter/acquireWriter ownership')
        return Reflect.apply(value, target, args)
      })
      return methods.get(property)
    } })
  }
  /** Must be called after an idle configuration rebuild, before replacing the SDK session. */
  close(): void {
    if (this.leased) fail('WRITER_BUSY', 'Cannot close an SDK manager while its writer lease is active')
    this.closed = true
  }
  get isClosed(): boolean { return this.closed }
  /** Read-only outside acquireWriter/withWriter. Never restore this from agent.state.messages. */
  get manager(): SessionManager { return this.currentManager }
  get manifest(): PiSessionManifest { return jsonClone(this.currentManifest) }
  get snapshot(): PiSessionSnapshot { return { ...this.currentSnapshot } }
  get sessionFile(): string { return this.store.paths(this.currentManifest.sid).sessionFile }
  readActiveMessages(): Message[] { return jsonClone(this.currentManager.buildSessionContext().messages) as Message[] }
  /** Stable SDK IDs remain valid across rewind, restart and independent forks. Index is zero based. */
  locateTurn(target: { entryId: string } | { userTurnIndex: number }): PiTurnTarget {
    const branch = this.currentManager.getBranch()
    let userIndex = -1
    const turns: PiTurnTarget[] = []
    for (const entry of branch) {
      if (entry.type === 'message' && entry.message.role === 'user') {
        userIndex += 1
        turns.push({ userEntryId: entry.id, parentEntryId: entry.parentId, userTurnIndex: userIndex, endEntryId: entry.id })
      }
      if (turns.length) turns[turns.length - 1].endEntryId = entry.id
    }
    const found = 'entryId' in target ? turns.find((turn) => {
      const start = branch.findIndex((entry) => entry.id === turn.userEntryId)
      const end = branch.findIndex((entry) => entry.id === turn.endEntryId)
      return branch.slice(start, end + 1).some((entry) => entry.id === target.entryId)
    }) : Number.isSafeInteger(target.userTurnIndex) && target.userTurnIndex >= 0 ? turns[target.userTurnIndex] : undefined
    if (!found) fail('TURN_NOT_FOUND', 'Target user turn is not on the active SDK branch')
    return { ...found }
  }
  async acquireWriter(expected: PiSessionSnapshot = this.snapshot): Promise<PiWriterLease> {
    if (this.closed) fail('SESSION_CLOSED', 'This SDK manager generation is closed')
    if (this.leased) fail('WRITER_BUSY', 'This handle already owns a writer lease')
    const unlock = await this.store.lock(this.currentManifest.sid)
    let acquired = false
    try {
      const fresh = await this.store.load(this.currentManifest.sid)
      if (this.closed) fail('SESSION_CLOSED', 'This SDK manager generation was closed while acquiring ownership')
      if (!fresh || fresh.snapshot.revision !== expected.revision || fresh.snapshot.fingerprint !== expected.fingerprint ||
          this.currentSnapshot.revision !== expected.revision || this.currentSnapshot.fingerprint !== expected.fingerprint ||
          fresh.manager.getLeafId() !== this.currentManager.getLeafId() || fresh.manager.getEntryCount() !== this.currentManager.getEntryCount()) fail('STALE_SNAPSHOT', 'SDK session changed since this handle was opened')
      // Do not swap the manager: an AgentSession may already retain this exact object.
      this.leased = true; acquired = true
      let released = false
      const manager = this.currentManager
      const commit = async (): Promise<PiSessionSnapshot> => {
        if (released) fail('LEASE_RELEASED', 'Writer lease is already released')
        if (manager.getSessionFile() !== this.sessionFile || manager.getSessionId() !== this.currentManifest.sdkSessionId) fail('SESSION_SWITCHED', 'Writer changed the SDK session file/identity')
        const bytes = await fs.readFile(this.sessionFile)
        validateTranscript(bytes, manager.getSessionId())
        if (bytes.length < this.currentManifest.committedBytes || hash(bytes.subarray(0, this.currentManifest.committedBytes)) !== this.currentManifest.committedFingerprint) fail('HISTORY_CHANGED', 'Writer replaced committed SDK history')
        const disk = SessionManager.open(this.sessionFile, path.dirname(this.sessionFile))
        if (disk.getLeafId() !== manager.getLeafId() || disk.getEntryCount() !== manager.getEntryCount()) fail('UNPERSISTED_LEAF', 'Use handle.branch/rewind or append a durable branch marker before committing')
        await syncFile(this.sessionFile)
        const manifest: PiSessionManifest = { ...this.currentManifest, revision: this.currentManifest.revision + 1, activeLeafId: manager.getLeafId(), committedBytes: bytes.length, committedFingerprint: hash(bytes), updatedAt: new Date().toISOString() }
        await atomicJson(this.store.paths(manifest.sid).manifestFile, manifest)
        this.currentManifest = manifest; this.currentSnapshot = { revision: manifest.revision, fingerprint: hash(bytes) }
        return this.snapshot
      }
      return { manager, commit, release: async () => {
        if (released) return
        try { await commit() } finally { released = true; this.leased = false; await unlock() }
      } }
    } finally { if (!acquired) await unlock() }
  }
  async withWriter<T>(callback: (manager: SessionManager) => T | Promise<T>, expected?: PiSessionSnapshot): Promise<T> {
    const lease = await this.acquireWriter(expected)
    try { return await callback(lease.manager) } finally { await lease.release() }
  }
  async branch(entryId: string | null, expected?: PiSessionSnapshot): Promise<void> {
    await this.withWriter((manager) => { persistPiBranch(manager, entryId) }, expected)
  }
  async rewind(target: { entryId: string } | { userTurnIndex: number }, expected?: PiSessionSnapshot): Promise<PiTurnTarget> {
    const turn = this.locateTurn(target)
    await this.branch(turn.parentEntryId, expected)
    return turn
  }
  async fork(input: { sid: string; entryId?: string | null; cwd?: string }): Promise<PiSessionHandle> { return this.store.fork(this, input) }
}

/** Call within an existing writer lease; pure SDK branch() alone does not persist the leaf. */
export function persistPiBranch(manager: SessionManager, entryId: string | null): string {
  if (entryId === null) manager.resetLeaf()
  else {
    if (!manager.getEntry(entryId)) fail('ENTRY_NOT_FOUND', `Unknown branch entry ${entryId}`)
    manager.branch(entryId)
  }
  return manager.appendCustomEntry(BRANCH_MARKER, { formatVersion: 1, targetEntryId: entryId })
}

/** Record a confirmed host stop inside the turn's writer; never rewrite SDK diagnostics. */
export function persistPiUserAbort(manager: SessionManager): void {
  const entry = [...manager.getBranch()].reverse().find((entry) => entry.type === 'message')
  if (entry?.type === 'message' && entry.message.role === 'assistant' && entry.message.stopReason === 'aborted') {
    manager.appendCustomEntry(USER_ABORT_MARKER, { assistantEntryId: entry.id })
  }
}

/** Preserve SDK provenance through compaction/context edits without modifying canonical messages. */
function transcriptForUi(projection: ReturnType<typeof buildSessionProjection>): unknown[] {
  // Only the active SDK path can confer host intent; raw provider fields cannot.
  // Custom entries have no model-visible messages and the original error stays intact.
  const aborted = new Set<string>()
  for (const { sourceEntry } of projection.entries) {
    if (sourceEntry.type !== 'custom' || sourceEntry.customType !== USER_ABORT_MARKER) continue
    const data = sourceEntry.data as { assistantEntryId?: unknown } | undefined
    if (typeof data?.assistantEntryId === 'string') aborted.add(data.assistantEntryId)
  }
  return jsonClone(projection.entries.flatMap(({ sourceEntry, messages }) => messages.map((message) => ({
    ...message, entryId: sourceEntry.id,
    ...(message.role === 'assistant' ? { userAborted: aborted.has(sourceEntry.id) && message.stopReason === 'aborted' } : {})
  }))))
}

/** Capture synchronously with the owning runtime, before joining a host write queue. */
export function piTranscriptForUi(manager: SessionManager): unknown[] {
  return transcriptForUi(manager.buildSessionProjection())
}

/** For UI adapters that need entry identity as well as the projected active messages. */
export function activePiMessageEntries(manager: SessionManager): SessionEntry[] {
  return manager.buildContextEntries().filter((entry) => entry.type === 'message' || entry.type === 'custom_message' || entry.type === 'compaction' || entry.type === 'branch_summary')
}
