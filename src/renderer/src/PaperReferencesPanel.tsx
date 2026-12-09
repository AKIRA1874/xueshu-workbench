import type { BookHit, PaperRef } from './types'
import type { PaperLibrary } from './usePaperLibrary'

interface PaperReferencesProps {
  refs: PaperRef[]
  numbers: Map<string, number>
  canInsert: boolean
  library: PaperLibrary
  onImport: () => void
  onRemove: (key: string) => void
  onInsert: (key: string) => void
  onQuote: (hit: BookHit) => void
}

export default function PaperReferencesPanel({ refs, numbers, canInsert, library, onImport, onRemove, onInsert, onQuote }: PaperReferencesProps): React.JSX.Element {
  return (
    <div className="pp-refs">
      <div className="pp-side-head">
        <span>文献表 · {refs.length}</span>
        <button className="pp-mini" onClick={onImport}>导入 BibTeX</button>
      </div>
      <div className="pp-shelf" onDragOver={(e) => e.preventDefault()} onDrop={async (e) => {
        e.preventDefault()
        const paths = Array.from(e.dataTransfer.files).map((f) => (f as File & { path?: string }).path ?? '').filter(Boolean)
        if (paths.length) await library.importBooks(paths)
      }}>
        <div className="pp-shelf-head">
          <b>本地书架 · {library.books.length}</b>
          <button className="pp-mini" disabled={library.busy} onClick={() => void library.importBooks()}>
            {library.busy ? '处理中…' : '添加书籍'}
          </button>
        </div>
        <div className="pp-shelf-search" title="支持 PDF / DOCX / TXT / MD / TEX，也可以把文件直接拖进来">
          <input value={library.query} placeholder="搜书里的原文，如「注意力机制」" onChange={(e) => library.setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void library.search() }} />
          <button className="pp-mini" disabled={library.busy} onClick={() => void library.search()}>搜索</button>
        </div>
        {library.message && <div className="pp-shelf-msg">{library.message}</div>}
        {library.hits.length > 0 && (
          <div className="pp-shelf-hits">
            {library.hits.map((hit, i) => (
              <div key={`${hit.bookId}-${hit.index}-${i}`} className="pp-shelf-hit">
                <div className="pp-shelf-src">{hit.title} · 第 {hit.index + 1} 段</div>
                <div className="pp-shelf-text">{hit.text}</div>
                <div className="pp-shelf-acts">
                  <button className="pp-mini" disabled={!canInsert} onClick={() => onQuote(hit)}>引用这段</button>
                  <button className="pp-mini" onClick={() => void library.context(hit)}>看上下文</button>
                </div>
              </div>
            ))}
          </div>
        )}
        {library.books.length > 0 && (
          <div className="pp-shelf-books">
            {library.books.map((book) => (
              <span key={book.id} className="pp-shelf-book" title={`${book.path}\n${book.chars} 字`}>
                {book.title}
                <button title="从书架移除（不删原文件）" onClick={() => void library.remove(book.id)}>×</button>
              </span>
            ))}
          </div>
        )}
      </div>
      {refs.length === 0 ? (
        <div className="pp-empty">还没有文献。<br />点「导入 BibTeX」选一个 .bib 文件；正文里写 [@key]，预览时按首次出现顺序编号。</div>
      ) : (
        <div className="pp-ref-list">
          {refs.map((ref) => {
            const n = numbers.get(ref.key)
            return (
              <div key={ref.key} className={`pp-ref ${n ? '' : 'off'}`}>
                <div className="pp-ref-top">
                  <span className="pp-ref-no">{n ?? '—'}</span>
                  <span className="pp-ref-key">{ref.key}</span>
                  <span className="pp-ref-year">{ref.year || 'n.d.'}</span>
                  <button className="pp-x" title="移除" onClick={() => onRemove(ref.key)}>×</button>
                </div>
                <div className="pp-ref-title">{ref.title || '（缺题名）'}</div>
                <div className="pp-ref-meta">
                  {(ref.authors[0] ?? '佚名') + (ref.authors.length > 1 ? ' 等' : '')}
                  {ref.container ? ` · ${ref.container}` : ''}
                  {ref.type ? ` · ${ref.type}` : ''}
                </div>
                {canInsert && <button className="pp-mini" onClick={() => onInsert(ref.key)}>插入 [@{ref.key}]</button>}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
