import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { promises as fsPromises } from 'fs'
import path from 'path'
import { openStream } from '../pi/stream'
import { dataDir, type LlmConfig } from '../main/config'

export interface GlossaryItem {
  src: string
  dst: string
}

export type TrStyle = 'academic' | 'literal' | 'plain'

const STYLE_HINT: Record<TrStyle, string> = {
  academic: '用规范的学术书面语，可调整语序但不增删信息。',
  literal: '尽量贴近原文结构与术语，逐句直译，便于对照校读。',
  plain: '用清晰平实的表达，术语首次出现可加简短释义。'
}

// ---------- 本地译文缓存：重复段落直接命中，不用再等模型 ----------
const cache = new Map<string, string>()
let cacheLoaded = false
let cacheDirty = false

function cacheFile(): string {
  return path.join(process.env.XUESHU_DATA_DIR || dataDir(), 'translate-cache.json')
}

/** 提示词一改就 +1：旧缓存必须整体失效，否则改了规则还会拿到旧译文 */
const PROMPT_VERSION = 3

function cacheKey(cfg: LlmConfig, req: TranslateRequest, segment: string): string {
  // 用结构化序列化避免术语中的分隔符碰撞；不把密钥写入缓存标识。
  return createHash('sha256').update(JSON.stringify({
    version: PROMPT_VERSION,
    model: cfg.model,
    provider: cfg.providerId ?? '',
    baseUrl: cfg.baseUrl,
    apiFormat: cfg.apiFormat ?? 'openai',
    thinking: cfg.thinking ?? 'off',
    target: req.target,
    style: req.style,
    glossary: req.glossary,
    refs: req.refs ?? [],
    segment
  })).digest('hex')
}

export function loadCache(): void {
  if (cacheLoaded) return
  cacheLoaded = true
  try {
    const raw = readFileSync(cacheFile(), 'utf8')
    const obj = JSON.parse(raw) as Record<string, string>
    for (const [k, v] of Object.entries(obj)) cache.set(k, v)
  } catch {
    /* 首次运行没有缓存文件 */
  }
}

function lookupCache(cfg: LlmConfig, req: TranslateRequest, segment: string): string | undefined {
  loadCache()
  return req.bypassCache ? undefined : cache.get(cacheKey(cfg, req, segment))
}

function rememberCache(cfg: LlmConfig, req: TranslateRequest, segment: string, text: string): void {
  loadCache()
  if (cache.size > 5000) {
    const first = cache.keys().next().value
    if (first) cache.delete(first)
  }
  cache.set(cacheKey(cfg, req, segment), text)
  cacheDirty = true
}

export async function persistCache(): Promise<void> {
  if (!cacheDirty) return
  cacheDirty = false
  try {
    const obj: Record<string, string> = {}
    for (const [k, v] of cache) obj[k] = v
    await fsPromises.mkdir(path.dirname(cacheFile()), { recursive: true })
    await fsPromises.writeFile(cacheFile(), JSON.stringify(obj), 'utf8')
  } catch {
    /* 缓存写不进去不影响主流程 */
  }
}

export { splitSegments } from '../shared/segments'

function instruction(target: string, style: TrStyle, glossary: GlossaryItem[], refs: string[] = []): string {
  const gl = glossary
    .filter((g) => g.src.trim() && g.dst.trim())
    .slice(0, 80)
    .map((g) => `${g.src} → ${g.dst}`)
    .join('\n')
  const rf = refs
    .map((r) => String(r ?? '').trim())
    .filter(Boolean)
    .slice(0, 3)
    .map((r) => r.slice(0, 600))
    .join('\n---\n')
  return [
    `把分隔线以下的文字翻译成${target}。${STYLE_HINT[style]}`,
    gl ? `必须遵守的术语表（出现即按此译法）：\n${gl}` : '',
    rf ? `同一篇文献里已定稿的译文片段，术语与句式跟它保持一致，但不要照抄、不要合并：\n${rf}` : '',
    '公式、编号、图表引用、文献标记（如 [1]、\\cite{}）原样保留。',
    '只输出译文本身：不要寒暄、不要解释、不要加引号、不要保留分隔线。'
  ]
    .filter(Boolean)
    .join('\n')
}

