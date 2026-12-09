import type { ReactNode } from 'react'

/**
 * 工具栏的唯一主操作（v11 B-06）。任意时刻只有一个，随这一节的状态变：
 * 正在写 → 停止；有断点 → 继续；空节 → 生成本节；没写到契约下限 → 续写；够了 → 润色本节。
 * 其余操作（重写、写全篇、翻译、设定）都在「更多 ▾」里。
 */
export type ToolbarAction = 'running' | 'resume' | 'generate' | 'continue' | 'polish'

export const TOOLBAR_LABEL: Record<ToolbarAction, string> = {
  running: '停止',
  resume: '继续',
  generate: '生成本节',
  continue: '续写',
  polish: '润色本节'
}

export function toolbarAction(input: {
  running: boolean
  /** 上次停止时留下的断点就在这一节 */
  hasResume: boolean
  empty: boolean
  /** 现有字数低于契约下限 */
  underTarget: boolean
}): ToolbarAction {
  if (input.running) return 'running'
  if (input.hasResume) return 'resume'
  if (input.empty) return 'generate'
  if (input.underTarget) return 'continue'
  return 'polish'
}

export interface PaperSelectionActionsProps {
  onTranslate: () => void
  onPolish: () => void
  onSave: () => void
  onFormat?: (kind: SelectionFormatAction) => void
}

export type SelectionFormatAction = 'bold' | 'italic' | 'sup' | 'sub' | 'cite' | 'math'

interface InlineFormatSpan {
  start: number
  end: number
}

interface MarkdownVisibleMap {
  text: string
  starts: number[]
  ends: number[]
  formats: InlineFormatSpan[]
}

/** Mirror the text nodes produced by mdToHtml while retaining source offsets. */
function markdownVisibleMap(source: string): MarkdownVisibleMap {
  const visible: string[] = []
  const starts: number[] = []
  const ends: number[] = []
  const formats: InlineFormatSpan[] = []
  let lineOffset = 0

  for (const rawLine of source.split('\n')) {
    const line = rawLine.replace(/\r$/, '').trimEnd()
    if (!line.trim()) {
      lineOffset += rawLine.length + 1
      continue
    }
    if (/^\s*!\[([^\]]*)\]\(([^)]+)\)\s*$/.test(line)) {
      lineOffset += rawLine.length + 1
      continue
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/)
    const unordered = line.match(/^\s*[-*+]\s+(.*)$/)
    const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/)
    const quote = line.match(/^\s*>\s?(.*)$/)
    const content = heading?.[2] ?? unordered?.[1] ?? ordered?.[1] ?? quote?.[1] ?? line
    const prefixLength = line.length - content.length
    const base = lineOffset + prefixLength
    const closing = new Map<number, number>()

    for (let i = 0; i < content.length;) {
      const closeLength = closing.get(i)
      if (closeLength) {
        i += closeLength
        continue
      }

      const image = content.slice(i).match(/^!\[([^\]]*)\]\(([^)]+)\)/)
      if (image) {
        i += image[0].length
        continue
      }

      let marker = ''
      if (content.startsWith('**', i)) marker = '**'
      else if (content[i] === '*' || content[i] === '`' || content[i] === '^' || content[i] === '~') marker = content[i]

      if (marker) {
        const closeAt = content.indexOf(marker, i + marker.length)
        const inside = closeAt > i + marker.length ? content.slice(i + marker.length, closeAt) : ''
        const adjacentStars = marker === '*' && (content[i - 1] === '*' || content[i + 1] === '*' || content[closeAt - 1] === '*' || content[closeAt + 1] === '*')
        const malformedStrong = marker === '**' && closeAt >= 0 && inside.includes('*')
        if (malformedStrong) {
          lineOffset += rawLine.length + 1
          return { text: '', starts: [], ends: [], formats: [] }
        }
        if (closeAt > i + marker.length && !adjacentStars) {
          const openEnd = base + i + marker.length
          const closeStart = base + closeAt
          formats.push({ start: openEnd, end: closeStart })
          closing.set(closeAt, marker.length)
          i += marker.length
          continue
        }
        if (marker === '**') {
          // Unpaired double stars are visible literally; don't reinterpret one half as italic.
          visible.push('*', '*')
          starts.push(base + i, base + i + 1)
          ends.push(base + i + 1, base + i + 2)
          i += 2
          continue
        }
      }

      visible.push(content[i])
      starts.push(base + i)
      ends.push(base + i + 1)
      i += 1
    }
    lineOffset += rawLine.length + 1
  }

  return { text: visible.join(''), starts, ends, formats }
}

