import type { SessionCompaction } from './types'

const STATUS = { running: '压缩中', succeeded: '压缩完成', failed: '压缩失败', cancelled: '压缩已取消' }
const REASON = { manual: '手动', threshold: '容量阈值', overflow: '上下文超限恢复' }

export default function SessionCompactionControl({ info, disabled, pending, onCompact, onCancel }: {
  info?: SessionCompaction; disabled: boolean; pending: boolean
  onCompact: () => void; onCancel: () => void
}): React.JSX.Element {
  return <div className="session-compaction">
    <button className="btn" disabled={disabled || pending} onClick={onCompact} title="使用当前模型生成摘要，计入当前任务预算；保留原始历史">压缩上下文</button>
    {pending && <button className="btn" onClick={onCancel}>取消压缩</button>}
    {info && <details open={info.status === 'running'}>
      <summary role="status">{STATUS[info.status]} · {REASON[info.reason]}</summary>
      <p>有效模型：{info.provider}/{info.model}</p>
      <p>上下文占用（估算 tokens）：{info.beforeTokens}{info.afterTokens !== undefined ? ` → ${info.afterTokens}` : ''}</p>
      <p>来源游标：{info.source.leafId ?? '空'}；范围：{info.source.firstEntryId ?? '空'} → {info.source.lastEntryId ?? '空'}（{info.source.entryCount} 个节点）</p>
      {info.source.firstKeptEntryId && <p>保留边界：{info.source.firstKeptEntryId}</p>}
      {info.summaryEntryId && <p>摘要节点：{info.summaryEntryId}</p>}
      {info.error && <p role="alert">{info.error}</p>}
      {info.requests.length === 0 ? <p>尚无已结算模型请求；未报告请求费用。</p> : <ul aria-label="压缩请求费用">{info.requests.map((request) => <li key={request.requestId}>
        {request.requestId} · {request.provider}/{request.model} · 输入 {request.input} / 输出 {request.output}（{request.estimated ? '用量估算' : '模型报告用量'}{request.incomplete ? '，请求未完整结束' : ''}）
        {'；'}本地费用估算 {request.estimatedCost} {request.currency}
        {request.runtimeCost !== undefined && <>；运行时费用估算原值 {request.runtimeCost}</>}
        {'；'}{request.reportedCost !== undefined ? `模型报告费用原值 ${request.reportedCost}` : '模型未报告费用'}
      </li>)}</ul>}
      <p>费用按每次已结算请求展示，包含重试；模型报告值未经真实账单核验。原始历史保留，不重跑已完成操作。</p>
    </details>}
  </div>
}
