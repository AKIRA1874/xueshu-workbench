import { useMemo } from 'react'
import { linkNumbersToSources, unsourcedStats } from '../../shared/paperText'

/** 一条资料在面板里的样子：能比对数字、能点回出处 */
export interface MaterialSource {
  key: string
  label: string
  /** 给「数字溯源」比对的文字：译文段用译文加原文，素材用素材正文 */
  text: string
  /** 能不能点回来源片段（译文段可以跳回翻译页，素材只在弹层里看） */
  canOpen: boolean
  /** 跳回翻译页要用的定位信息 */
  docId?: string
  segIndex?: number
  /** 面板里显示的摘录 */
  excerpt: string
}

export interface PaperMaterialsProps {
  /** 当前这一节的正文 */
  content: string
  sources: MaterialSource[]
  /** 点回来源片段 */
  onOpenSource: (index: number, quote?: string) => void
  /** 在正文里定位这个片段；重复数字按实际偏移定位 */
  onLocate: (quote: string, index: number) => void
}

const SHOW_LIMIT = 40

/**
 * 写作现场旁边的资料（v11 B-05）：本节挂了哪些资料、正文里的数字各自对回哪一条、
 * 哪些统计数字没有来源要进待核实。纯展示，数据由父组件备好。
 */
export default function PaperMaterials({ content, sources, onOpenSource, onLocate }: PaperMaterialsProps): React.JSX.Element {
  const numbers = useMemo(() => linkNumbersToSources(content, sources), [content, sources])
  const unsourced = useMemo(() => {
    const stats = unsourcedStats(content)
    // 引用标记只说明作者写了引用，不能替代挂载资料中的完整数字匹配。
    // 将所有缺少同值候选的正文数字纳入待核实（包括带引用的陈述）。
    const missing = numbers.filter((n) => n.candidates.length === 0 && !stats.some((s) => n.index >= s.index && n.index < s.index + s.quote.length))
    return [...stats, ...missing].sort((a, b) => a.index - b.index)
  }, [content, numbers])
  const linked = numbers.filter((n) => n.candidates.length > 0)
  // 统计片段可能包含 r= / p< 等前缀，按实际范围找数字而不是只比完整 quote。
  const sourcesOf = (quote: string, index: number) => numbers.filter((n) => n.index >= index && n.index < index + quote.length)
    .flatMap((n) => n.candidates.map((source) => ({ source, quote: n.quote })))

  return (
    <div className="pp-mat">
      <div className="pp-side-head">
        <span>资料 · {sources.length}</span>
      </div>

      <div className="pp-mat-sec">
        <div className="pp-mat-h">
          本节资料<span>写作时作为证据注入，内容以它为准</span>
        </div>
        {sources.length === 0 ? (
          <div className="pp-empty pp-mat-empty">
            这一节还没有挂资料。
            <br />
            在正文下方点「＋ 挂素材…」，把译文段或素材挂上来——写作时会带着这些证据，数字也能对回出处。
          </div>
        ) : (
          <ul className="pp-mat-list">
            {sources.map((s, i) => (
              <li key={s.key} className="pp-mat-item">
                <div className="pp-mat-item-head">
                  <span className="pp-mat-kind">{s.canOpen ? '译文段' : '素材'}</span>
                  <span className="pp-mat-label">{s.label}</span>
                  <button className="pp-mini" onClick={() => onOpenSource(i)} title={s.canOpen ? '回到翻译页的这一段核对' : '打开完整来源片段'}>
                    打开来源
                  </button>
                </div>
                <div className="pp-mat-excerpt">{s.excerpt}</div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="pp-mat-sec">
        <div className="pp-mat-h">
          数字溯源
          <span>
            {numbers.length ? `${linked.length}/${numbers.length} 个找到同值候选，需核对上下文` : ''}
          </span>
        </div>
        {numbers.length === 0 ? (
          <div className="pp-empty">这一节正文里还没有数字。</div>
        ) : (
          <ul className="pp-mat-list">
            {numbers.slice(0, SHOW_LIMIT).map((n) => (
              <li key={`${n.index}-${n.quote}`} className="pp-mat-num">
                <button className="pp-mat-quote" onClick={() => onLocate(n.quote, n.index)} title="在正文里定位这个数字">
                  {n.quote}
                </button>
                <span className="pp-mat-sentence">{n.sentence}</span>
                {n.candidates.length === 0 ? (
                  <span className="pp-mat-none">资料里没找到</span>
                ) : n.candidates.map((source) => (
                  <button key={source} className="pp-mini" onClick={() => onOpenSource(source, n.quote)} disabled={!sources[source]}>
                    候选：{sources[source]?.label ?? '来源'}
                  </button>
                ))}
              </li>
            ))}
          </ul>
        )}
        {numbers.length > SHOW_LIMIT && <div className="pp-note">只列出前 {SHOW_LIMIT} 个，共 {numbers.length} 个数字。</div>}
      </div>

      <div className="pp-mat-sec">
        <div className="pp-mat-h">
          待核实
          <span>{unsourced.length ? `${unsourced.length} 处数字缺少引用或同值来源` : ''}</span>
        </div>
        {unsourced.length === 0 ? (
          <div className="pp-ok">未发现缺少引用标记的统计数字；来源内容仍需核对。</div>
        ) : (
          <ul className="pp-mat-list">
            {unsourced.slice(0, SHOW_LIMIT).map((u) => {
              const matches = sourcesOf(u.quote, u.index)
              return (
                <li key={`${u.index}-${u.quote}`} className="pp-mat-num check">
                  <button className="pp-mat-quote" onClick={() => onLocate(u.quote, u.index)} title="在正文里定位这一处">
                    {u.quote}
                  </button>
                  <span className="pp-mat-sentence">{u.sentence}</span>
                  {matches.length ? matches.map(({ source, quote }, i) => (
                    <button key={`${source}-${i}`} className="pp-mini" onClick={() => onOpenSource(source, quote)} disabled={!sources[source]}>
                      同值候选：{sources[source]?.label ?? '来源'}
                    </button>
                  )) : (
                    <span className="pp-mat-none">没有同值来源</span>
                  )}
                </li>
              )
            })}
          </ul>
        )}
        {unsourced.length > 0 && (
          <div className="pp-note">先打开候选资料核对含义、单位和适用范围，再补上真实对应的 [@key] 引用；同值匹配不代表证据已核实。</div>
        )}
      </div>
    </div>
  )
}
