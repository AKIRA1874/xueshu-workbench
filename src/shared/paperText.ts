/** 模型常把节标题复述一遍，去掉首行的「标题」或「4.1 标题」，避免正文里重复出现 */
export function stripEchoTitle(text: string, title: string): string {
  const t = String(text ?? '').trim()
  const name = String(title ?? '').trim()
  if (!t || !name) return t
  const lines = t.split('\n')
  const first = lines[0]
    .replace(/^#+\s*/, '')
    .replace(/^\d+(\.\d+)*[.、\s]*/, '')
    .replace(/[：:]\s*$/, '')
    .trim()
  if (first === name) {
    const rest = lines.slice(1).join('\n').trim()
    if (rest) return rest
  }
  return t
}

/**
 * 收尾只做两件事：去掉复述的节标题、去掉代码围栏与“以下是正文”。
 * **不做字数截断**：超了由 `dropRedundantTail` 做确定性去重，欠了由「补论证」处理。
 * 字符串截断会直接产出半句话，这正是之前「段落结尾断在半句」的根源。
 */
export function finalizeSectionText(text: string, title: string, _words?: number, _lang?: 'zh' | 'en'): string {
  let t = stripEchoTitle(String(text ?? ''), title)
    .replace(/^```[a-zA-Z]*\s*\n?/, '')
    .replace(/\n?```\s*$/, '')
    .trim()
  t = t
    .replace(/^(?:以下是|下面是|如下是)(?:这一节的|本节的|本节)?(?:正文|内容|草稿)[：:]\s*/, '')
    .replace(/^（?(?:以下|正文)约?\s*\d+\s*字[^）\n]*）?\s*/, '')
    .trim()
  return t
}

/**
 * 超出目标字数时唯一允许的处理：删掉「结尾且与前面高度重复」的**整段**。
 * 不重写、不改写、不截断句子；删到接近目标即停，且保留量不低于目标的 90%。
 * 找不到可删的就原样返回（dropped = 0），超出的字留给作者决定——
 * 让模型重写整节再整段替换会把人写的东西一次抹掉，还可能半句收尾。
 */
export function dropRedundantTail(text: string, targetWords: number): { text: string; dropped: number } {
  const src = String(text ?? '').trim()
  const target = Math.max(1, Math.round(Number(targetWords) || 0))
  if (!src) return { text: src, dropped: 0 }
  const paras = src.split(/\n{2,}/).filter((p) => p.trim())
  if (paras.length < 3) return { text: src, dropped: 0 }

  const size = (p: string): number => p.replace(/\s/g, '').length
  const grams = (p: string): Set<string> => {
    const s = p.replace(/[\s，。、；：！？“”‘’（）()·,.;:!?"']/g, '')
    const out = new Set<string>()
    for (let i = 0; i + 4 <= s.length; i += 1) out.add(s.slice(i, i + 4))
    return out
  }

  const kept = [...paras]
  const floor = Math.round(target * 0.9)
  const ceiling = Math.round(target * 1.1)
  let total = kept.reduce((sum, p) => sum + size(p), 0)
  let dropped = 0

  while (kept.length >= 3) {
    const last = kept[kept.length - 1]
    const lastG = grams(last)
    if (lastG.size < 6) break
    const prevG = grams(kept.slice(0, -1).join('\n'))
    let hit = 0
    for (const g of lastG) if (prevG.has(g)) hit += 1
    if (hit / lastG.size < 0.45) break
    if (total - size(last) < floor) break
    kept.pop()
    total -= size(last)
    dropped += 1
    if (total <= ceiling) break
  }

  return { text: kept.join('\n\n'), dropped }
}

/** 块写到约 80% 就提前发下一块（v9 §4.5）；没有下一块或目标未知时不发 */
export function shouldPrefetch(streamed: number, target: number, hasNext: boolean): boolean {
  if (!hasNext) return false
  const t = Math.max(1, target)
  return streamed >= t * 0.8
}

/** 单节验收（v9 §4.2）：节是唯一的字数契约，|实际 − 目标| ≤ 10% 才算过 */
export function acceptSection(actual: number, target: number): { ok: boolean; ratio: number } {
  const t = Math.max(1, Math.round(Number(target) || 0))
  const a = Math.max(0, Math.round(Number(actual) || 0))
  const ratio = a / t
  return { ok: Math.abs(a - t) <= Math.round(t * 0.1), ratio }
}

/** 块级只允许 ±15%：块是内部实现细节，不是交付单位，卡太死会写得僵 */
export function blockWithin(actual: number, target: number): boolean {
  const t = Math.max(1, target)
  return Math.abs(actual - t) <= t * 0.15
}

/**
 * 动态块目标：剩余字数 / 剩余块数，夹在 [220, 1350]。
 * 前面的块写多了，后面的块目标自然回落；写少了则回调，避免最后一块暴涨。
 */
export function blockTarget(remaining: number, blocksLeft: number, max = 1350, min = 220): number {
  const left = Math.max(1, Math.round(blocksLeft))
  const rest = Math.max(0, Math.round(remaining))
  return Math.max(min, Math.min(max, Math.round(rest / left)))
}

/**
 * 相邻段重复检测（v9 §4.4）：只看「这一段与它前面所有段落」的 4-gram 重合，
 * 超过阈值就返回它的下标（从 0 开始），交给局部改写那一段，而不是重写整节。
 */
export function duplicateParagraphs(text: string, threshold = 0.45): number[] {
  const paras = String(text ?? '')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
  const grams = (p: string): Set<string> => {
    const s = p.replace(/[\s，。、；：！？“”‘’（）()·,.;:!?"']/g, '')
    const out = new Set<string>()
    for (let i = 0; i + 4 <= s.length; i += 1) out.add(s.slice(i, i + 4))
    return out
  }
  const out: number[] = []
  for (let i = 1; i < paras.length; i += 1) {
    const cur = grams(paras[i])
    if (cur.size < 8) continue
    const prev = grams(paras.slice(0, i).join('\n'))
    let hit = 0
    for (const g of cur) if (prev.has(g)) hit += 1
    if (hit / cur.size > threshold) out.push(i)
  }
  return out
}

/** 禁用语表（v9 §4.3）：只做「完成后标红」，不在流式里剥字，也不自动改写 */
const BANNED: { re: RegExp; why: string }[] = [
  { re: /众所周知|不言而喻|无需赘述/g, why: '科普腔' },
  { re: /让我们|我们来看看|接下来我们|可以看到/g, why: '教学腔' },
  { re: /读者(们)?(可能|也许|或许|会)/g, why: '对读者说话' },
  { re: /值得注意的是|需要指出的是/g, why: '过渡废话' },
  { re: /综上所述|总而言之|总的来说/g, why: '空泛收尾' }
]

/** 逐句扫禁用语，返回命中位置与原因；渲染端标红，用户点一下再决定改不改 */
export function lintProse(text: string): { phrase: string; why: string; index: number }[] {
  const src = String(text ?? '')
  const hits: { phrase: string; why: string; index: number }[] = []
  const sentences = src.split(/(?<=[。！？!?])/)
  let offset = 0
  for (const s of sentences) {
    for (const { re, why } of BANNED) {
      re.lastIndex = 0
      const m = re.exec(s)
      if (m) hits.push({ phrase: m[0], why, index: offset + m.index })
    }
    offset += s.length
  }
  return hits
}

/**
 * 全文一致性扫描（v9 §4.4）：术语写法、引用 key、图/表编号、自称。
 * 不调模型，只出清单；每条带「第几节 + 原文片段」，点一条改一条。
 */
export function consistencyIssues(
  sections: { id: string; title: string; content: string }[],
  refKeys: string[]
): { kind: '引用' | '编号' | '自称'; sectionId: string; detail: string }[] {
  const issues: { kind: '引用' | '编号' | '自称'; sectionId: string; detail: string }[] = []
  const known = new Set(refKeys.map((k) => String(k).replace(/^@/, '')))
  let sawBenwen = ''
  let sawBenyanjiu = ''
  const figNums: number[] = []
  const tableNums: number[] = []
  for (const s of sections) {
    const text = String(s.content ?? '')
    // 引用 key：正文里出现 [@key] / 【@key】 但文献库里没有
    for (const m of text.matchAll(/\[@([^\]]+)\]/g)) {
      const key = m[1].trim()
      if (key && !known.has(key)) issues.push({ kind: '引用', sectionId: s.id, detail: `引用了不存在的文献 ${key}` })
    }
    // 图表编号：收集全文序号，找重复/跳号
    for (const m of text.matchAll(/图\s*(\d+)/g)) figNums.push(Number(m[1]))
    for (const m of text.matchAll(/表\s*(\d+)/g)) tableNums.push(Number(m[1]))
    // 自称：本文 / 本研究 混用
    if (/本文/.test(text) && !sawBenwen) sawBenwen = s.id
    if (/本研究/.test(text) && !sawBenyanjiu) sawBenyanjiu = s.id
  }
  for (const [label, nums] of [
    ['图', figNums],
    ['表', tableNums]
  ] as const) {
    const seen = new Set<number>()
    for (const n of nums) {
      if (n <= 0) continue
      if (seen.has(n)) issues.push({ kind: '编号', sectionId: '', detail: `${label} ${n} 重复出现` })
      seen.add(n)
    }
    const sorted = [...seen].sort((a, b) => a - b)
    for (let i = 1; i < sorted.length; i += 1) {
      if (sorted[i] !== sorted[i - 1] + 1) {
        issues.push({ kind: '编号', sectionId: '', detail: `${label} 编号从 ${sorted[i - 1]} 跳到 ${sorted[i]}` })
      }
    }
  }
  if (sawBenwen && sawBenyanjiu) {
    issues.push({ kind: '自称', sectionId: sawBenyanjiu, detail: '全文「本文」与「本研究」混用，统一成一种' })
  }
  return issues
}

// ---------- 续写（v11 A-03 / B-03） ----------

/** 续写时的累计缓冲：base 是续写开始那一刻固定下来的原正文，text 是之后收到的增量 */
export interface ResumeAccum {
  base: string
  text: string
}

/** 流式显示用的正文：永远是「原文 + 新增」，所以中途采样的长度不会低于原长度 */
export function resumeDisplay(acc: ResumeAccum): string {
  return `${acc.base ?? ''}${acc.text ?? ''}`
}

const SENTENCE_END = /[。！？；…」』”"'）)\]】.!?;:]$/
/** 句末标点：原文以它结尾才算一句说完了；逗号、顿号不算 */
const CLAUSE_END = /[。！？；…!?;]$/
const EDGE_PUNCT = /^[\s，,。.；;、：:！!？?」』”"'）)]+|[\s，,。.；;、：:！!？?「『“"'（(]+$/g

const squeeze = (s: string): string => s.replace(/[\s，,。.；;、：:！!？?「」『』“”‘’"'（）()]/g, '')

/** a 的结尾是不是恰好停在 hit 上（允许后面跟一两个收尾的引号或括号） */
function endsWithHit(a: string, start: number, length: number): boolean {
  const rest = a.slice(start + length)
  return rest.length <= 2 && /^[」』”"'）)\]]*$/.test(rest)
}

/** 最长公共子串：只找「a 的尾部」与「b 的头部」里最长的那一段 */
function longestCommon(a: string, b: string): { text: string; ai: number; bi: number } {
  let best = { text: '', ai: 0, bi: 0 }
  const n = b.length
  let prev = new Array<number>(n + 1).fill(0)
  let cur = new Array<number>(n + 1).fill(0)
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : 0
      if (cur[j] > best.text.length) best = { text: b.slice(j - cur[j], j), ai: i - cur[j], bi: j - cur[j] }
    }
    ;[prev, cur] = [cur, prev]
    cur.fill(0)
  }
  return best
}

/** 英文按词对齐：把命中段两端各收回到词边界（两头收掉同样的字数，两边的文字仍然相等） */
function alignToWords(hit: { text: string; ai: number; bi: number }, a: string, b: string): { text: string; ai: number; bi: number } {
  const isWordChar = (c: string | undefined): boolean => Boolean(c && /[A-Za-z0-9']/.test(c))
  let { ai, bi } = hit
  let text = hit.text
  while (text.length > 0 && (isWordChar(a[ai - 1]) || isWordChar(b[bi - 1]))) {
    ai += 1
    bi += 1
    text = text.slice(1)
  }
  while (text.length > 0 && (isWordChar(a[ai + text.length]) || isWordChar(b[bi + text.length]))) text = text.slice(0, -1)
  return { text, ai, bi }
}

/** 原文末尾那句还没写完的部分：最后一个句末标点之后的内容；原文是完整句就返回空串 */
function danglingFragment(base: string): string {
  const at = Math.max(
    base.lastIndexOf('。'),
    base.lastIndexOf('！'),
    base.lastIndexOf('？'),
    base.lastIndexOf('；'),
    base.lastIndexOf('…'),
    base.lastIndexOf('\n'),
    base.lastIndexOf('.'),
    base.lastIndexOf('!'),
    base.lastIndexOf('?'),
    base.lastIndexOf(';')
  )
  return at < 0 ? base : base.slice(at + 1)
}

/**
 * 接缝去重：续写的内容开头把原文结尾重述了一遍时，把重复的部分拿掉。
 * 只处理有把握的三种——
 * - 原文停在半句，新增内容又从这一句的开头重说起（模型「重起」）：去掉开头这段已有的部分；
 * - 新增内容以「原文的最后一句（或半句）」开头：直接从重复段之后接上；
 * - 新增内容先补完了原文的半句，又把这句从主语开始重说一遍：丢掉重说的那一段，保留补完的部分。
 * 其余情况原样返回，宁可留一句重复，也不乱删正文。
 */
export function dedupeSeam(
  base: string,
  addition: string,
  lang: 'zh' | 'en' = 'zh'
): { text: string; removed: string } {
  const minLen = lang === 'en' ? 20 : 8
  const baseText = String(base ?? '').trimEnd()
  let out = String(addition ?? '').trim()
  let removed = ''
  if (baseText && out) {
    const frag = danglingFragment(baseText)
    if (frag.length >= 2 && frag.length <= 200 && out.startsWith(frag)) {
      out = out.slice(frag.length).replace(/^\s+/, '')
      removed = frag
    }
  }
  for (let round = 0; round < 2 && out; round += 1) {
    const a = baseText.slice(-240)
    const head = out.slice(0, 240)
    if (!a) break
    let hit = longestCommon(a, head)
    if (lang === 'en') hit = alignToWords(hit, a, head)
    if (hit.text.length < minLen) break
    // 命中段常会「拖尾」到下一句的开头几个字（下一句碰巧与原文后面的句子同开头）：按句末标点收回来，只认完整的句子
    if (SENTENCE_END.test(a)) {
      const cut = Math.max(
        hit.text.lastIndexOf('。'),
        hit.text.lastIndexOf('！'),
        hit.text.lastIndexOf('？'),
        hit.text.lastIndexOf('；'),
        hit.text.lastIndexOf('.'),
        hit.text.lastIndexOf('!'),
        hit.text.lastIndexOf('?'),
        hit.text.lastIndexOf(';')
      )
      if (cut >= minLen - 1 && cut < hit.text.length - 1) hit = { text: hit.text.slice(0, cut + 1), ai: hit.ai, bi: hit.bi }
    }
    const atEnd = endsWithHit(a, hit.ai, hit.text.length)
    const rest = a.slice(hit.ai + hit.text.length)
    // 重述的必须是完整的句子（或者原文停在半句时、这半句的尾部）：
    // 只是开头几个字相仿（「本研究认为，这一结果…」）不算重述，抠掉会把新句子弄成半句
    const whole = SENTENCE_END.test(hit.text) || (atEnd && !SENTENCE_END.test(a))
    // 新增内容一上来就重述了原文「结尾附近」的一句（离结尾不超过 160 字）也算：
    // 提前发出的下一块，提示词里看到的是上一块的倒数第二句，模型重述的就是那一句
    const nearEnd = hit.bi === 0 && rest.length <= 160 && !squeeze(out.slice(hit.text.length)).startsWith(squeeze(rest))
    // 重复段必须出现在原文的结尾附近；出现在原文更早位置的只是措辞相仿，不算重述
    if (!whole || (!atEnd && !nearEnd)) break
    const pre = head.slice(0, hit.bi)
    const post = squeeze(head.slice(hit.bi + hit.text.length))
    // 「重起」：pre 把原文的半句补完了，post 开头又把 pre 说了一遍。
    // pre 末尾可能还挂着半个连词（「而」「并」），它属于重说的那一句，允许差出这两个字。
    const preCore = squeeze(pre)
    const restated =
      hit.bi > 0 &&
      preCore.length >= 4 &&
      (post.startsWith(preCore) || (preCore.length >= 5 && post.startsWith(preCore.slice(0, -1))) || post.startsWith(preCore.slice(0, -2)))
    if (hit.bi === 0) {
      out = out.slice(hit.text.length)
    } else if (restated) {
      // pre（补完的半句）在 post 开头又说了一遍：整段丢掉，从 post 接
      out = out.slice(hit.bi + hit.text.length)
    } else {
      // 新增内容里重述了原文结尾，但前后都是新内容：只抠掉中间那一段重述
      out = pre + out.slice(hit.bi + hit.text.length)
    }
    removed = hit.text
    // 原文已经是完整句：新增内容开头多出来的句末标点不要带进去（否则出现「。。」）
    if (out && CLAUSE_END.test(a) && /^[。！？；…]/.test(out)) out = out.replace(/^[。！？；…]+/, '')
  }
  // 抠掉重述段之后，开头可能剩下一个空格：别让它带进正文
  return { text: out.replace(/^\s+/, ''), removed }
}

/**
 * 续写收尾：原文 + 新增，只合并一次。原文停在半句就直接接上，不另起一段；
 * 接缝处的重述先按 dedupeSeam 去掉。
 */
export function joinResume(base: string, addition: string, lang: 'zh' | 'en' = 'zh'): string {
  const a = String(base ?? '').trimEnd()
  const cleaned = dedupeSeam(a, String(addition ?? '').trim(), lang).text
  if (!a) return cleaned
  if (!cleaned) return a
  const open = !SENTENCE_END.test(a)
  if (lang === 'en') return open ? `${a} ${cleaned}` : `${a}\n\n${cleaned}`
  return open ? `${a}${cleaned}` : `${a}\n\n${cleaned}`
}

// ---------- 核验（v11 B-04） ----------

/** 统计类陈述：百分比、系数与显著性、样本量、带量纲的数字、年份区间研究 */
const STAT_PATTERNS: RegExp[] = [
  /\d+(?:\.\d+)?\s*%/,
  /\b[pbtr]\s*[<>=≤≥]\s*-?\d+(?:\.\d+)?/i,
  /\bn\s*=\s*\d+/i,
  /\d+(?:\.\d+)?\s*(?:倍|成|万|亿|家|位|名|个样本|份|人均)/,
  /\d{4}\s*[—–\-~至到]\s*\d{4}\s*年/,
  /(?:显著|相关|回归|方差|均值|标准差)[^。！？\n]{0,24}\d+(?:\.\d+)?/
]
/** 统计片段本身：报问题时显示用它。先是能一眼认出的具体数字（百分比、系数、样本量、年份区间） */
const STAT_TOKEN = new RegExp(
  '\\d+(?:\\.\\d+)?\\s*%|\\b[pbtr]\\s*[<>=≤≥]\\s*-?\\d+(?:\\.\\d+)?|\\d{4}\\s*[—–\\-~至到]\\s*\\d{4}\\s*年|\\d+(?:\\.\\d+)?\\s*(?:倍|成|万|亿|家|位|名|个样本|份|人均)|\\bn\\s*=\\s*\\d+',
  'gi'
)
/** 兜底的统计片段：句子里离「显著 / 相关 / 回归…」不远的那个数字 */
const STAT_TOKEN_LOOSE = /(?:显著|相关|回归|方差|均值|标准差)[^。！？\n]{0,24}?\d+(?:\.\d+)?(?:\s*%|\s*(?:倍|成|万|亿|家|位|名|个样本|份|人均))?/i
/** 这些不算「需要来源的统计」：脚注、引用标记、公式、图表编号、章节号、单独的年份（年份区间的后半截不算单独的年份） */
const NOT_STAT = /\[\^[^\]]*\]|\[@[^\]]*\]|\\cite[a-zA-Z]*\{[^}]*\}|\$\$[\s\S]*?\$\$|\$[^$\n]*\$|图\s*\d+|表\s*\d+|式\s*\(?\d+(?:\.\d+)*\)?|第\s*\d+(?:\.\d+)*\s*[节章部分图]|(?<![—–\-~至到]\s{0,2})\d{4}\s*年(?!\s*[—–\-~至到])/g
/** 任何一种引用标记：作者-年份、方括号编号、引用键 */
const ANY_CITE = /\[@[^\]]+\]|\\cite[a-zA-Z]*\{[^}]*\}|\[\d+(?:[,，\-–]\d+)*\]|[（(][^()（）]{1,40}\d{4}[a-z]?[)）]/

export interface UnsourcedStat {
  /** 命中的统计片段，给界面定位用 */
  quote: string
  /** 所在的句子（原文） */
  sentence: string
  /** 片段在原文里的起始位置 */
  index: number
}

/**
 * 没有来源的统计：句子里出现了统计类数字，却没有任何引用标记。
 * 只看单句：引用标记与数字隔着一句以上，读者就对不上是哪条来源。
 * 一句里有几个数字就报几条，每条都能在原文里定位。
 */
export function unsourcedStats(text: string): UnsourcedStat[] {
  const src = String(text ?? '')
  const out: UnsourcedStat[] = []
  let offset = 0
  for (const raw of src.split(/(?<=[。！？!?])/)) {
    const lead = raw.length - raw.trimStart().length
    const sentence = raw.trim()
    const start = offset + lead
    offset += raw.length
    if (!sentence) continue
    // 不算统计的部分先抹成等长空格：位置不变，但不会再被认成数字
    const masked = sentence.replace(NOT_STAT, (m) => ' '.repeat(m.length))
    if (!STAT_PATTERNS.some((re) => re.test(masked))) continue
    if (ANY_CITE.test(sentence)) continue
    const hits = [...masked.matchAll(STAT_TOKEN)]
    // 没有能一眼认出的具体数字时，才把「离 显著/相关/回归 不远的那个数字」圈出来
    const found = hits.length ? hits : [...masked.matchAll(new RegExp(STAT_TOKEN_LOOSE.source, 'gi'))]
    for (const hit of found) {
      out.push({
        quote: hit[0].trim().slice(0, 40),
        sentence: sentence.slice(0, 90),
        index: start + hit.index + (hit[0].length - hit[0].trimStart().length)
      })
    }
  }
  return out
}

export interface IntraRepeat {
  /** 重复出现的片段 */
  quote: string
  /** 第几段（从 1 开始） */
  paragraph: number
}

/**
 * 段内重复：同一段里隔了一段文字之后，又出现一模一样的长片段（中文 10 个字以上，英文 28 个字符以上）。
 * 相邻段之间的重复由 duplicateParagraphs 负责；这里抓的是「半句话在同一段里说了两遍」。
 */
export function intraParagraphRepeats(text: string, lang: 'zh' | 'en' = 'zh'): IntraRepeat[] {
  const minLength = lang === 'en' ? 28 : 10
  const paras = String(text ?? '')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
  const out: IntraRepeat[] = []
  paras.forEach((para, pi) => {
    const s = squeeze(para)
    const seen = new Map<string, number>()
    let found = ''
    for (let i = 0; i + minLength <= s.length; i += 1) {
      const key = s.slice(i, i + minLength)
      const prev = seen.get(key)
      // 必须与上一次出现首尾相接或隔开：完全重叠只是同一个位置
      if (prev !== undefined && prev < i) {
        // 尽量向两头延长，报出完整的一句
        let a = prev
        let b = i
        let len = minLength
        while (a > 0 && b > prev + 0 && b - 1 >= prev + minLength && s[a - 1] === s[b - 1]) {
          a -= 1
          b -= 1
          len += 1
        }
        while (b + len < s.length && s[a + len] === s[b + len]) len += 1
        if (len > found.length) found = s.slice(a, a + len)
        i = b + len - 1
      }
      if (prev === undefined) seen.set(key, i)
    }
    if (found) out.push({ quote: found.slice(0, 60), paragraph: pi + 1 })
  })
  return out
}

// ---------- 数字溯源（v11 B-05） ----------

/** 正文里的数字：整数、小数、百分比，可带常见量词 */
const NUMBER_VALUE = '[+-]?(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?(?:[eE][+-]?\\d+)?'
const NUMBER_TOKEN = new RegExp(`(?<![\\d.])${NUMBER_VALUE}(?:\\s*[%％]|\\s*(?:[万亿](?:美元|元|家|名|户|人|个|次|项|吨)?|倍|成|家|位|名|户|人|个|种|次|篇|项|条|年|天|周|小时|分钟|米|公里|千米|千克|吨|美元|元))?`, 'g')

export interface NumberLink {
  /** 正文里的写法，如「0.14 个」 */
  quote: string
  /** 数字本身，如 0.14 */
  value: string
  /** 在正文里的起始位置 */
  index: number
  /** 所在的句子 */
  sentence: string
  /** 仅当同写法候选唯一时给出；数值相同仍需要作者核对上下文 */
  source?: number
  /** 数值、正负号与单位一致的候选资料；多条时不擅自选择第一条 */
  candidates: number[]
}

const squeezeSpace = (s: string): string => s.replace(/\s+/g, '')

/** 某个位置落在哪一句里 */
function sentenceAround(text: string, index: number): string {
  let start = 0
  for (let i = index - 1; i >= 0; i -= 1) {
    if ('。！？!?\n'.includes(text[i])) {
      start = i + 1
      break
    }
  }
  let end = text.length
  for (let i = index; i < text.length; i += 1) {
    if ('。！？!?\n'.includes(text[i])) {
      end = i + 1
      break
    }
  }
  return text.slice(start, end).trim().slice(0, 90)
}

/**
 * 按完整数字、正负号和单位列出候选资料，不把同值当成语义证据。
 * 引用标记、公式、图表编号、章节号里的数字不算正文数字。多来源不自动取首条。
 */
export function linkNumbersToSources(text: string, sources: { text: string }[]): NumberLink[] {
  const src = String(text ?? '')
  if (!src.trim()) return []
  const tokensOf = (value: string): Set<string> => new Set(
    [...value.replace(NOT_STAT, (m) => ' '.repeat(m.length)).matchAll(NUMBER_TOKEN)]
      .map((m) => squeezeSpace(m[0]))
  )
  const hay = sources.map((s) => tokensOf(String(s?.text ?? '')))
  // 不算正文数字的部分先抹成等长空格：位置不变
  const masked = src.replace(NOT_STAT, (m) => ' '.repeat(m.length))
  const out: NumberLink[] = []
  for (const m of masked.matchAll(NUMBER_TOKEN)) {
    const quote = m[0]
    const q = squeezeSpace(quote)
    const value = q.match(new RegExp(`^${NUMBER_VALUE}`))?.[0] ?? q
    const candidates = hay.flatMap((tokens, index) => tokens.has(q) ? [index] : [])
    out.push({
      quote: quote.trim(), value, index: m.index, sentence: sentenceAround(src, m.index),
      source: candidates.length === 1 ? candidates[0] : undefined, candidates
    })
  }
  return out
}
