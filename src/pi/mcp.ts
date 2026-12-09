import type { AgentTool } from '@earendil-works/pi-agent-core'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import { createHash, randomUUID } from 'crypto'
import {
  createMcpToolName,
  limitMcpContent,
  McpClient,
  normalizeMcpInputSchema,
  StdioTransport,
  StreamableHttpTransport,
  toMcpModelContent,
  validateMcpServerConfig
} from '@earendil-works/pi-mcp'
import type { McpServerEntry } from '../main/config'

export interface LiveServer {
  client: McpClient
  tools: AgentTool<any>[]
  /** Keep cleanup ownership: McpClient.close discards its transport before awaiting close. */
  transport?: { close(): Promise<void> }
}

export interface McpServerStatus {
  name: string
  state: 'disabled' | 'disconnected' | 'connecting' | 'connected' | 'error'
  toolCount: number
  resources: boolean
  error?: string
}

export const MCP_RESOURCE_LIMITS = { items: 100, bytes: 262144, timeoutMs: 15000, concurrent: 4 } as const

const CONNECT_TIMEOUT_MS = 12_000

function connectTimeout<T>(work: Promise<T>, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 连接超时（${CONNECT_TIMEOUT_MS / 1000} 秒）`)), CONNECT_TIMEOUT_MS)
    work.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}

async function connectServer(
  name: string,
  raw: McpServerEntry,
  log?: (line: string) => void
): Promise<LiveServer> {
  const checked = validateMcpServerConfig(name, raw)
  if (checked.kind === 'invalid') throw new Error(checked.error)
  const config = checked.config
  const transport =
    checked.kind === 'stdio'
      ? new StdioTransport({
          command: String(config.command),
          args: Array.isArray(config.args) ? config.args.map(String) : [],
          cwd: config.cwd as string | undefined,
          env: config.env as Record<string, string> | undefined,
          inheritEnv: true,
          stderr: 'pipe',
          onStderr: (chunk) => log?.(`MCP ${name} stderr: ${chunk.trim().slice(0, 300)}`)
        })
      : new StreamableHttpTransport({
          url: config.url as string,
          headers: config.headers as Record<string, string> | undefined
        })
  const client = new McpClient({
    name: 'xueshu-workbench',
    version: '0.9.7',
    requestTimeoutMs: config.timeout ? config.timeout * 1000 : 60_000
  })
  try {
    await connectTimeout(client.connect(transport), `MCP ${name}`)
    const listed = client.serverCapabilities?.tools
      ? await connectTimeout(client.listTools(), `MCP ${name} 工具列表`)
      : []
    const used = new Set<string>()
    const tools: AgentTool<any>[] = listed.map((tool) => {
      const toolName = createMcpToolName(name, tool.name, (candidate) => used.has(candidate))
      used.add(toolName)
      return {
        name: toolName,
        label: tool.title || `${name}: ${tool.name}`,
        description: tool.description || `MCP 服务器 ${name} 提供的工具 ${tool.name}`,
        parameters: normalizeMcpInputSchema((tool.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>),
        replay: tool.annotations?.readOnlyHint ? 'safe' : 'never',
        ...(tool.annotations?.readOnlyHint ? { readOnly: true } : {}),
        executionMode: tool.annotations?.readOnlyHint ? 'parallel' : 'sequential',
        execute: async (_toolCallId, args, signal) => {
          const result = await client.callTool(tool.name, (args ?? {}) as Record<string, unknown>, { signal })
          const converted = await toMcpModelContent(name, result)
          const limited = await limitMcpContent(converted)
          return {
            content: limited.content as never,
            details: {
              server: name,
              tool: tool.name,
              isError: Boolean(result.isError),
              fullOutputPath: limited.fullOutputPath
            },
            isError: Boolean(result.isError)
          }
        }
      }
    })
    log?.(`MCP ${name} 已连接，${tools.length} 个工具`)
    return { client, tools, transport }
  } catch (err) {
    await client.close().catch(() => undefined)
    throw err
  }
}

/**
 * 外部 MCP 工具池。按配置指纹缓存连接；配置不变时切模型不重连。
 * 单个服务器失败只记日志，不影响其他服务器和本机工具。
 */
export class McpManager {
  private servers = new Map<string, LiveServer>()
  private cleanupFailed = new Set<string>()
  private entries: Record<string, McpServerEntry> = {}
  private states = new Map<string, McpServerStatus>()
  private connecting: Promise<unknown> = Promise.resolve()
  private requests = new Map<string, { server: string; controller: AbortController }>()
  private resourcePages = new Map<string, { server: string; kind: 'resources' | 'templates'; cursor?: string; offset: number; fingerprint: string; expires: number }>()

  constructor(private readonly connect = connectServer) {}

  status(): McpServerStatus[] {
    return [...this.states.values()].map((s) => {
      const live = this.servers.get(s.name)
      return { ...s, ...(s.state === 'connected' && live?.client.connectionState === 'closed' ? { state: 'disconnected' as const } : {}) }
    })
  }

  private queue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.connecting.then(work, work)
    this.connecting = next.catch(() => undefined)
    return next
  }

  private async disconnect(name: string): Promise<void> {
    for (const request of this.requests.values()) if (request.server === name) request.controller.abort()
    for (const [cursor, page] of this.resourcePages) if (page.server === name) this.resourcePages.delete(cursor)
    const live = this.servers.get(name)
    if (!live) return
    try {
      if (this.cleanupFailed.has(name)) {
        // A second client.close() alone can resolve without touching the lost transport.
        if (!live.transport) throw new Error('Cleanup transport is unavailable')
        await live.transport.close()
      } else await live.client.close()
    } catch {
      this.cleanupFailed.add(name)
      const error = `MCP ${name} 关闭失败；连接清理仍未完成，请重试（未显示敏感信息）`
      this.states.set(name, { name, state: 'error', toolCount: 0, resources: false, error })
      throw new Error(error)
    }
    this.cleanupFailed.delete(name)
    this.servers.delete(name)
    this.states.delete(name)
  }

  private async disconnectMany(names: string[]): Promise<void> {
    const results = await Promise.allSettled(names.map((name) => this.disconnect(name)))
    const errors = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : [])
    if (errors.length) throw new AggregateError(errors, 'MCP 关闭失败；部分连接清理仍未完成，请重试')
  }

  private async open(name: string, raw: McpServerEntry, log?: (line: string) => void): Promise<void> {
    this.states.set(name, { name, state: raw.enabled === false ? 'disabled' : 'connecting', toolCount: 0, resources: false })
    if (raw.enabled === false) return
    try {
      const live = await this.connect(name, raw, log)
      this.servers.set(name, live)
      this.states.set(name, { name, state: 'connected', toolCount: live.tools.length, resources: Boolean(live.client.serverCapabilities?.resources) })
    } catch (cause) {
      // Categorize without returning or logging raw endpoint/header/environment values.
      const detail = cause instanceof Error ? cause.message : String(cause)
      const error = /401|403|unauthori[sz]ed|authentication|认证/i.test(detail) ? '认证失败；请检查服务器凭据（未显示敏感信息）'
        : /timeout|超时/i.test(detail) ? '连接超时；请检查服务器进程或网络'
          : '连接失败；请检查服务器配置、进程或网络'
      this.states.set(name, { name, state: 'error', toolCount: 0, resources: false, error })
      log?.(`MCP ${name} ${error}`)
    }
  }

  ensure(entries: Record<string, McpServerEntry> | undefined, log?: (line: string) => void): Promise<AgentTool<any>[]> {
    const next = structuredClone(entries ?? {})
    return this.queue(async () => {
      const removed = [...new Set([...Object.keys(this.entries), ...this.servers.keys()])]
        .filter((name) => this.cleanupFailed.has(name) || JSON.stringify(this.entries[name]) !== JSON.stringify(next[name]))
      await this.disconnectMany(removed)
      for (const name of removed) this.states.delete(name)
      for (const [name, raw] of Object.entries(next)) {
        if (JSON.stringify(this.entries[name]) !== JSON.stringify(raw) || !this.states.has(name)) await this.open(name, raw, log)
      }
      this.entries = next
      return [...this.servers.values()].flatMap((live) => live.tools)
    })
  }

  reconnect(name: string, log?: (line: string) => void): Promise<McpServerStatus[]> {
    return this.queue(async () => {
      if (!Object.hasOwn(this.entries, name)) throw new Error('未知 MCP 服务器')
      await this.disconnect(name)
      await this.open(name, this.entries[name], log)
      return this.status()
    })
  }

  cancelResource(requestId: string): boolean {
    const request = this.requests.get(requestId)
    request?.controller.abort()
    return Boolean(request)
  }

  private async resourceRequest<T>(server: string, requestId: string, work: (client: McpClient, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (!requestId || requestId.length > 200 || this.requests.has(requestId)) throw new Error('资源请求 ID 无效或重复')
    if (this.requests.size >= MCP_RESOURCE_LIMITS.concurrent) throw new Error('资源请求并发已达上限（4）')
    const live = this.servers.get(server)
    if (!live || !live.client.serverCapabilities?.resources) throw new Error('服务器未连接或不支持资源')
    const controller = new AbortController()
    this.requests.set(requestId, { server, controller })
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    const interrupted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new Error('资源请求已取消或超时'))
      controller.signal.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => controller.abort(), MCP_RESOURCE_LIMITS.timeoutMs)
    })
    try {
      return await Promise.race([Promise.resolve().then(() => {
        controller.signal.throwIfAborted()
        return work(live.client, controller.signal)
      }), interrupted])
    } finally {
      if (timer) clearTimeout(timer)
      if (onAbort) controller.signal.removeEventListener('abort', onAbort)
      this.requests.delete(requestId)
    }
  }

  resources(req: { server: string; kind: 'resources' | 'templates'; cursor?: string; requestId: string }): Promise<{ items: Record<string, string>[]; nextCursor?: string; truncated: boolean; untrusted: true }> {
    if (req.kind !== 'resources' && req.kind !== 'templates') throw new Error('资源列表类型无效')
    if (req.cursor && req.cursor.length > 4096) throw new Error('资源游标过长')
    return this.resourceRequest(req.server, req.requestId, async (client, signal) => {
      for (const [cursor, page] of this.resourcePages) if (page.expires <= Date.now()) this.resourcePages.delete(cursor)
      const continuation = req.cursor?.startsWith('heimao-page:') ? this.resourcePages.get(req.cursor) : undefined
      if (req.cursor?.startsWith('heimao-page:') && (!continuation || continuation.server !== req.server || continuation.kind !== req.kind)) throw new Error('本地资源续页已过期或不属于当前服务器，请刷新列表')
      const nativeCursor = continuation ? continuation.cursor : req.cursor
      const options = { signal, timeoutMs: MCP_RESOURCE_LIMITS.timeoutMs }
      const page = req.kind === 'templates' ? await client.listResourceTemplatesPage(nativeCursor, options) : await client.listResourcesPage(nativeCursor, options)
      const source = 'resources' in page ? page.resources : page.resourceTemplates
      const fingerprint = createHash('sha256').update(JSON.stringify(source)).digest('hex')
      if (continuation && continuation.fingerprint !== fingerprint) throw new Error('服务器资源页在续页期间已变化，请刷新列表以免遗漏')
      let bytes = 2
      let offset = continuation?.offset ?? 0
      const items: Record<string, string>[] = []
      while (offset < source.length && items.length < MCP_RESOURCE_LIMITS.items) {
        const raw = source[offset]
        const item: Record<string, string> = {}
        for (const key of ['name', 'title', 'description', 'uri', 'uriTemplate', 'mimeType']) {
          const value = (raw as unknown as Record<string, unknown>)[key]
          if (typeof value === 'string') item[key] = value.slice(0, 4096)
        }
        const size = Buffer.byteLength(JSON.stringify(item)) + (items.length ? 1 : 0)
        if (bytes + size > MCP_RESOURCE_LIMITS.bytes) break
        bytes += size
        items.push(item)
        offset++
      }
      let nextCursor = page.nextCursor?.slice(0, 4096)
      if (offset < source.length) {
        nextCursor = `heimao-page:${randomUUID()}`
        while (this.resourcePages.size >= 32) this.resourcePages.delete(this.resourcePages.keys().next().value!)
        this.resourcePages.set(nextCursor, { server: req.server, kind: req.kind, cursor: nativeCursor, offset, fingerprint, expires: Date.now() + 300000 })
      }
      if (continuation && req.cursor) this.resourcePages.delete(req.cursor)
      return { items, ...(nextCursor ? { nextCursor } : {}), truncated: offset < source.length, untrusted: true }
    })
  }

  readResource(req: { server: string; uri: string; requestId: string }): Promise<{ contents: Record<string, string>[]; truncated: boolean; untrusted: true }> {
    if (!req.uri || req.uri.length > 8192) throw new Error('资源 URI 无效')
    return this.resourceRequest(req.server, req.requestId, async (client, signal) => {
      const result = await client.readResource(req.uri, { signal, timeoutMs: MCP_RESOURCE_LIMITS.timeoutMs })
      let remaining = MCP_RESOURCE_LIMITS.bytes
      let truncated = result.contents.length > MCP_RESOURCE_LIMITS.items
      const contents: Record<string, string>[] = []
      for (const content of result.contents.slice(0, MCP_RESOURCE_LIMITS.items)) {
        const item: Record<string, string> = { uri: String(content.uri).slice(0, 8192) }
        if (content.mimeType) item.mimeType = content.mimeType.slice(0, 256)
        const value = 'text' in content ? content.text : content.blob
        const buffer = Buffer.from(value)
        const take = Math.max(0, remaining - Buffer.byteLength(JSON.stringify(item)) - 32)
        item['text' in content ? 'text' : 'blob'] = buffer.subarray(0, take).toString('utf8')
        if (buffer.length > take) truncated = true
        remaining -= Buffer.byteLength(JSON.stringify(item))
        if (remaining < 0) { truncated = true; break }
        contents.push(item)
        if (remaining < 32) { truncated = true; break }
      }
      // Deliberately returned as data only, never registered as tools or model instructions.
      return { contents, truncated, untrusted: true }
    })
  }

  closeAll(): Promise<void> {
    return this.queue(async () => {
      await this.disconnectMany([...this.servers.keys()])
      this.entries = {}
      this.states.clear()
    })
  }
}

export const mcpManager = new McpManager()

/** 去掉 JSONC 的 // 与 /* *\/ 注释，保留字符串里的内容 */
function stripJsonComments(source: string): string {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    const next = source[i + 1]
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1
      out += '\n'
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1
      i += 1
      continue
    }
    out += ch
  }
  return out
}

function pickServerEntry(raw: unknown): McpServerEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const type = r.type === 'stdio' || r.type === 'http' || r.type === 'streamable-http' ? r.type : undefined
  const entry: McpServerEntry = {
    type: type === 'streamable-http' ? 'http' : type,
    command: typeof r.command === 'string' ? r.command : undefined,
    args: Array.isArray(r.args) ? r.args.map(String) : undefined,
    env: r.env && typeof r.env === 'object' && !Array.isArray(r.env) ? (r.env as Record<string, string>) : undefined,
    cwd: typeof r.cwd === 'string' ? r.cwd : undefined,
    url: typeof r.url === 'string' ? r.url : undefined,
    headers: r.headers && typeof r.headers === 'object' && !Array.isArray(r.headers) ? (r.headers as Record<string, string>) : undefined,
    enabled: typeof r.enabled === 'boolean' ? r.enabled : undefined,
    description: typeof r.description === 'string' ? r.description : undefined,
    timeout: typeof r.timeout === 'number' ? r.timeout : undefined
  }
  return entry.command || entry.url ? entry : null
}

/**
 * 读 pi CLI 的用户级与标准 MCP 配置，转成本应用的 mcpServers。
 * 只读，不复制 OAuth 凭据；需要登录的服务器会由 pi-mcp 返回 401，界面上再单独处理。
 */
export async function importPiMcpConfig(): Promise<{ ok: boolean; files: string[]; servers: Record<string, McpServerEntry>; error?: string }> {
  const home = os.homedir()
  const candidates = [path.join(home, '.pi', 'agent', 'mcp.json'), path.join(home, '.config', 'mcp', 'mcp.json')]
  const files: string[] = []
  const servers: Record<string, McpServerEntry> = {}
  let lastError = ''
  for (const file of candidates) {
    try {
      const raw = await fs.readFile(file, 'utf-8')
      const parsed = JSON.parse(stripJsonComments(raw)) as { mcpServers?: Record<string, unknown> }
      const list = parsed.mcpServers ?? {}
      let count = 0
      for (const [name, value] of Object.entries(list)) {
        const entry = pickServerEntry(value)
        if (entry) {
          servers[name] = entry
          count += 1
        }
      }
      files.push(`${file}（${count} 个）`)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') lastError = `${file}: ${(err as Error).message}`
    }
  }
  if (files.length === 0 && lastError) return { ok: false, files, servers, error: lastError }
  return { ok: true, files, servers }
}
