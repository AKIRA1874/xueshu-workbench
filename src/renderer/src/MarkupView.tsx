import { Fragment, useMemo } from 'react'
import { parseBlocks, type Block, type Inline } from '../../shared/markup'

export interface MarkupProps {
  text: string
  /** 引用 key → 序号；不传就显示 [@key] */
  numbers?: Map<string, number>
  /** 点引用角标：跳到文献表 */
  onCite?: (keys: string[]) => void
  className?: string
}

/** 主题是受控标记，不是 Markdown：粗体/斜体/上下标/公式/引用都按同一套规则渲染 */
export default function MarkupView({ text, numbers, onCite, className }: MarkupProps): React.JSX.Element {
  const blocks = useMemo(() => parseBlocks(text), [text])
  let fig = 0
  let tbl = 0
  return (
    <div className={`mk ${className ?? ''}`}>
      {blocks.map((b, i) => {
        const no = b.t === 'image' ? ++fig : 0
        const tn = b.t === 'table' ? ++tbl : 0
        return <Fragment key={i}>{renderBlock(b, numbers, onCite, no, tn)}</Fragment>
      })}
    </div>
  )
}

function imgSrc(src: string): string {
  const v = String(src ?? '').trim()
  if (/^(https?:|data:|file:)/i.test(v)) return v
  if (/^[a-zA-Z]:[\\/]/.test(v)) return encodeURI(`file:///${v.replace(/\\/g, '/')}`)
  return v
}

function renderBlock(
  b: Block,
  numbers?: Map<string, number>,
  onCite?: (k: string[]) => void,
  figNo = 0,
  tblNo = 0
): React.JSX.Element {
  if (b.t === 'h') {
    const Tag = (`h${Math.min(6, Math.max(1, b.level))}` as 'h1')
    return <Tag className={`mk-h lv${b.level}`}>{renderInline(b.inl, numbers, onCite)}</Tag>
  }
  if (b.t === 'p') return <p>{renderInline(b.inl, numbers, onCite)}</p>
  if (b.t === 'ul')
    return (
      <ul>
        {b.items.map((it, i) => (
          <li key={i}>{renderInline(it, numbers, onCite)}</li>
        ))}
      </ul>
    )
  if (b.t === 'ol')
    return (
      <ol>
        {b.items.map((it, i) => (
          <li key={i}>{renderInline(it, numbers, onCite)}</li>
        ))}
      </ol>
    )
  if (b.t === 'quote') return <blockquote>{renderInline(b.inl, numbers, onCite)}</blockquote>
  if (b.t === 'code') return <pre className="mk-code">{b.v}</pre>
  if (b.t === 'math') return <div className="mk-fml">{renderMath(b.v)}</div>
  if (b.t === 'image') {
    return (
      <figure className="mk-fig">
        <img src={imgSrc(b.src)} alt={b.alt}/>
        <figcaption>
          图 {figNo}
          {b.alt ? `　${b.alt}` : ''}
        </figcaption>
      </figure>
    )
  }
  const [head, ...rest] = b.rows
  return (
    <div className="mk-tbl">
      <div className="mk-tbl-cap">
        表 {tblNo}
        {b.caption ? `　${b.caption}` : ''}
      </div>
      <table className="mk-table">
        {head && (
          <thead>
            <tr>
              {head.map((c, i) => (
                <th key={i}>{renderInline(c, numbers, onCite)}</th>
              ))}
            </tr>
          </thead>
        )}
        <tbody>
          {rest.map((r, i) => (
            <tr key={i}>
              {r.map((c, j) => (
                <td key={j}>{renderInline(c, numbers, onCite)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function renderInline(inl: Inline[], numbers?: Map<string, number>, onCite?: (k: string[]) => void): React.ReactNode[] {
  return inl.map((n, i) => {
    switch (n.t) {
      case 'text':
        return <Fragment key={i}>{n.v}</Fragment>
      case 'bold':
        return <strong key={i}>{n.v}</strong>
      case 'italic':
        return <em key={i}>{n.v}</em>
      case 'sup':
        return <sup key={i}>{n.v}</sup>
      case 'sub':
        return <sub key={i}>{n.v}</sub>
      case 'code':
        return (
          <code key={i} className="mk-inline-code">
            {n.v}
          </code>
        )
      case 'math':
        return (
          <span key={i} className="mk-mth">
            {renderMath(n.v)}
          </span>
        )
      case 'link':
        return (
          <a key={i} href={n.href} target="_blank" rel="noreferrer" className="mk-link">
            {n.v}
          </a>
        )
      case 'cite': {
        const labels = n.keys.map((k) => (numbers?.get(k) ? String(numbers.get(k)) : `?${k}`))
        const missing = n.keys.some((k) => !numbers?.get(k))
        return (
          <button
            key={i}
            type="button"
            className={`mk-cite ${missing ? 'miss' : ''}`}            title={missing ? '文献表里没有这条' : '看参考文献'}
            onClick={() => onCite?.(n.keys)}
          >
            [{labels.join(',')}]
          </button>
        )
      }
      default:
        return null
    }
  })
}

/** 公式里的 ^ / _ 直接画成上下标，避免为了几个符号引入整套 KaTeX */
function renderMath(v: string): React.ReactNode[] {
  const out: React.ReactNode[] = []
  const re = /\^\{([^}]+)\}|\^(\S)|_\{([^}]+)\}|_(\S)/g
  let last = 0
  let m: RegExpExecArray | null
  let i = 0
  while ((m = re.exec(v))) {
    if (m.index > last) out.push(<Fragment key={`t${i++}`}>{v.slice(last, m.index)}</Fragment>)
    const sup = m[1] ?? m[2]
    const sub = m[3] ?? m[4]
    if (sup !== undefined) out.push(<sup key={`s${i++}`}>{sup}</sup>)
    else if (sub !== undefined) out.push(<sub key={`b${i++}`}>{sub}</sub>)
    last = m.index + m[0].length
  }
  if (last < v.length) out.push(<Fragment key={`t${i++}`}>{v.slice(last)}</Fragment>)
  return out
}
