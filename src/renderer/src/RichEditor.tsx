import { useEffect, useRef } from 'react'
import { htmlToMd, mdToHtml } from '../../shared/richtext'

export interface RichEditorProps {
  value: string
  onChange: (md: string) => void
  placeholder?: string
  /** 切换节时重置滚动位置；同一节流式更新时保持当前位置 */
  resetKey?: string
}

/**
 * 内容编辑器：不做 Word 那套字体/字号/加粗工具条。
 * 正文只认段落，默认首行缩进两字；引用、公式、上下标等受控标记仍可直接输入。
 */
export default function RichEditor({ value, onChange, placeholder, resetKey }: RichEditorProps): React.JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null)
  const last = useRef(value)
  const lastKey = useRef(resetKey)

  useEffect(() => {
    if (!ref.current) return
    if (value === last.current) return
    ref.current.innerHTML = mdToHtml(value)
    last.current = value
  }, [value])

  useEffect(() => {
    if (!ref.current) return
    if (resetKey === lastKey.current) return
    lastKey.current = resetKey
    ref.current.scrollTop = 0
  }, [resetKey])

  useEffect(() => {
    if (!ref.current || ref.current.innerHTML) return
    ref.current.innerHTML = mdToHtml(value)
    ref.current.scrollTop = 0
    last.current = value
  }, [value])

  const push = (): void => {
    if (!ref.current) return
    const md = htmlToMd(ref.current.innerHTML)
    if (md === last.current) return
    last.current = md
    onChange(md)
  }

  return (
    <div className="rt-wrap">
      <div
        ref={ref}
        className="rt-body pp-text"
        contentEditable
        suppressContentEditableWarning
        spellCheck={false}
        data-placeholder={placeholder ?? ''}
        onInput={push}
        onBlur={push}
        onPaste={(e) => {
          // 粘贴一律按纯文本进，避免把网页样式带进论文
          e.preventDefault()
          const text = e.clipboardData.getData('text/plain')
          document.execCommand('insertText', false, text)
          push()
        }}
      />
    </div>
  )
}
