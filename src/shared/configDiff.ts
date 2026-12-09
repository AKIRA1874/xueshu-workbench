/**
 * 配置字段级补丁：只把「真正变了」的字段交给主进程，避免整份覆盖把别处刚改的设置抹掉。
 * 数组整体比较（providers 这类列表改动就整段提交）；对象递归；其余按值比较。
 */
export function diffConfig<T extends Record<string, unknown>>(base: T, next: T, depth = 0): Partial<T> {
  const out: Record<string, unknown> = {}
  if (depth > 8) return out as Partial<T>
  const isPlain = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v)
  for (const key of Object.keys(next)) {
    const a = (base as Record<string, unknown> | null | undefined)?.[key]
    const b = next[key]
    if (b === undefined) continue
    if (isPlain(a) && isPlain(b)) {
      const sub = diffConfig(a as never, b as never, depth + 1)
      if (Object.keys(sub).length > 0) out[key] = sub
      continue
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      if (JSON.stringify(a) !== JSON.stringify(b)) out[key] = b
      continue
    }
    if (a !== b) out[key] = b
  }
  return out as Partial<T>
}

/**
 * 一次配置变更对「正在进行的会话」有多大影响（v11 A-01）。
 * - keep：完全不碰会话也能生效（主题、字号、翻译/论文默认值……）；
 * - hot：只需要原地热切换（对话槽的思考档）；
 * - rebuild：模型、权限、运行参数、工作目录、MCP、媒体模型变了，会话要重建才能跟上——
 *   但必须用同一个会话 id 和同一份历史重建，不能另起一个新会话把上下文丢掉。
 *
 * 只比较会话真正读的那几项；llm 是派生快照，网络代理另有入口，都不算。
 */
export type SessionImpact = 'keep' | 'hot' | 'rebuild'

interface SessionConfigLike {
  providers?: unknown
  activeModel?: unknown
  defaults?: { chat?: unknown }
  permission?: unknown
  workspace?: unknown
  runtime?: unknown
  media?: unknown
  mcpServers?: unknown
}

/** 去掉 undefined 字段后的稳定序列化：patch 里缺的字段和「没给」是同一个意思 */
function stable(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (v !== null && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined)) : v))
}

const SESSION_KEYS = ['providers', 'activeModel', 'permission', 'workspace', 'runtime', 'media', 'mcpServers'] as const

export function sessionImpactOf(prev: SessionConfigLike, next: SessionConfigLike): SessionImpact {
  for (const key of SESSION_KEYS) {
    if (stable(prev[key]) !== stable(next[key])) return 'rebuild'
  }
  const thinkingOf = (cfg: SessionConfigLike): unknown => {
    const chat = cfg.defaults?.chat
    return chat && typeof chat === 'object' ? (chat as { thinking?: unknown }).thinking ?? 'medium' : 'medium'
  }
  const stripThinking = (cfg: SessionConfigLike): unknown => {
    const chat = cfg.defaults?.chat
    if (!chat || typeof chat !== 'object') return chat
    const { thinking: _drop, ...rest } = chat as Record<string, unknown>
    return rest
  }
  if (stable(stripThinking(prev)) !== stable(stripThinking(next))) return 'rebuild'
  if (thinkingOf(prev) !== thinkingOf(next)) return 'hot'
  return 'keep'
}
