import type { CheckResult, PaperDoc } from './types'

interface PaperCheckProps {
  doc: PaperDoc
  check: CheckResult | null
  onCheck: () => void
  onLocate: (sectionId: string, quote?: string, index?: number) => void
  onReferences: () => void
  onMetadata: () => void
}

export default function PaperCheckPanel({ doc, check, onCheck, onLocate, onReferences, onMetadata }: PaperCheckProps): React.JSX.Element {
  return (
    <div className="pp-check">
      <div className="pp-side-head">
        <span>核验</span>
        <button className="pp-mini" onClick={onCheck}>重新核验</button>
      </div>
      {check && (
        <>
          <div className="pp-stats">
            <div><b>{check.stats.chars}</b><span>正文字数</span></div>
            <div><b>{check.stats.cited}/{check.stats.refs}</b><span>已引文献</span></div>
            <div><b>{check.unsourced?.length ?? 0}</b><span>待核实数字</span></div>
            <div><b>{check.stats.empty}</b><span>空节</span></div>
          </div>
          {check.issues.length === 0 ? (
            <div className="pp-ok">没有发现问题：引用都能对上，各节字数在契约区间内，统计数字都有来源。</div>
          ) : (
            <div className="pp-issue-list">
              {check.issues.map((it, i) => (
                <button
                  key={`${it.code}-${i}`}
                  className={`pp-issue ${it.level}`}
                  title={it.quote ? `点击定位：「${it.quote}」` : undefined}
                  onClick={() => {
                    if (!it.target) return
                    if (doc.sections.some((s) => s.id === it.target)) onLocate(it.target, it.quote)
                    else if (doc.refs.some((r) => r.key === it.target)) onReferences()
                    else if (it.target === 'abstract') onMetadata()
                  }}
                >
                  <span className={`pp-dot ${it.level}`} />
                  <span className="pp-issue-text">{it.message}</span>
                </button>
              ))}
            </div>
          )}
          {/* 待核实清单（v11 B-04 / B-05）：逐条列出没有来源的统计数字，点一下回到正文那一句 */}
          {(check.unsourced?.length ?? 0) > 0 && (
            <>
              <div className="pp-mat-h">待核实<span>{check.unsourced.length} 处统计数字没有引用</span></div>
              <ul className="pp-mat-list">
                {check.unsourced.slice(0, 60).map((u, i) => (
                  <li key={`${u.sectionId}-${u.index}-${i}`} className="pp-mat-num check">
                    <button className="pp-mat-quote" onClick={() => {
                      if (u.sectionId === 'abstract') onMetadata()
                      else onLocate(u.sectionId, u.quote, u.index)
                    }}>{u.quote}</button>
                    <span className="pp-mat-sentence">{u.sectionTitle}：{u.sentence}</span>
                  </li>
                ))}
              </ul>
              {check.unsourced.length > 60 && <div className="pp-note">只列出前 60 条，共 {check.unsourced.length} 条。</div>}
              <div className="pp-note">先在「资料」页打开来源核对含义，再补上真实对应的 [@key] 引用；引用标记不代表来源内容已核实。</div>
            </>
          )}
          <div className="pp-note">核验只看本地能查的东西：引用键是否存在、有没有漏引、著录项是否齐全、各节字数是否在契约区间、统计数字有没有来源、有没有重复段落。文献内容本身仍需自己读。</div>
        </>
      )}
      {!check && <div className="pp-empty">正在核验…</div>}
    </div>
  )
}
