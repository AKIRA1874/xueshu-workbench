/**
 * 分段规则（主进程与渲染进程共用一份，保证「导入时切几段」和「打开时切几段」完全一致）：
 * 1) 空行分段（一个块内的硬换行属于同一段）
 * 2) 块内续行：中文直接接上，英文补一个空格
 * 3) 单段超过 1200 字，按句号二次切
 */
export function splitSegments(text: string): string[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const blocks: string[] = []
  let cur = ''
  const flush = (): void => {
    const t = cur.trim()
    if (t) blocks.push(t)
    cur = ''
  }
  for (const line of lines) {
    const t = line.trim()
    if (!t) {
      flush()
      continue
    }
    if (!cur) {
      cur = t
      continue
    }
    // 同一段里的硬换行：英文补空格，中文直接接上
    const needSpace = /[A-Za-z0-9,;:.!?]$/.test(cur) && /^[A-Za-z0-9(]/.test(t)
    cur = `${cur}${needSpace ? ' ' : ''}${t}`
  }
  flush()

  const out: string[] = []
  for (const p of blocks) {
    if (p.length <= 1200) {
      out.push(p)
      continue
    }
    const sentences = p.match(/[^。！？.!?]+[。！？.!?]?/g) ?? [p]
    let buf = ''
    for (const s of sentences) {
      if (buf && (buf + s).length > 1200) {
        out.push(buf.trim())
        buf = ''
      }
      buf += s
    }
    if (buf.trim()) out.push(buf.trim())
  }
  return out
}

/**
 * 旧译文的 out 按当前切分补齐（v9 §5 第 9 条）：
 * 缺的段补空串（= 未译），多的尾巴原样保留（删掉等于丢用户已经译完的字）。
 * 不改入参，返回新数组。
 */
export function alignOut(out: string[], text: string): string[] {
  const next = out.map((s) => String(s ?? ''))
  const count = splitSegments(text).length
  for (let i = next.length; i < count; i += 1) next.push('')
  return next
}
