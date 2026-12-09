/**
 * 模型历史（transcript）与界面消息之间的投影与对齐（v11 A-06）。
 *
 * 运行期间主进程同步落盘的是 transcript；界面消息由渲染层另行保存。
 * 应用在运行中被关掉时，两者可能对不上：这里提供三个纯函数——
 * - uiFromTranscript：从 transcript 投影出一份完整的界面消息；
 * - uiConsistentWith：落盘前对齐，界面落后于历史时改用投影，保证文件里两者轮次一致；
 * - danglingToolCalls：找出「调用了、没有结果」的步骤，续跑前要先核实。
 */

export interface TranscriptToolCall {
  type: 'toolCall'
  id: string
  name: string
  arguments: unknown
}

interface MessageLike {
  /** SDK provenance is supplied only to the UI projection, never to a model. */
  entryId?: string
  messageId?: string
  id?: string
  queueId?: string
  role?: string
  content?: unknown
  toolCallId?: string
  toolName?: string
  isError?: boolean
  errorMessage?: string
  stopReason?: string
  /** UI-only host provenance resolved from the active SDK entry, never error text. */
  userAborted?: boolean
  timestamp?: number
  usage?: unknown
  /** Host-validated metadata attached to this exact SDK user message before append. */
  request?: unknown
}

export interface TranscriptUiRequest {
  text: string
  images: string[]
  context?: string
}

export interface UiToolRun {
  id: string
  name: string
  args: unknown
  status: 'running' | 'done' | 'error'
  preview?: string
  change?: unknown
}

export interface UiMessage {
  id: string
  /** Canonical SDK owner; independent of cache order, text and renderer drafts. */
  entryId?: string
  /** Stable owner for user messages consumed from the legacy steering/follow-up queue. */
  queueId?: string
  role: 'user' | 'assistant'
  content: string
  tools: UiToolRun[]
  streaming?: boolean
  error?: string
  usage?: unknown
  interrupted?: boolean
  request?: TranscriptUiRequest
  images?: { path: string }[]
}

/** 把 content 里的文字块拼出来；图片等非文字块忽略 */
export function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      const b = block as { type?: string; text?: string } | null
      return b && b.type === 'text' && typeof b.text === 'string' ? b.text : ''
    })
    .join('')
    .trim()
}

function toolCallsOf(content: unknown): TranscriptToolCall[] {
  if (!Array.isArray(content)) return []
  return content.filter(
    (block): block is TranscriptToolCall =>
      Boolean(block) && (block as { type?: string }).type === 'toolCall' && typeof (block as { id?: unknown }).id === 'string'
  )
}

/** Entry identity wins; legacy transcripts explicitly retain their historical t-index IDs. */
function messageIdentity(message: MessageLike, index: number): Pick<UiMessage, 'id' | 'entryId' | 'queueId'> {
  if (typeof message.entryId === 'string' && message.entryId) return { id: `pi-${encodeURIComponent(message.entryId)}`, entryId: message.entryId }
  if (typeof message.queueId === 'string' && message.queueId) return { id: `q-${encodeURIComponent(message.queueId)}`, queueId: message.queueId }
  const id = message.messageId || message.id
  return typeof id === 'string' && id ? { id: `m-${encodeURIComponent(id)}` } : { id: `t-${index}` }
}

/** SDK may append only these known, non-authoritative image-processing notes to user text. */
function stripSdkImageHints(value: string): string {
  let text = value
  const hint = /^\[(?:Image omitted: could not be (?:converted to a supported inline image format|resized below the inline image size limit)\.|Image converted from [a-z0-9.+-]+\/[a-z0-9.+-]+ to image\/(?:png|jpeg|gif|webp)\.|Image: original [1-9]\d*x[1-9]\d*, displayed at [1-9]\d*x[1-9]\d*\. Multiply coordinates by \d+\.\d{2} to map to original image\.)\]$/
  // SDK appends one blank line, then joins hints for all images with single newlines.
  // Inspect complete trailing blocks so an unknown line can never be stripped.
  for (let start = text.lastIndexOf('\n\n'); start >= 0; start = text.lastIndexOf('\n\n')) {
    if (!text.slice(start + 2).split('\n').every((line) => hint.test(line))) break
    text = text.slice(0, start)
  }
  return text
}