/** 按原文长度给一个够用的输出上限，避免开太大的 max_tokens */
function budgetFor(text: string): number {
  const rough = Math.round(text.length * 1.8) + 96
  return Math.max(256, Math.min(1600, rough))
}

async function streamOnce(
  cfg: LlmConfig,
  head: string,
  body: string,
  maxTokens: number,
  signal: AbortSignal,
  onDelta?: (text: string) => void
): Promise<string> {
  // 端点偶发不返回/半途停住，pi 的流没有内建超时，这里给它兜一个
  const local = new AbortController()
  const onAbort = (): void => local.abort()
  if (signal.aborted) local.abort()
  else signal.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => local.abort(), 45000)

  const stream = openStream({
    cfg,
    task: 'translate',
    messages: [{ role: 'user', content: `${head}\n\n-----\n\n${body}` }],
    maxTokens,
    temperature: 0.2,
    signal: local.signal,
    disableThinking: (cfg.thinking ?? 'off') === 'off',
    reasoning: cfg.thinking && cfg.thinking !== 'off' ? cfg.thinking : undefined,
    cacheRetention: (cfg.apiFormat ?? 'openai') === 'anthropic' ? 'short' : 'none'
  })

  let text = ''
  let thought = ''
  let completed = false
  try {
    local.signal.throwIfAborted()
    for await (const event of stream as never as AsyncIterable<any>) {
      local.signal.throwIfAborted()
      if (event.type === 'text_delta') {
        const delta = String(event.delta ?? '')
        text += delta
        // 只发新增字符：渲染端负责追加。之前这里发的是累积全文，
        // 渲染端又按增量追加，于是每段显示成「同一段重复十几遍」。
        if (delta) onDelta?.(delta)
      }
      if (event.type === 'thinking_delta') thought += event.delta ?? ''
      if (event.type === 'error') throw new Error(event.error?.errorMessage ?? '模型请求失败')
      if (event.type === 'done') { completed = true; break }
    }
    local.signal.throwIfAborted()
    if (!completed) throw new Error('模型流意外结束，未返回完整译文')
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }

  // 兜底：万一端点仍把结果写进 thinking，取最后一段当译文，别让卡片空着
  if (!text.trim() && thought.trim()) {
    const tail = thought
      .split(/\n{2,}/)
      .map((s) => s.trim())
      .filter(Boolean)
      .pop()
    text = (tail ?? thought).replace(/^[“"「]|[”"」]$/g, '')
    onDelta?.(text)
  }

  return text
    .replace(/^\s*-{3,}\s*/g, '')
    .replace(/^\s*(译文|翻译)[:：]\s*/, '')
    .trim()
}

const HAN = /[\u4e00-\u9fa5]/g

function hanRatio(text: string): number {
  const stripped = text.replace(/\s/g, '')
  if (!stripped) return 0
  return (stripped.match(HAN)?.length ?? 0) / stripped.length
}

function bigrams(text: string): Set<string> {
  const chars = (text.match(HAN) ?? []).join('')
  const out = new Set<string>()
  for (let i = 0; i < chars.length - 1; i++) out.add(chars.slice(i, i + 2))
  return out
}

/** 判断译文是否明显跑飞：长度离谱，或跨语种时没换成目标语种的字 */
function looksOff(source: string, output: string, target: string): boolean {
  const dst = output.trim()
  if (!dst) return true
  const ratio = dst.length / Math.max(1, source.trim().length)
  if (ratio > 3.2 || ratio < 0.22) return true
  const srcHan = hanRatio(source)
  if (target.includes('中') && srcHan > 0.5) return false // 本来就是中文，只做规范化，别拿字面重合去挑刺
  if (target.includes('英')) {
    const letters = (dst.match(/[A-Za-z]/g)?.length ?? 0) / Math.max(1, dst.replace(/\s/g, '').length)
    if (letters < 0.5) return true
  } else if (target.includes('中') && srcHan <= 0.5) {
    if (hanRatio(dst) < 0.35) return true
  }
  return false
}

