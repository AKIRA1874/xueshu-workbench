/**
 * 待办清单（6-12）：纯逻辑放在 shared，工具和界面共用同一套规整规则。
 */
export interface TodoItem {
  text: string
  done: boolean
}

export function normalizeTodos(raw: unknown, max = 20): TodoItem[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((i) => {
      const o = (i ?? {}) as { text?: unknown; done?: unknown }
      return { text: String(o.text ?? '').trim(), done: Boolean(o.done) }
    })
    .filter((i) => i.text.length > 0)
    .slice(0, max)
}

/** 给模型/界面看的紧凑文本：`[x] 已完成` / `[ ] 待办` + 完成计数 */
export function todoSummary(items: TodoItem[]): { total: number; done: number; text: string } {
  const done = items.filter((i) => i.done).length
  return {
    total: items.length,
    done,
    text: `待办已更新：${done}/${items.length} 完成\n${items.map((i) => `${i.done ? '[x]' : '[ ]'} ${i.text}`).join('\n')}`
  }
}
