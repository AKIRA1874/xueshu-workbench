import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import { TASK_RESOURCE_CHANNELS as channels, type TaskResourceReply } from '../shared/taskResources.ts'
import type { TaskResources } from './taskResources.ts'

export interface TaskResourceIpcDependencies {
  ipc: Pick<IpcMain, 'handle' | 'removeHandler'>
  resources: TaskResources | (() => TaskResources | Promise<TaskResources>)
  /** Required: accept only the application's own trusted top-level window/frame. */
  authorizeSender: (event: IpcMainInvokeEvent) => boolean | Promise<boolean>
  /** Notify the host to rebuild injected tools/advertisements for future turns. */
  onChanged?: () => void | Promise<void>
}

/** No autonomous agent tool receives this management surface or the confirmation callback. */
export function registerTaskResourceIpc(deps: TaskResourceIpcDependencies): () => void {
  const installed: string[] = []
  const record = (value: unknown): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('请求须为对象')
    return value as Record<string, unknown>
  }
  const string = (value: unknown): string => {
    if (typeof value !== 'string' || !value || value.length > 1024 * 1024) throw new Error('请求字段须为非空字符串且不超过 1 MiB')
    return value
  }
  const add = (channel: string, handler: (payload: unknown, resources: TaskResources) => unknown | Promise<unknown>, changed = false) => {
    deps.ipc.handle(channel, async (event, payload): Promise<TaskResourceReply<unknown>> => {
      try {
        if (!await deps.authorizeSender(event)) throw new Error('拒绝来自非受信窗口/子帧的资源请求')
        const resources = typeof deps.resources === 'function' ? await deps.resources() : deps.resources
        const value = await handler(payload, resources)
        if (changed) {
          await deps.onChanged?.()
          // Host assembly can replace the workspace service while awaiting refresh. Return the
          // current authority, including activation diagnostics, rather than a detached old catalog.
          const current = typeof deps.resources === 'function' ? await deps.resources() : deps.resources
          return { ok: true, value: current.snapshot() }
        }
        return { ok: true, value }
      } catch (err) { return { ok: false, error: err instanceof Error ? err.message : String(err) } }
    })
    installed.push(channel)
  }
  const dispose = () => { for (const channel of installed.splice(0)) deps.ipc.removeHandler(channel) }
  try {
    add(channels.list, (_payload, resources) => resources.snapshot())
    add(channels.reload, (_payload, resources) => resources.reload(), true)
    add(channels.enabled, (payload, resources) => {
      const p = record(payload)
      if (typeof p.enabled !== 'boolean') throw new Error('enabled 必须为 boolean')
      return resources.setEnabled(string(p.id), p.enabled)
    }, true)
    add(channels.trust, (payload, resources) => {
      const p = record(payload)
      return resources.trustExtension({ id: string(p.id), entry: string(p.entry), version: string(p.version), sha256: string(p.sha256) })
    }, true)
    add(channels.revoke, (payload, resources) => resources.revokeExtension(string(record(payload).id)), true)
    add(channels.loadSkill, (payload, resources) => resources.loadSkill(string(record(payload).name)))
    add(channels.expand, (payload, resources) => resources.expandCommand(string(record(payload).text)))
  } catch (err) { dispose(); throw err }
  return dispose
}
