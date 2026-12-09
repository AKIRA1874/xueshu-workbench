import { useState } from 'react'
import { confirmPreviewPage, describeChange } from '../../shared/confirmPreview'

/** Mount with key=confirmation ID, so a new approval never inherits the previous page. */
export default function ConfirmChangePreview({ name, args }: { name: string; args: Record<string, unknown> }) {
  const [expanded, setExpanded] = useState(false)
  const [page, setPage] = useState(0)
  const preview = describeChange(name, args)
  // Even unfamiliar write tools and binary arguments can be reviewed as exact JSON parameters.
  const full = JSON.stringify(args, null, 2)
  const current = confirmPreviewPage(full, page)
  return <section aria-label="实际变更预览">
    {preview.hasPreview && <>
      <p>{preview.summary}</p>
      <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 300, overflow: 'auto' }}>{preview.lines.map((line, index) => <div key={index} data-sign={line.sign}>{line.sign} {line.text}</div>)}</pre>
    </>}
    <button className="btn ghost" onClick={() => setExpanded(!expanded)}>{expanded ? '收起完整待提交参数' : '查看完整待提交参数（批准前）'}</button>
    {expanded && <div>
      <p>以下为此次批准绑定的完整参数；分页仅限制显示，不改变实际提交内容。二进制字段只作为编码数据展示。</p>
      <div className="set-inline">
        <button className="btn ghost" disabled={current.page === 0} onClick={() => setPage(current.page - 1)}>上一页参数</button>
        <span aria-live="polite">第 {current.page + 1} / {current.pages} 页 · {full.length} 字符</span>
        <button className="btn ghost" disabled={current.page + 1 >= current.pages} onClick={() => setPage(current.page + 1)}>下一页参数</button>
      </div>
      <pre aria-label="完整待提交参数分页" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 400, overflow: 'auto' }}>{current.text}</pre>
    </div>}
  </section>
}
