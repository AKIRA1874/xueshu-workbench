/** Human review is separate from diagnostic redaction. These strings are the pending arguments, not a post-write result. */
export interface PreviewLine { sign: '-' | '+' | ' ' | '='; text: string }
export interface PreviewBlock { label: string; sign: PreviewLine['sign']; text: string; binary?: boolean }
export interface ConfirmPreview {
  summary: string
  lines: PreviewLine[]
  hasPreview: boolean
  truncated?: boolean
  blocks?: PreviewBlock[]
}
const str = (v: unknown): string => typeof v === 'string' ? v : ''
const ownString = (a: Record<string, unknown>, keys: string[]) => keys.find((key) => Object.hasOwn(a, key) && typeof a[key] === 'string')
const binary = (text: string, a: Record<string, unknown>) => text.includes('\0') || ['base64', 'binary'].includes(str(a.encoding).toLowerCase())

export function describeChange(name: string, args: Record<string, unknown> | undefined): ConfirmPreview {
  const a = args ?? {}
  const target = str(a.path) || str(a.file) || str(a.file_path) || str(a.dir) || str(a.target)
  const blocks: PreviewBlock[] = []
  let summary = ''
  const command = ownString(a, ['command', 'cmd'])
  const from = ownString(a, ['old_string', 'find', 'from', 'old'])
  const to = ownString(a, ['new_string', 'replace', 'to', 'new'])
  const content = ownString(a, ['content', 'text', 'body'])
  if (name === 'move_file') {
    summary = '准备移动/重命名文件（路径，不是文本差异）：'
    blocks.push({ label: '源路径', sign: '=', text: str(a.source) || str(a.from) }, { label: '目标路径', sign: '=', text: str(a.target) || str(a.to) })
  } else if (command) {
    summary = `准备执行命令${target ? `（工作目录 ${target}）` : ''}：`
    blocks.push({ label: '命令', sign: '=', text: str(a[command]) })
  } else if (from || to) {
    summary = `准备改写 ${target || '文件'}：红行删掉，绿行写入`
    if (from) blocks.push({ label: '待删除内容', sign: '-', text: str(a[from]), binary: binary(str(a[from]), a) })
    if (to) blocks.push({ label: '待写入内容', sign: '+', text: str(a[to]), binary: binary(str(a[to]), a) })
  } else if (content) {
    const text = str(a[content])
    summary = `准备写入 ${target || '文件'}（${text ? text.split('\n').length : 0} 行${text ? '' : '，空内容会清空文件'}）：`
    blocks.push({ label: '待写入内容', sign: '+', text, binary: binary(text, a) })
  } else if (target && Object.keys(a).length) {
    summary = `准备对 ${target} 执行 ${name || '操作'}：`
    blocks.push({ label: '待提交参数', sign: ' ', text: JSON.stringify(a, null, 2) })
  }
  if (!blocks.length) return { summary: '', lines: [], hasPreview: false }
  const lines: PreviewLine[] = []
  let truncated = false
  for (const block of blocks) {
    if (block.binary) { lines.push({ sign: ' ', text: `${block.label}：二进制/编码数据（${block.text.length} 字符），不显示伪造文本差异；请核对完整待提交参数。` }); continue }
    const source = block.text.split('\n')
    const limit = content ? 16 : 20
    const kept = source.slice(0, limit).join('\n')
    const cut = source.length > limit || kept.length > 1400
    const text = kept.slice(0, 1400)
    text.split('\n').forEach((value) => lines.push({ sign: block.sign, text: value || (block.text === '' ? '（空内容）' : '') }))
    if (cut) truncated = true
  }
  if (truncated) lines.push({ sign: ' ', text: '…（预览已截断；批准前可展开并分页查看完整待提交内容）' })
  return { summary, lines, hasPreview: true, truncated, blocks }
}

export const CONFIRM_PAGE_CHARS = 12_000
/** Fixed character pages also bound very long single lines. No hidden tail is lost. */
export function confirmPreviewPage(text: string, index: number, pageChars = CONFIRM_PAGE_CHARS): { text: string; page: number; pages: number } {
  const size = Number.isSafeInteger(pageChars) && pageChars > 0 ? Math.min(pageChars, CONFIRM_PAGE_CHARS) : CONFIRM_PAGE_CHARS
  const pages = Math.max(1, Math.ceil(text.length / size))
  const page = Math.max(0, Math.min(Number.isFinite(index) ? Math.floor(index) : 0, pages - 1))
  return { text: text.slice(page * size, (page + 1) * size), page, pages }
}