export interface TranslateRequest {
  segments: string[]
  target: string
  style: TrStyle
  glossary: GlossaryItem[]
  /** 已有译文参考（素材出口 2）：只做术语与句式参考，不照抄 */
  refs?: string[]
  /** 显式重译必须发新请求；成功后刷新同一缓存，后续普通翻译可复用。 */
  bypassCache?: boolean
}

export interface TranslateHooks {
  /** 某段译文的**新增**文本；`seq` 标识这一次尝试，渲染端据此丢弃上一轮的迟到增量 */
  onDelta?: (index: number, text: string, seq: number) => void
  /** 某段译文完成（带该段的定稿全文与 seq，渲染端以它为准覆盖） */
  onSegment?: (index: number, text: string, seq: number) => void
  /** 某段重试两次仍没译出来：不占位，让界面标红提示单独重译 */
  onFail?: (index: number, reason?: string) => void
  onProgress?: (done: number, total: number) => void
}

/**
 * 翻译整篇：逐段流式 + 并发。
 * 这个网关对并发敏感、对「多段一次请求 + 分隔符」也不稳（常切不齐段数又退回逐段，反而更慢），
 * 所以这里只做单段并发，靠 concurrency 控制压力；重复出现的段落走本地缓存直接命中。
 */
export async function translateSegments(
  cfg: LlmConfig,
  req: TranslateRequest,
  signal: AbortSignal,
  hooks: TranslateHooks = {},
  concurrency = 3
): Promise<string[]> {
  const head = instruction(req.target, req.style, req.glossary, req.refs ?? [])
  const siblings = new AbortController()
  const workerSignal = AbortSignal.any([signal, siblings.signal])
  const total = req.segments.length
  const result: string[] = new Array(total).fill('')
  let done = 0
  let cursor = 0

  const worker = async (): Promise<void> => {
    while (!workerSignal.aborted) {
      const index = cursor++
      if (index >= total) return
      const seg = req.segments[index]
      const cached = lookupCache(cfg, req, seg)
      if (cached) {
        result[index] = cached
        const seq = Date.now()
        hooks.onDelta?.(index, cached, seq)
        hooks.onSegment?.(index, cached, seq)
        done += 1
        hooks.onProgress?.(done, total)
        continue
      }

      let text = ''
      // 段间衔接只带「上一段最后一句」：
      // 带整段原文+整段译文时，模型很容易把上一段也译一遍，这是重复输出的第二个来源。
      const prevSrc = index > 0 ? req.segments[index - 1].trim() : ''
      const prevDst = index > 0 ? (result[index - 1] ?? '').trim() : ''
      const lastSentence = (s: string): string => {
        if (!s) return ''
        const parts = s.match(/[^。！？.!?\n]+[。！？.!?]?/g) ?? [s]
        return (parts[parts.length - 1] ?? s).trim().slice(-200)
      }
      const body =
        prevSrc.trim() && !cached
          ? `【衔接】上一段最后一句：${lastSentence(prevSrc)}${
              prevDst ? `\n它的译文：${lastSentence(prevDst)}` : ''
            }\n（以上仅供衔接，不要翻译、不要复述、不要合并，只译下面分隔线以内的内容）\n\n-----\n\n${seg}`
          : seg
      let seq = Date.now()
      for (let attempt = 0; attempt < 2; attempt++) {
        // 每次尝试一个新序号：上一次失败/被停时没走完的增量，不会再落到这一段上
        seq = Date.now()
        const strict =
          attempt === 0
            ? head
            : `${head}\n严格逐句对照原文：不得增删、不得扩写、不得引入原文没有的内容。`
        try {
          text = await streamOnce(cfg, strict, body, budgetFor(seg), workerSignal, (partial) =>
            hooks.onDelta?.(index, partial, seq)
          )
          if (text && !looksOff(seg, text, req.target)) break
        } catch (err) {
          if (workerSignal.aborted || (err as { retryable?: boolean })?.retryable === false || attempt === 1) throw err
        }
      }

      if (text && !looksOff(seg, text, req.target)) rememberCache(cfg, req, seg, text)
      // 没译出来就留空，不写占位句：占位句会被当成译文存进文档、导进双语对照
      result[index] = text.trim()
      if (!result[index]) hooks.onFail?.(index)
      hooks.onSegment?.(index, result[index], seq)
      done += 1
      hooks.onProgress?.(done, total)
    }
  }

  // A failed worker must stop and drain its own siblings before its job is settled.
  // Otherwise Promise.all rejects early while other segments keep sending requests.
  const workers = Array.from({ length: Math.min(concurrency, total) }, () => worker())
  try { await Promise.all(workers) } catch (error) {
    siblings.abort('sibling-failed')
    await Promise.allSettled(workers)
    throw error
  }
  if (signal.aborted) throw new Error('已取消')
  await persistCache()
  return result
}

