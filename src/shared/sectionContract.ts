/**
 * SectionContract：一节的写作契约。
 *
 * 目标字数、允许区间、段落预算、brief（论点/必须覆盖/禁止/必引/读者）、
 * 验收结果都固定在这一节上。生成器读契约，界面只投影契约，不再自己算。
 */
export interface SectionBrief {
  thesis?: string
  mustCover?: string[]
  avoid?: string[]
  requiredRefs?: string[]
  reader?: string
  tone?: string
}

export interface SectionAcceptance {
  target: number
  actual: number
  ok: boolean
  ratio: number
  checkedAt: number
  issues: string[]
}

export interface SectionContract {
  targetChars: number
  minChars: number
  maxChars: number
  brief?: SectionBrief
  requiredRefs?: string[]
  acceptance?: SectionAcceptance
}

export interface BudgetBlock {
  index: number
  target: number
  max: number
  hardMaxTokens: number
}

export interface SectionBudget {
  target: number
  min: number
  max: number
  blocks: BudgetBlock[]
}

export const DEFAULT_SECTION_CHARS = 600

export function normalizeSectionContract(input?: Partial<SectionContract> | null): SectionContract {
  const raw = Math.round(Number(input?.targetChars) || DEFAULT_SECTION_CHARS)
  const targetChars = Math.max(100, Math.min(20000, raw))
  const brief = normalizeBrief(input?.brief)
  const requiredRefs = unique(input?.requiredRefs ?? brief?.requiredRefs ?? [])
  return {
    targetChars,
    minChars: Math.round(targetChars * 0.9),
    maxChars: Math.round(targetChars * 1.1),
    ...(brief ? { brief } : {}),
    ...(requiredRefs.length ? { requiredRefs } : {}),
    ...(input?.acceptance
      ? {
          acceptance: {
            target: Math.round(Number(input.acceptance.target) || targetChars),
            actual: Math.max(0, Number(input.acceptance.actual) || 0),
            ok: Boolean(input.acceptance.ok),
            ratio: Number(input.acceptance.ratio) || 0,
            checkedAt: Number(input.acceptance.checkedAt) || Date.now(),
            issues: Array.isArray(input.acceptance.issues) ? input.acceptance.issues.map(String) : []
          }
        }
      : {})
  }
}

export function normalizeBrief(input?: Partial<SectionBrief> | null): SectionBrief | undefined {
  if (!input) return undefined
  const thesis = String(input.thesis ?? '').trim().slice(0, 300)
  const mustCover = unique(input.mustCover ?? []).slice(0, 12)
  const avoid = unique(input.avoid ?? []).slice(0, 12)
  const requiredRefs = unique(input.requiredRefs ?? []).slice(0, 20)
  const reader = String(input.reader ?? '').trim().slice(0, 40)
  const tone = String(input.tone ?? '').trim().slice(0, 40)
  if (!thesis && !mustCover.length && !avoid.length && !requiredRefs.length && !reader && !tone) return undefined
  return {
    ...(thesis ? { thesis } : {}),
    ...(mustCover.length ? { mustCover } : {}),
    ...(avoid.length ? { avoid } : {}),
    ...(requiredRefs.length ? { requiredRefs } : {}),
    ...(reader ? { reader } : {}),
    ...(tone ? { tone } : {})
  }
}

/**
 * 预算编译器：先定节级 ±10%，再按目标把预算切成 2–6 块；块和严格等于目标。
 * 长节不是“一块写到 1200 再压缩”，而是从第一块起就按目标分。
 */
export function compileSectionBudget(target: number, lang: 'zh' | 'en' = 'zh'): SectionBudget {
  const total = Math.max(100, Math.min(20000, Math.round(Number(target) || DEFAULT_SECTION_CHARS)))
  const min = Math.round(total * 0.9)
  const max = Math.round(total * 1.1)
  const wants = lang === 'en' ? 260 : 220
  const count = Math.max(2, Math.min(6, Math.round(total / wants)))
  const base = Math.floor(total / count)
  const remainder = total - base * count
  const blocks: BudgetBlock[] = []
  for (let i = 0; i < count; i += 1) {
    const targetBlock = base + (i < remainder ? 1 : 0)
    const hardMaxTokens = Math.max(120, Math.round(targetBlock * (lang === 'en' ? 1.55 : 1.35) + 60))
    blocks.push({
      index: i + 1,
      target: targetBlock,
      max: Math.round(targetBlock * 1.12),
      hardMaxTokens
    })
  }
  return { target: total, min, max, blocks }
}

/** 生成后验收：字数、完整句、必引、术语。只报问题，不改正文。 */
export function validateSectionOutput(
  text: string,
  contract: SectionContract,
  opts?: { glossary?: { src: string; dst: string }[]; lang?: 'zh' | 'en' }
): SectionAcceptance {
  const actual = plainCount(text)
  const target = contract.targetChars
  const issues: string[] = []
  if (actual < contract.minChars) issues.push(`字数偏少：${actual} < ${contract.minChars}`)
  if (actual > contract.maxChars) issues.push(`字数偏多：${actual} > ${contract.maxChars}`)
  const trimmed = String(text ?? '').trim()
  if (trimmed && !/[。！？；…：」』”"'）)\]】.!?;:]\s*$/.test(trimmed)) issues.push('结尾不是完整句')
  for (const key of contract.requiredRefs ?? []) {
    if (key && !trimmed.includes(`[@${key}]`)) issues.push(`缺少必引：${key}`)
  }
  for (const g of opts?.glossary ?? []) {
    if (!g.src || !g.dst) continue
    if (trimmed.includes(g.src) && !trimmed.includes(g.dst)) issues.push(`术语未按译名：${g.src} → ${g.dst}`)
  }
  return {
    target,
    actual,
    ok: issues.length === 0,
    ratio: target > 0 ? actual / target : 1,
    checkedAt: Date.now(),
    issues
  }
}

function plainCount(text: string): number {
  return String(text ?? '')
    .replace(/\[@[^\]]+\]/g, '')
    .replace(/[#*_^~>`|]/g, '')
    .replace(/\s+/g, '').length
}

function unique(list: string[]): string[] {
  return [...new Set((Array.isArray(list) ? list : []).map((x) => String(x).trim()).filter(Boolean))]
}
