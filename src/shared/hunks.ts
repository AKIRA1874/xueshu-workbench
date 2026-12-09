/**
 * 行级 diff 与 hunk 级回退。
 *
 * 只依赖前后两份文本，不读磁盘；界面可以逐块勾选，主进程按同一套 hunk
 * 坐标回退。大文件（> 400 万格）退回“公共前后缀 + 中间整块”，避免 DP 爆内存。
 */
export interface Hunk {
  oldStart: number
  oldLines: string[]
  newStart: number
  newLines: string[]
  /** 按行展示用：空格是上下文，- 删，+ 增 */
  lines: { kind: ' ' | '-' | '+'; text: string }[]
}

type Op = { kind: ' ' | '-' | '+'; text: string }

export function diffHunks(before: string, after: string, context = 3): Hunk[] {
  const a = String(before ?? '').split('\n')
  const b = String(after ?? '').split('\n')
  const ops = lineOps(a, b)
  const changes: number[] = []
  for (let i = 0; i < ops.length; i += 1) if (ops[i].kind !== ' ') changes.push(i)
  if (changes.length === 0) return []

  const ranges: { start: number; end: number }[] = []
  for (const idx of changes) {
    const start = Math.max(0, idx - context)
    const end = Math.min(ops.length, idx + context + 1)
    const last = ranges[ranges.length - 1]
    if (last && start <= last.end) last.end = Math.max(last.end, end)
    else ranges.push({ start, end })
  }

  const out: Hunk[] = []
  let oldCount = 0
  let newCount = 0
  let cursor = 0
  for (const range of ranges) {
    while (cursor < range.start) {
      if (ops[cursor].kind !== '+') oldCount += 1
      if (ops[cursor].kind !== '-') newCount += 1
      cursor += 1
    }
    const oldLines: string[] = []
    const newLines: string[] = []
    const lines: { kind: ' ' | '-' | '+'; text: string }[] = []
    for (let i = range.start; i < range.end; i += 1) {
      const op = ops[i]
      lines.push({ kind: op.kind, text: op.text })
      if (op.kind !== '+') oldLines.push(op.text)
      if (op.kind !== '-') newLines.push(op.text)
    }
    out.push({
      oldStart: oldLines.length ? oldCount + 1 : 0,
      oldLines,
      newStart: newLines.length ? newCount + 1 : 0,
      newLines,
      lines
    })
    for (let i = range.start; i < range.end; i += 1) {
      if (ops[i].kind !== '+') oldCount += 1
      if (ops[i].kind !== '-') newCount += 1
    }
    cursor = range.end
  }
  return out
}

/** 从 after 文本里回退选中的 hunk；未选中的块保持现状。 */
export function revertHunks(after: string, hunks: Hunk[], selected: number[]): string {
  const lines = String(after ?? '').split('\n')
  const set = new Set(selected.filter((i) => i >= 0 && i < hunks.length))
  for (let i = hunks.length - 1; i >= 0; i -= 1) {
    if (!set.has(i)) continue
    const h = hunks[i]
    const start = h.newStart > 0 ? h.newStart - 1 : 0
    const slice = lines.slice(start, start + h.newLines.length)
    if (slice.length !== h.newLines.length || slice.some((x, j) => x !== h.newLines[j])) {
      throw new Error(`第 ${i + 1} 块与当前文件不一致，拒绝回退`)
    }
    lines.splice(start, h.newLines.length, ...h.oldLines)
  }
  return lines.join('\n')
}

function lineOps(a: string[], b: string[]): Op[] {
  if (a.length === b.length && a.every((x, i) => x === b[i])) return a.map((text) => ({ kind: ' ', text }))
  if (a.length * b.length > 4_000_000) return fallbackOps(a, b)

  const n = a.length
  const m = b.length
  const w = m + 1
  const dp = new Int32Array((n + 1) * w)
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i * w + j] =
        a[i] === b[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1])
    }
  }
  const ops: Op[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: ' ', text: a[i] })
      i += 1
      j += 1
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
      ops.push({ kind: '-', text: a[i] })
      i += 1
    } else {
      ops.push({ kind: '+', text: b[j] })
      j += 1
    }
  }
  while (i < n) ops.push({ kind: '-', text: a[i++] })
  while (j < m) ops.push({ kind: '+', text: b[j++] })
  return ops
}

function fallbackOps(a: string[], b: string[]): Op[] {
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1
  let tail = 0
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail += 1
  }
  return [
    ...a.slice(0, head).map((text) => ({ kind: ' ' as const, text })),
    ...a.slice(head, a.length - tail).map((text) => ({ kind: '-' as const, text })),
    ...b.slice(head, b.length - tail).map((text) => ({ kind: '+' as const, text })),
    ...a.slice(a.length - tail).map((text) => ({ kind: ' ' as const, text }))
  ]
}
