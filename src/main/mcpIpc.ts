import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import { mcpManager, type McpManager } from '../pi/mcp'
import type { McpServerEntry } from './config'

export function registerMcpIpc(deps: {
  ipc: Pick<IpcMain, 'handle' | 'removeHandler'>
  manager?: McpManager
  getEntries: () => Promise<Record<string, McpServerEntry>>
  authorizeSender: (event: IpcMainInvokeEvent) => boolean | Promise<boolean>
  log?: (line: string) => void
  onReconnect?: () => Promise<void>
}): () => void {
  const manager = deps.manager ?? mcpManager
  const installed: string[] = []
  const string = (value: unknown, max: number) => {
    if (typeof value !== 'string' || !value || value.length > max) throw new Error('MCP 请求字段无效')
    return value
  }
  const object = (value: unknown): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('MCP 请求须为对象')
    return value as Record<string, unknown>
  }
  const add = (channel: string, handler: (payload: unknown) => unknown | Promise<unknown>) => {
    deps.ipc.handle(channel, async (event, payload) => {
      if (!await deps.authorizeSender(event)) throw new Error('拒绝来自非受信窗口/子帧的 MCP 请求')
      return handler(payload)
    })
    installed.push(channel)
  }
  const dispose = () => { for (const channel of installed.splice(0)) deps.ipc.removeHandler(channel) }
  try {
    add('mcp:status', async () => {
      await manager.ensure(await deps.getEntries(), deps.log)
      return manager.status()
    })
    add('mcp:reconnect', async (value) => {
      const name = string(value, 200)
      await manager.ensure(await deps.getEntries(), deps.log)
      const status = await manager.reconnect(name, deps.log)
      await deps.onReconnect?.()
      return status
    })
    add('mcp:resources', (value) => {
      const req = object(value)
      if (req.kind !== 'resources' && req.kind !== 'templates') throw new Error('资源列表类型无效')
      return manager.resources({ server: string(req.server, 200), kind: req.kind, requestId: string(req.requestId, 200), ...(req.cursor === undefined ? {} : { cursor: string(req.cursor, 4096) }) })
    })
    add('mcp:read', (value) => {
      const req = object(value)
      return manager.readResource({ server: string(req.server, 200), uri: string(req.uri, 8192), requestId: string(req.requestId, 200) })
    })
    add('mcp:cancel', (value) => manager.cancelResource(string(value, 200)))
  } catch (error) { dispose(); throw error }
  return dispose
}