/**
 * Map the selected rich-editor text back to Markdown source offsets. When the DOM
 * supplies a visible-text offset, it disambiguates repeated phrases; without one,
 * repeated matches are rejected. A selection crossing only one side of a format
 * span is rejected so replacement cannot leave a dangling Markdown delimiter.
 */
export function paperSelectionRange(
  markdown: string,
  selectedText: string,
  visibleStartOffset?: number,
  renderedText?: string
): [number, number] | null {
  const selected = String(selectedText ?? '').replace(/[\r\n]/g, '')
  if (!selected) return null

  const map = markdownVisibleMap(String(markdown ?? ''))
  if (renderedText !== undefined && map.text !== String(renderedText).replace(/[\r\n]/g, '')) return null
  const matches: number[] = []
  if (visibleStartOffset !== undefined) {
    if (!Number.isInteger(visibleStartOffset) || visibleStartOffset < 0 || map.text.slice(visibleStartOffset, visibleStartOffset + selected.length) !== selected) {
      return null
    }
    matches.push(visibleStartOffset)
  } else {
    for (let at = map.text.indexOf(selected); at >= 0; at = map.text.indexOf(selected, at + 1)) matches.push(at)
    if (matches.length !== 1) return null
  }

  const at = matches[0]
  const start = map.starts[at]
  const end = map.ends[at + selected.length - 1]
  if (start === undefined || end === undefined) return null
  const contextAt = (offset: number): InlineFormatSpan[] => map.formats.filter((span) => offset >= span.start && offset <= span.end)
  const startContext = contextAt(start)
  const endContext = contextAt(end)
  if (startContext.length !== endContext.length || startContext.some((span, index) => span !== endContext[index])) return null
  return [start, end]
}

/** Selection-local actions shared by the rich editor and plain-text editor. */
export function PaperSelectionActions({ onTranslate, onPolish, onSave, onFormat }: PaperSelectionActionsProps): React.JSX.Element {
  return (
    <div className="pp-selbar" aria-label="选中文字操作" onMouseDown={(event) => event.preventDefault()}>
      {onFormat && (
        <>
          <button onClick={() => onFormat('bold')}><b>B</b></button>
          <button onClick={() => onFormat('italic')}><i>I</i></button>
          <button onClick={() => onFormat('sup')}>X²</button>
          <button onClick={() => onFormat('sub')}>X₂</button>
          <button onClick={() => onFormat('cite')}>引用</button>
          <button onClick={() => onFormat('math')}>公式</button>
          <span className="pp-selbar-sep" />
        </>
      )}
      <button onClick={onTranslate}>翻译这段</button>
      <button onClick={onPolish} title="只改选中段落，保留引用与数字">AI 润色</button>
      <button className="pp-sn-save" onClick={onSave} title="把选中的文字存进课题素材，之后可在任何论文里引用">存素材</button>
    </div>
  )
}

