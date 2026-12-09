/**
 * 改文件后给一段可读 diff（6-15）：按行取公共前后缀，只显示中间变化段。
 * 目的是让人一眼看出“改了哪几行”，不是严格 unified diff。
 */
export interface DiffLine {
  sign: '-' | '+' | ' '
  text: string
}
export interface DiffResult {
  lines: DiffLine[]
  added: number
  removed: number
  truncated: boolean
  changed: boolean
}

export function blockDiff(before: string, after: string, maxLines = 40): DiffResult {
  const a = String(before ?? '').split('\n')
  const b = String(after ?? '').split('\n')
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++

  const removed = a.slice(head, a.length - tail)
  const added = b.slice(head, b.length - tail)
  if (removed.length === 0 && added.length === 0) {
    return { lines: [], added: 0, removed: 0, truncated: false, changed: false }
  }

  // 前后各留 1 行上下文，便于定位
  const ctxBefore = head > 0 ? [a[head - 1]] : []
  const ctxAfter = tail > 0 ? [a[a.length - tail]] : []
  const budget = Math.max(6, maxLines)
  const room = Math.max(0, budget - ctxBefore.length - ctxAfter.length)
  const remShown = removed.slice(0, Math.ceil(room / 2))
  const addShown = added.slice(0, Math.floor(room / 2))
  const truncated = remShown.length < removed.length || addShown.length < added.length

  const lines: DiffLine[] = [
    ...ctxBefore.map((text) => ({ sign: ' ' as const, text })),
    ...remShown.map((text) => ({ sign: '-' as const, text })),
    ...addShown.map((text) => ({ sign: '+' as const, text })),
    ...(truncated ? [{ sign: ' ' as const, text: `…（差异过长，只显示前 ${budget} 行；完整内容请 read_file）` }] : []),
    ...ctxAfter.map((text) => ({ sign: ' ' as const, text }))
  ]
  return { lines, added: added.length, removed: removed.length, truncated, changed: true }
}

/** 给工具结果拼一段纯文本 diff（限制行数，避免把工具输出撑爆） */
export function diffBlockText(before: string, after: string, maxLines = 24): string {
  const d = blockDiff(before, after, maxLines)
  if (!d.changed) return ''
  const body = d.lines
    .map((l) => `${l.sign === ' ' ? '  ' : l.sign} ${l.text}`)
    .join('\n')
  return `\n\n改动预览（- 删 / + 增）：\n${body}`
}
