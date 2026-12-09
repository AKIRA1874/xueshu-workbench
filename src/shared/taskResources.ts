export type TaskResourceKind = 'skill' | 'prompt' | 'extension'
export type TaskResourceScope = 'workspace' | 'user'

export interface TaskResourceInfo {
  id: string
  kind: TaskResourceKind
  scope: TaskResourceScope
  name: string
  description: string
  path: string
  enabled: boolean
  selected: boolean
  shadowedBy?: string
  version?: string
  sha256?: string
  entry?: string
  trusted?: boolean
}

export interface TaskResourceIssue {
  path: string
  stage: 'state' | 'discover' | 'conflict' | 'load' | 'extension'
  message: string
}

export interface TaskResourceSource {
  catalogId: string
  generation: number
  resourceId: string
  kind: TaskResourceKind
  name: string
  scope: TaskResourceScope
  path: string
  /** SHA-256 of the exact loaded bytes; snapshots contain no resource body. */
  sha256: string
}

export interface LoadedTaskResource extends TaskResourceSource {
  loadedAt: number
}

/** Host-only SDK user-message metadata. Persist before appendMessage; never infer it from user text. */
export interface TaskResourceMessageBinding {
  version: 1
  source: TaskResourceSource
  /** Exact native resource prefix in the first text part (or string content), excluding user args. */
  span: { length: number; sha256: string }
}

export interface LoadedTaskSkill {
  text: string
  resourceId: string
  source: TaskResourceSource
}

export interface TaskResourceSnapshot {
  version: 1
  /** Distinguishes workspace services even when both are at generation 1. */
  catalogId: string
  generation: number
  resources: TaskResourceInfo[]
  loaded: LoadedTaskResource[]
  issues: TaskResourceIssue[]
}

/** Hash covers manifest bytes and entry bytes. Host JS is trusted code, NOT a sandbox. */
export interface ExtensionTrustRequest {
  id: string
  entry: string
  version: string
  sha256: string
}

export type TaskResourceReply<T> = { ok: true; value: T } | { ok: false; error: string }
export interface ExpandedResourceCommand {
  text: string
  resourceId?: string
  source?: TaskResourceSource
  kind?: 'skill' | 'prompt'
}

/** Deliberately separate from the application config/session APIs. */
export interface TaskResourcesApi {
  list(): Promise<TaskResourceReply<TaskResourceSnapshot>>
  reload(): Promise<TaskResourceReply<TaskResourceSnapshot>>
  setEnabled(id: string, enabled: boolean): Promise<TaskResourceReply<TaskResourceSnapshot>>
  trust(request: ExtensionTrustRequest): Promise<TaskResourceReply<TaskResourceSnapshot>>
  revoke(id: string): Promise<TaskResourceReply<TaskResourceSnapshot>>
  loadSkill(name: string): Promise<TaskResourceReply<LoadedTaskSkill>>
  expand(text: string): Promise<TaskResourceReply<ExpandedResourceCommand>>
}

export const TASK_RESOURCE_CHANNELS = {
  list: 'taskResources:list', reload: 'taskResources:reload', enabled: 'taskResources:enabled',
  trust: 'taskResources:trust', revoke: 'taskResources:revoke',
  loadSkill: 'taskResources:loadSkill', expand: 'taskResources:expand'
} as const

/** Preload may expose this factory's result through contextBridge; no Electron import required. */
export function createTaskResourcesApi(invoke: (channel: string, payload?: unknown) => Promise<unknown>): TaskResourcesApi {
  const call = <T>(channel: string, payload?: unknown) => invoke(channel, payload) as Promise<TaskResourceReply<T>>
  return {
    list: () => call(TASK_RESOURCE_CHANNELS.list),
    reload: () => call(TASK_RESOURCE_CHANNELS.reload),
    setEnabled: (id, enabled) => call(TASK_RESOURCE_CHANNELS.enabled, { id, enabled }),
    trust: (request) => call(TASK_RESOURCE_CHANNELS.trust, request),
    revoke: (id) => call(TASK_RESOURCE_CHANNELS.revoke, { id }),
    loadSkill: (name) => call(TASK_RESOURCE_CHANNELS.loadSkill, { name }),
    expand: (text) => call(TASK_RESOURCE_CHANNELS.expand, { text })
  }
}
