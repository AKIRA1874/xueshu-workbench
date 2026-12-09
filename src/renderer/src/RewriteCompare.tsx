import { countPlainChars } from '../../shared/markup'

/** 按句切开；保留标点，丢掉空白 */
const splitSentences = (text: string): string[] =>
  String(text ?? '')
    .split(/(?<=[。！？!?])/)
    .map((s) => s.trim())
    .filter(Boolean)

export interface RewriteDiff {
  added: number
  removed: number
  /** 新稿里哪些句是新的（下标对应 after 的句子列表） */
  after: { text: string; fresh: boolean }[]
  /** 原稿里哪些句在新稿中没有了 */
  before: { text: string; gone: boolean }[]
}

/** 句子级对照：新稿里没在原稿出现过的算新增，原稿里没在新稿出现过的算改掉。只比对，不做语义判断 */
export function sentenceDiff(before: string, after: string): RewriteDiff {
  const a = splitSentences(before)
  const b = splitSentences(after)
  const counts = (rows: string[]): Map<string, number> => {
    const result = new Map<string, number>()
    for (const text of rows) result.set(text, (result.get(text) ?? 0) + 1)
    return result
  }
  const oldCounts = counts(a)
  const newCounts = counts(b)
  const consume = (available: Map<string, number>, text: string): boolean => {
    const left = available.get(text) ?? 0
    if (left > 0) available.set(text, left - 1)
    return left === 0
  }
  const afterRows = b.map((text) => ({ text, fresh: consume(oldCounts, text) }))
  const beforeRows = a.map((text) => ({ text, gone: consume(newCounts, text) }))
  return {
    added: afterRows.filter((x) => x.fresh).length,
    removed: beforeRows.filter((x) => x.gone).length,
    after: afterRows,
    before: beforeRows
  }
}

export interface RewriteCompareProps {
  title: string
  before: string
  after: string
  /** 正在写入时不能恢复，否则后续增量会再次覆盖原稿 */
  busy?: boolean
  /** 放回原稿 */
  onRestore: () => void
  /** 认可新稿，收起对照条 */
  onKeep: () => void
}

/**
 * 「重写本节」的对照条（v11 B-06）：原稿保留，左边原稿、右边新稿，
 * 改动的句子标出来。不满意一键放回原稿。
 */
export default function RewriteCompare({ title, before, after, busy = false, onRestore, onKeep }: RewriteCompareProps): React.JSX.Element {
  const diff = sentenceDiff(before, after)
  return (
    <div className="pp-rewrite">
      <div className="pp-rewrite-head">
        <span>
          「{title}」已重写：原稿 {countPlainChars(before)} 字 → 新稿 {countPlainChars(after)} 字；新增 {diff.added} 句，改掉 {diff.removed} 句
        </span>
        <span className="pp-rewrite-acts">
          <button className="pp-mini" disabled={busy} onClick={onRestore} title="放回重写前的这一节">
            恢复原稿
          </button>
          <button className="pp-btn" disabled={busy} onClick={onKeep}>
            保留新稿
          </button>
        </span>
      </div>
      <div className="pp-rewrite-body">
        <div className="pp-rewrite-pane">
          <div className="pp-rewrite-pane-h">原稿</div>
          <div className="pp-rewrite-text">
            {diff.before.map((s, i) => (
              <span key={i} className={s.gone ? 'pp-rewrite-gone' : ''}>
                {s.text}
              </span>
            ))}
          </div>
        </div>
        <div className="pp-rewrite-pane">
          <div className="pp-rewrite-pane-h">新稿</div>
          <div className="pp-rewrite-text">
            {diff.after.map((s, i) => (
              <span key={i} className={s.fresh ? 'pp-rewrite-fresh' : ''}>
                {s.text}
              </span>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