export interface PaperToolbarProps {
  action: ToolbarAction
  stage: string
  /** 「更多 ▾」里的操作是否可用（正在写、写全篇进行中时关掉） */
  locked?: boolean
  moreOpen: boolean
  onToggleMore: () => void
  onPrimary: () => void
  onStop: () => void
  /** 这一节有正文才给「重写本节」；空节的主操作本身就是「生成本节」 */
  canRewrite?: boolean
  onRewrite: () => void
  onWriteAll: () => void
  allProgress?: { done: number; total: number } | null
  /** 正在翻译时「翻译」先不可点 */
  translateLocked?: boolean
  onTranslate: () => void
  /** 传入才显示「撤销润色」 */
  onUndoPolish?: () => void
  briefOn: boolean
  onToggleBrief: () => void
  instrOn: boolean
  onToggleInstr: () => void
  /** 主操作右边还要放的常用小件（模型、插入） */
  tools?: ReactNode
  /** 右侧：字数与契约 */
  children?: ReactNode
}

const TOOLBAR_HINT: Record<ToolbarAction, string> = {
  running: '',
  resume: '上次停在半截，从断点接着写；已写的部分原样保留',
  generate: '按本节契约写这一节',
  continue: '现有字数没到契约下限，接着往下写；已写的部分原样保留',
  polish: '只改这一节的文字：引用、数字、术语原样保留'
}

export default function PaperToolbar(props: PaperToolbarProps): React.JSX.Element {
  const { action, stage, locked = false, moreOpen, allProgress, canRewrite = true } = props
  const running = action === 'running'
  return (
    <div className="pp-tools">
      <div className="pp-tools-left">
        <span
          className="pp-stage"
          style={{ fontSize: 12, opacity: 0.65, marginRight: 6 }}
          title="五阶段流水线：起稿 → 大纲 → 写作 → 拼装 → 润色（只显示当前位置，不是五个按钮）"
        >
          {stage}
        </span>
        {running ? (
          <button className="pp-btn primary stop" onClick={props.onStop} title="停下这一次写作；已经写出来的字会保留，并留下断点">
            {TOOLBAR_LABEL.running}
          </button>
        ) : (
          <button className="pp-btn primary" onClick={props.onPrimary} title={TOOLBAR_HINT[action]}>
            {TOOLBAR_LABEL[action]}
          </button>
        )}
        <div className="pp-more">
          <button className={`pp-btn ${moreOpen ? 'on' : ''}`} disabled={locked} onClick={props.onToggleMore}>
            更多 ▾
          </button>
          {moreOpen && (
            <>
              <div className="pp-tr-mask" onClick={props.onToggleMore} />
              <div className="pp-more-menu">
                {canRewrite && (
                  <button className="pp-tr-act" onClick={props.onRewrite}>
                    重写本节
                    <span>原稿保留，写完可对照、可恢复</span>
                  </button>
                )}
                <button className="pp-tr-act" onClick={props.onWriteAll}>
                  {allProgress ? `写全篇 ${allProgress.done}/${allProgress.total}` : '写全篇'}
                  <span>把还没有正文的小节按顺序写完，已有正文的节不覆盖</span>
                </button>
                <button className="pp-tr-act" disabled={props.translateLocked} onClick={props.onTranslate}>
                  翻译
                  <span>本节 / 摘要 / 全文，保留公式与引用</span>
                </button>
                <div className="pp-more-sep" />
                <button className={`pp-tr-act ${props.briefOn ? 'on' : ''}`} onClick={props.onToggleBrief}>
                  本节设定
                  <span>论点、必须覆盖、必引、读者与语气</span>
                </button>
                <button className={`pp-tr-act ${props.instrOn ? 'on' : ''}`} onClick={props.onToggleInstr}>
                  补充要求
                  <span>只影响下一次生成</span>
                </button>
              </div>
            </>
          )}
        </div>
        {props.onUndoPolish && (
          <button className="pp-btn" title="恢复润色前的这一节" onClick={props.onUndoPolish}>
            撤销润色
          </button>
        )}
        {props.tools}
      </div>
      <div className="pp-tools-right">{props.children}</div>
    </div>
  )
}