/** 单段（划词）翻译 */
export async function translateOne(
  cfg: LlmConfig,
  text: string,
  target: string,
  signal: AbortSignal
): Promise<string> {
  return streamOnce(
    cfg,
    `把分隔线以下的文字翻译成${target}。只输出译文本身：不要寒暄、不要解释、不要加引号、不要保留分隔线。`,
    text,
    budgetFor(text),
    signal
  )
}

// ---------- 术语自动抽取 ----------

export interface GlossarySuggestion extends GlossaryItem {
  /** 在全文里出现的次数，给用户判断值不值得固定 */
  count: number
}

/** 从模型输出里抠出 JSON 数组：容忍代码块围栏、前后废话、尾逗号 */
function extractJsonArray(raw: string): unknown[] {
  const text = raw.replace(/```(?:json)?/gi, '').trim()
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start < 0 || end <= start) return []
  const body = text.slice(start, end + 1).replace(/,\s*([\]}])/g, '$1')
  try {
    const arr = JSON.parse(body)
    return Array.isArray(arr) ? arr : []
  } catch {
    return []
  }
}

function countTerm(text: string, term: string): number {
  const t = term.trim()
  if (!t) return 0
  if (/^[\x00-\x7f]+$/.test(t)) {
    // 纯 ASCII 术语按词边界数，避免 inf 命中 inference
    const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, 'gi')
    return (text.match(re) ?? []).length
  }
  let count = 0
  let from = 0
  while (true) {
    const idx = text.indexOf(t, from)
    if (idx < 0) break
    count += 1
    from = idx + t.length
  }
  return count
}

/** 按行把长文切成大小接近的块，尽量落在段落边界；单行超长时硬切 */
function chunkText(text: string, size: number, maxChunks: number): string[] {
  if (text.length <= size) return [text]
  const lines = text.split('\n')
  const chunks: string[] = []
  let cur = ''
  const push = (piece: string): boolean => {
    chunks.push(piece)
    return chunks.length >= maxChunks
  }
  for (const line of lines) {
    if (chunks.length >= maxChunks) return chunks
    if (line.length > size) {
      if (cur.trim()) {
        if (push(cur.trim())) return chunks
        cur = ''
      }
      for (let i = 0; i < line.length; i += size) {
        if (push(line.slice(i, i + size))) return chunks
      }
      continue
    }
    if (cur.length + line.length + 1 > size && cur.trim()) {
      if (push(cur.trim())) return chunks
      cur = ''
    }
    cur += (cur ? '\n' : '') + line
  }
  if (cur.trim() && chunks.length < maxChunks) chunks.push(cur.trim())
  return chunks
}

const CHUNK_SIZE = 6000
const MAX_CHUNKS = 6
const CHUNK_CONCURRENCY = 2

/** 模型偶尔非要抽这些通用词，直接黑名单掉，省得用户逐条取消 */
const GENERIC_TERMS = new Set([
  'harness',
  'scoring',
  'score',
  'scores',
  'method',
  'methods',
  'data',
  'dataset',
  'system',
  'systems',
  'approach',
  'approaches',
  'result',
  'results',
  'task',
  'tasks',
  'model',
  'models',
  'baseline',
  'baselines',
  'paper',
  'study',
  'experiment',
  'experiments'
])

/**
 * 让模型从原文里挑术语并给标准译法。
 * 长文按 6000 字分块（最多 6 块 ≈ 36000 字）并两块并发，块之间去重合并，
 * 这样摘要之外的正文、方法、讨论部分也能覆盖到。
 */
export async function suggestGlossary(
  cfg: LlmConfig,
  text: string,
  target: string,
  existing: GlossaryItem[],
  signal: AbortSignal,
  onProgress?: (done: number, total: number) => void
): Promise<GlossarySuggestion[]> {
  const full = text.replace(/\r\n/g, '\n').trim()
  if (full.length < 40) throw new Error('原文太短，先导入或粘贴一段正文再抽取')
  const chunks = chunkText(full, CHUNK_SIZE, MAX_CHUNKS)

  const seen = new Set(existing.map((g) => g.src.trim().toLowerCase()))
  const head = [
    `你是学术翻译的术语抽取器。阅读分隔线以下的原文，挑出需要固定译法的术语，并给出${target}标准译法。`,
    '要求：',
    '- 只抽真正的术语：领域概念、方法/模型/数据集/指标名称、缩写、专有名词、反复出现的固定搭配。普通动词、形容词、虚词不要。',
    '- 只抽值得全篇统一译法的词；一次性的操作细节（某个参数名、某句流程描述）不要。',
    '- 不要抽 harness、model、method、score、data、system 这类通用词，除非它在本领域有专门含义。',
    '- 译法要通顺、符合中文习惯；拿不准的固定搭配宁可不抽，不要硬造。',
    '- 每条一个对象，格式 {"src":"原文写法","dst":"标准译法"}，只输出 JSON 数组本身，不要代码块、不要解释、不要序号。',
    '- src 保留原文里的实际写法与大小写；dst 用学界通行译法，没有通行译法就给直译。',
    '- 按重要性从高到低，最多 30 条；确实没有就输出 []。'
  ].join('\n')

  const batches: unknown[][] = new Array(chunks.length).fill([])
  const siblings = new AbortController()
  const workerSignal = AbortSignal.any([signal, siblings.signal])
  let cursor = 0
  let done = 0
  const worker = async (): Promise<void> => {
    while (!workerSignal.aborted) {
      const index = cursor++
      if (index >= chunks.length) return
      const raw = await streamOnce(cfg, head, chunks[index], 1200, workerSignal)
      batches[index] = extractJsonArray(raw)
      done += 1
      onProgress?.(done, chunks.length)
    }
  }
  const workers = Array.from({ length: Math.min(CHUNK_CONCURRENCY, chunks.length) }, () => worker())
  try { await Promise.all(workers) } catch (error) {
    siblings.abort('sibling-failed')
    await Promise.allSettled(workers)
    throw error
  }
  if (signal.aborted) throw new Error('已取消')

  const limit = chunks.length > 1 ? 40 : 30
  const out: GlossarySuggestion[] = []
  const used = new Set<string>()
  for (const arr of batches) {
    for (const row of arr) {
      const item = row as { src?: unknown; dst?: unknown }
      const src = String(item?.src ?? '').trim()
      const dst = String(item?.dst ?? '').trim()
      if (!src || !dst) continue
      if (src.length > 80 || dst.length > 80) continue
      const key = src.toLowerCase()
      if (seen.has(key) || used.has(key)) continue
      if (GENERIC_TERMS.has(key)) continue
      const count = countTerm(full, src)
      // 原文里根本查不到的字面形式没法做固定译法，直接丢掉（多半是模型改写过的说法）
      if (count === 0) continue
      used.add(key)
      out.push({ src, dst, count })
    }
  }
  // 出现次数多的排前面，用户一眼能判断哪些值得固定
  out.sort((a, b) => b.count - a.count)
  return out.slice(0, limit)
}
