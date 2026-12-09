import path from 'path'
import { dataDir } from './config'
import { CheckpointStore } from './checkpointStore'
import type { CheckpointEntry } from './checkpointStore'
import type { ChangeSet } from '../shared/changeSet'

export { CheckpointStore, restoreChange, revertChangeHunks } from './checkpointStore'
export type { CheckpointEntry, RestoreResult } from './checkpointStore'

function checkpointPath(sessionId: string): string {
  const safe = String(sessionId || 'ephemeral')
    .replace(/[^\w.\-\u4e00-\u9fa5]/g, '_')
    .slice(0, 120)
  return path.join(dataDir(), 'checkpoints', `${safe}.jsonl`)
}

export function storeForSession(sessionId: string): CheckpointStore {
  return new CheckpointStore(checkpointPath(sessionId))
}

export async function recordCheckpoint(input: {
  sessionId: string
  seq: number
  toolCallId: string
  tool: string
  change: ChangeSet
  now?: number
}): Promise<CheckpointEntry> {
  const entry: CheckpointEntry = {
    id: `cp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    sessionId: input.sessionId,
    seq: input.seq,
    toolCallId: input.toolCallId,
    tool: input.tool,
    at: input.now ?? Date.now(),
    change: input.change
  }
  const store = storeForSession(input.sessionId)
  await store.append(entry)
  return entry
}
