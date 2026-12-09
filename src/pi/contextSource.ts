import { createHash } from 'crypto'
import type { AgentTool } from '@earendil-works/pi-agent-core'

/** Resolve bounded summary source references against this session's authoritative raw transcript. */
export function createContextSourceTool(messages: () => unknown[], entries?: () => Array<{ id: string; message: unknown }>): AgentTool<any> {
  return {
    name: 'read_context_source', label: '回读任务历史证据',
    description: '回读当前会话权威原始消息。SDK摘要使用稳定entryId（包括已压缩原文）；旧离线摘要使用source索引。offset/limit按字符分页，不读取其他会话或任意磁盘。',
    parameters: {
      type: 'object', properties: {
        source: { type: 'integer', minimum: 0 }, entryId: { type: 'string', minLength: 1, maxLength: 128 }, offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 8000 }
      }, oneOf: [{ required: ['source'] }, { required: ['entryId'] }], additionalProperties: false
    },
    readOnly: true, replay: 'safe', executionMode: 'parallel',
    execute: async (_id, args, signal) => {
      signal?.throwIfAborted()
      const source = args.source, entryId = args.entryId, offset = args.offset ?? 0, limit = args.limit ?? 4000
      if ((source === undefined) === (entryId === undefined) ||
        (source !== undefined && (!Number.isSafeInteger(source) || source < 0)) ||
        (entryId !== undefined && (typeof entryId !== 'string' || !entryId || entryId.length > 128)) ||
        !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 8000) {
        throw new Error('历史来源索引或分页参数无效')
      }
      const history = source !== undefined ? messages() : undefined
      const raw = history ? history[source] : entries?.().find((entry) => entry.id === entryId)?.message
      if (raw === undefined) throw new Error('来源不属于当前会话历史，请读取最新摘要后重试')
      const text = JSON.stringify(raw)
      if (offset > text.length) throw new Error('历史分页偏移超过消息长度')
      const end = Math.min(text.length, offset + limit)
      const details = { ...(entryId !== undefined ? { entryId } : { source }), offset, chars: text.length, sha256: createHash('sha256').update(text).digest('hex'),
        ...(end < text.length ? { nextOffset: end } : {}), content: text.slice(offset, end) }
      return { content: [{ type: 'text', text: JSON.stringify(details) }], details, structuredContent: details }
    }
  } as AgentTool<any>
}
