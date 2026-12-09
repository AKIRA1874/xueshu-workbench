import { useEffect, useState } from 'react'
import type { UsageSummary } from './types'

/** 用量账本：读取汇总并按任务、模型展示，不参与设置草稿保存。 */
export default function UsagePane(): React.JSX.Element {
  const [data, setData] = useState<UsageSummary | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    void window.api
      .usage()
      .then(setData)
      .catch((e: Error) => setError(e.message))
  }, [])
  if (error) return <div className="set-hint">读取账本失败：{error}</div>
  if (!data) return <div className="set-hint">正在读取用量账本…</div>
  const money = (n: number): string => `${data.currency === 'CNY' ? '¥' : '$'}${n.toFixed(2)}`
  const tokens = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))
  const line = (label: string, hint: string, b: UsageSummary['today']): React.JSX.Element => (
    <div className="set-row">
      <div className="set-row-head">
        <div className="set-label">{label}</div>
        <div className="set-hint">{hint}</div>
      </div>
      <div className="set-control">
        <span className="set-mono">
          {b.calls} 次 · 入 {tokens(b.input)} / 出 {tokens(b.output)} · {money(b.cost)}
        </span>
      </div>
    </div>
  )
  const table = (title: string, rows: Array<{ key: string; b: UsageSummary['today'] }>): React.JSX.Element => (
    <div className="set-row">
      <div className="set-row-head">
        <div className="set-label">{title}</div>
        <div className="set-hint">按估算成本从高到低</div>
      </div>
      <div className="set-control" style={{ display: 'grid', gap: 6 }}>
        {rows.length === 0 && <span className="set-hint">还没有记录</span>}
        {rows.map((r) => (
          <div key={r.key} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 12 }}>
            <span className="set-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {r.key}
            </span>
            <span className="set-hint" style={{ flex: '0 0 auto' }}>
              {r.b.calls} 次 · {money(r.b.cost)}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
  return (
    <>
      {line('今日', '零点到现在，含对话、翻译、论文与自检', data.today)}
      {line('累计', '本机账本的全部记录，换机不迁移', data.total)}
      {table('按任务', data.byTask.map((r) => ({ key: r.task, b: r })))}
      {table('按模型', data.byModel.map((r) => ({ key: r.model, b: r })))}
      <div className="set-hint" style={{ padding: '8px 0' }}>
        目前还没有接各家单价，花费按 0 显示；token 数是真实统计，可先用来判断哪个任务最贵。
      </div>
    </>
  )
}