/** A context edit must not silently replay the original, now different request. */
function sdkUserRequest(message: MessageLike): TranscriptUiRequest | undefined {
  const value = message.request
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const request = value as Record<string, unknown>
  const contentText = stripSdkImageHints(textOfContent(message.content))
  if (typeof request.text !== 'string' || request.text !== contentText ||
      !Array.isArray(request.images) || !request.images.every((image) => typeof image === 'string') ||
      !(request.context === undefined || (typeof request.context === 'string' && request.text.endsWith(request.context)))) return undefined
  return { text: request.text, images: [...request.images] as string[],
    ...(typeof request.context === 'string' ? { context: request.context } : {}) }
}

/** 从模型历史投影出界面消息：与渲染层逐条收到事件后拼出来的结构一致 */
export function uiFromTranscript(messages: unknown[]): UiMessage[] {
  const out: UiMessage[] = []
  /** toolCallId → 它所在的工具行 */
  const toolIndex = new Map<string, UiToolRun>()
  let queueOwnerId: string | undefined
  let queueAssistantIndex = 0
  messages.forEach((raw, i) => {
    const m = (raw ?? {}) as MessageLike
    if (m.role === 'user') {
      queueOwnerId = typeof m.queueId === 'string' && m.queueId ? m.queueId : undefined
      queueAssistantIndex = 0
      const msg: UiMessage = { ...messageIdentity(m, i), role: 'user', content: textOfContent(m.content), tools: [] }
      if (typeof m.entryId === 'string' && m.entryId) {
        // Missing or invalid canonical metadata also clears a stale cache's request.
        const request = sdkUserRequest(m)
        msg.request = request
        msg.images = request?.images.map((path) => ({ path }))
      }
      out.push(msg)
      return
    }
    if (m.role === 'assistant') {
      const calls = toolCallsOf(m.content)
      const interrupted =
        m.stopReason === 'aborted' ||
        m.stopReason === 'error' ||
        (calls.length > 0 && m.stopReason !== 'stop' && m.stopReason !== 'length')
      const identity = messageIdentity(m, i)
      if (queueOwnerId) {
        identity.queueId = queueOwnerId
        if (!m.entryId && !m.messageId && !m.id) {
          identity.id = `qa-${encodeURIComponent(queueOwnerId)}-${queueAssistantIndex}`
        }
        queueAssistantIndex += 1
      }
      const msg: UiMessage = {
        ...identity,
        role: 'assistant',
        content: textOfContent(m.content),
        tools: calls.map((c) => ({ id: c.id, name: c.name, args: c.arguments, status: 'running' as const })),
        error: m.userAborted === true && m.stopReason === 'aborted' ? undefined : m.errorMessage || (m.stopReason === 'error' ? '这一轮出错了' : undefined),
        ...(m.entryId ? { usage: m.usage === undefined ? undefined : structuredClone(m.usage) } : {}),
        interrupted
      }
      for (const c of calls) toolIndex.set(c.id, msg.tools.find((t) => t.id === c.id)!)
      out.push(msg)
      return
    }
    if (m.role === 'toolResult') {
      // 结果按 toolCallId 归到发起它的那一行工具上
      const hit = toolIndex.get(String(m.toolCallId ?? ''))
      if (hit) {
        hit.status = m.isError ? 'error' : 'done'
        hit.preview = textOfContent(m.content).slice(0, 400)
      }
    }
  })
  return out
}

/** 界面消息里的用户提问轮数 */
export function userTurnsOf(ui: unknown[]): number {
  if (!Array.isArray(ui)) return 0
  return ui.filter((m) => (m as { role?: string } | null)?.role === 'user').length
}

/** 用户提问在模型历史里出现的次数（system / notice 不算） */
export function transcriptUserTurnsOf(messages: unknown[]): number {
  return messages.filter((m) => (m as { role?: string } | null)?.role === 'user').length
}

/**
 * 落盘前对齐：同一轮的工具结果和最终正文也可能晚于渲染层草稿，
 * 不能只比较用户轮数；恢复正文时保留对应界面行的稳定 ID 与附加信息。
 */
