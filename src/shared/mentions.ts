/**
 * @ 引用（v9 §6 P0-9）：输入里的 @ 触发选单，选中后插入一个 token，
 * 发送时按 token 把真实内容/路径附在消息后面。这里只做纯文本解析，取内容在渲染端做。
 */
export interface MentionRef {
  token: string
  kind: 'file' | 'snippet' | 'doc' | 'paper'
  id: string
  label: string
}

/** 光标前正在输入的 @ 词：返回它的起点与已输入片段；不在 @ 词里返回 null */
export function activeMention(text: string): { start: number; q: string } | null {
  const at = text.lastIndexOf('@')
  if (at < 0) return null
  // @ 前面必须是开头或空白，邮箱里的 @ 不算
  if (at > 0 && !/[\s（(]/.test(text[at - 1])) return null
  const q = text.slice(at + 1)
  if (/\s/.test(q)) return null
  return { start: at, q }
}

/** 用选中的引用替换掉正在输入的 @ 词，光标落在 token 后面 */
export function applyMention(text: string, start: number, label: string): string {
  const tail = text.slice(start)
  const rest = tail.slice(tail.indexOf('@') + 1).replace(/^\S*/, '')
  return `${text.slice(0, start)}@${label} ${rest.replace(/^\s+/, '')}`
}

/** 从最终文本里挑出确实被用到的引用（按 token 匹配，避免选过又删掉还附内容） */
export function usedRefs(text: string, refs: MentionRef[]): MentionRef[] {
  return refs.filter((r) => text.includes(r.token))
}

/** 去掉 token 得到干净正文（模型看到的是展开后的内容，不需要再看见 token） */
export function stripTokens(text: string, refs: MentionRef[]): string {
  return refs.reduce((t, r) => t.split(r.token).join(''), text).replace(/[ \t]{2,}/g, ' ').trim()
}
