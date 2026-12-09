/**
 * 章节自动编号（S11 修）：学位论文 / 期刊普遍要求 1 / 2 / 3 与 3.1 / 3.1.1，
 * 而正文里不该把序号写死进标题文本（改顺序、插节都会错），所以统一在「显示与导出」
 * 时按层级实时算出来。摘要、关键词、参考文献、致谢这类不参与编号。
 */
export type NumSection = { id: string; title: string; level: number }

/** 不编号的固定章节：中英混排都能认 */
const SPECIAL =
  /^(摘\s*要|abstract|关键词|关键字|key\s*words?|参考文献|references?|bibliography|致谢|acknowledge?ments?|目录|contents|附录\s*[a-z0-9一二三四五六七八九十]?|appendix)/i

export function isSpecialSection(title: string): boolean {
  return SPECIAL.test(String(title ?? '').trim())
}

/**
 * 返回 id → 序号（"3"、"3.2"、"3.2.1"）。
 * 层级跳跃时按父级已出现的最大号兜底，不会出现 "0.1" 这种。
 */
export function sectionNumbers(sections: NumSection[]): Map<string, string> {
  const out = new Map<string, string>()
  const n = [0, 0, 0]
  for (const s of sections) {
    const level = Math.min(3, Math.max(1, Number(s.level) || 1))
    if (isSpecialSection(s.title)) {
      out.set(s.id, '')
      continue
    }
    n[level - 1] += 1
    for (let i = level; i < 3; i += 1) n[i] = 0
    // 上层还没出现过（比如直接从二级标题开始），只显示本级号
    const parts: number[] = []
    for (let i = 0; i < level; i += 1) {
      if (i > 0 && n[i - 1] === 0) break
      parts.push(n[i])
    }
    out.set(s.id, parts.filter((v) => v > 0).join('.'))
  }
  return out
}

/** 给标题加序号前缀（编号关闭或特殊章节时原样返回） */
export function labelOf(num: string | undefined, title: string): string {
  return num ? `${num} ${title}` : title
}