export function uiConsistentWith(ui: unknown[], messages: unknown[], options: { authoritative?: boolean } = {}): unknown[] {
  const current = Array.isArray(ui) ? ui as UiMessage[] : []
  const authoritative = options.authoritative || messages.some((raw) => {
    const message = (raw ?? {}) as MessageLike
    return Boolean(message.entryId || message.messageId || message.id)
  })
  if (!authoritative && userTurnsOf(current) > transcriptUserTurnsOf(messages)) return current
  const projected = uiFromTranscript(messages)
  // Only unambiguous identity matches may contribute annotations on SDK branches.
  // Equal text, matching roles or a former array position are not provenance.
  const byId = new Map<string, UiMessage | null>()
  for (const row of current) {
    const id = row.entryId ? `pi-${encodeURIComponent(row.entryId)}` : row.id
    byId.set(id, byId.has(id) ? null : row)
  }
  const hasStableIdentity = (row: UiMessage) => authoritative || Boolean(row.entryId || row.queueId)
  const visibleFor = (row: UiMessage, index: number): UiMessage | undefined =>
    hasStableIdentity(row) ? byId.get(row.id) ?? undefined : current[index]
  const same = current.length === projected.length && projected.every((row, index) => {
    const visible = current[index]
    const stableIdentity = hasStableIdentity(row)
    return (!stableIdentity || (visible?.id === row.id && visible.entryId === row.entryId && visible.queueId === row.queueId && visible.streaming === undefined &&
      visible.interrupted === row.interrupted && (!Object.hasOwn(row, 'request') ||
        (JSON.stringify(visible.request) === JSON.stringify(row.request) && JSON.stringify(visible.images) === JSON.stringify(row.images))))) &&
      visible?.role === row.role && visible.content === row.content && visible.error === row.error &&
      (!Object.hasOwn(row, 'usage') || JSON.stringify(visible.usage) === JSON.stringify(row.usage)) &&
      visible.tools?.length === row.tools.length && row.tools.every((tool, i) => {
        const shown = visible.tools[i]
        return shown.id === tool.id && shown.status === tool.status && shown.preview === tool.preview &&
          (!stableIdentity || (shown.name === tool.name && JSON.stringify(shown.args) === JSON.stringify(tool.args)))
      })
  })
  if (same) return current
  return projected.map((row, index) => {
    const visible = visibleFor(row, index)
    const stableIdentity = hasStableIdentity(row)
    if (visible?.role !== row.role || (!stableIdentity && row.role === 'user' && visible.content !== row.content)) return row
    const aligned = { ...visible, ...row, id: stableIdentity ? row.id : visible.id, streaming: false,
      tools: row.tools.map((tool) => ({ ...visible.tools?.find((entry) => entry.id === tool.id), ...tool })) }
    if (stableIdentity) Reflect.deleteProperty(aligned, 'streaming')
    return aligned
  })
}

export interface DanglingToolCall {
  id: string
  name: string
  args: unknown
  /** 发起它的助手消息在 transcript 里的下标 */
  index: number
}

/**
 * 末尾悬空的工具调用：最后一条助手消息发起了调用，其中有些没有对应的结果。
 * 应用在执行工具途中被关掉时就是这样——结果不确定，续跑前必须先核实。
 */
export function danglingToolCalls(messages: unknown[]): DanglingToolCall[] {
  const list = Array.isArray(messages) ? messages : []
  let last = -1
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if ((list[i] as { role?: string } | null)?.role === 'assistant') {
      last = i
      break
    }
  }
  if (last < 0) return []
  const calls = toolCallsOf((list[last] as { content?: unknown }).content)
  if (!calls.length) return []
  const answered = new Set<string>()
  for (let i = last + 1; i < list.length; i += 1) {
    const m = list[i] as { role?: string; toolCallId?: string } | null
    if (m?.role === 'toolResult' && m.toolCallId) answered.add(m.toolCallId)
  }
  return calls.filter((c) => !answered.has(c.id)).map((c) => ({ id: c.id, name: c.name, args: c.arguments, index: last }))
}
