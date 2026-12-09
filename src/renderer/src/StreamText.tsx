import { useEffect, useMemo, useRef, useState } from 'react'
import MarkupView from './MarkupView'

/**
 * 流式正文渲染：
 * 1) 已收尾的块（到最后一个空行）交给解析器，尾部半句按纯文本贴着渲染，
 *    每个 token 不再重解析整篇 Markdown；
 * 2) 再按帧把新到的字平滑吐出来，网络一阵一阵时看上去也是连续落字。
 * 生成结束后整篇一次性解析，格式完整。
 */
export default function StreamText(props: {
  text: string
  streaming?: boolean
  className?: string
  numbers?: Map<string, number>
  onCite?: (keys: string[]) => void
}): React.JSX.Element {
  const { text, streaming, className, numbers, onCite } = props
  // 中途挂载（切回正在跑的任务）时只补最近几十字，不回放整篇
  const [shown, setShown] = useState(() => (streaming ? Math.max(0, text.length - 24) : text.length))
  const target = useRef(text.length)
  target.current = text.length

  useEffect(() => {
    if (!streaming) {
      setShown(text.length)
      return
    }
    let raf = 0
    let last = performance.now()
    const step = (t: number): void => {
      const dt = Math.min(80, t - last)
      last = t
      setShown((s) => {
        const goal = target.current
        if (s >= goal) return s
        // 追差距的 10%/帧：留约 0.3s 的缓冲，端点短暂停顿时字还在往外走
        const add = Math.max(1, Math.ceil((goal - s) * 0.1 * (dt / 16.7)))
        return Math.min(goal, s + add)
      })
      raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
    // 只在开始/结束流式时起停；正文长度通过 target ref 读
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [streaming])

  const visible = shown >= text.length ? text : text.slice(0, Math.max(0, shown))
  const split = useMemo(
    () => (streaming ? splitStable(visible) : { head: text, tail: '' }),
    [visible, text, streaming]
  )
  return (
    <div className={`md stream-md${streaming ? ' live' : ''}${className ? ` ${className}` : ''}`}>
      {split.head && <MarkupView text={split.head} numbers={numbers} onCite={onCite} />}
      {split.tail && <span className="stream-tail">{split.tail}</span>}
      {streaming && !visible && <span className="stream-caret" />}
    </div>
  )
}

/** 找一个安全的切分点：最后一个空行；若代码围栏没闭合，退到围栏之前的空行 */
function splitStable(text: string): { head: string; tail: string } {
  let cut = text.lastIndexOf('\n\n')
  if (cut <= 0) return { head: '', tail: text }
  let head = text.slice(0, cut + 2)
  // 围栏未闭合时把整块代码留给尾部，避免解析成半截代码块再跳变
  const fences = (head.match(/```/g) ?? []).length
  if (fences % 2 === 1) {
    const open = head.lastIndexOf('```')
    const before = head.lastIndexOf('\n\n', Math.max(0, open - 1))
    cut = before > 0 ? before : -1
    head = cut > 0 ? text.slice(0, cut + 2) : ''
  }
  return { head, tail: text.slice(head.length) }
}
