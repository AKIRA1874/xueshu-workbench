import type { QueueItem, QueueSnapshot } from './types'

const labels: Record<QueueItem['status'] | 'removed', string> = {
  pending: '待执行', queued: '待执行', consumed: '已消费', withdrawn: '已撤回', removed: '已撤回', cancelled: '已取消'
}

export default function InstructionQueue({ snapshot, pending, onWithdraw, onClear }: {
  snapshot: QueueSnapshot
  pending: boolean
  onWithdraw: (id: string) => void
  onClear: () => void
}): React.JSX.Element {
  return <details className="instruction-queue" open={snapshot.queued > 0}>
    <summary>指令队列 · 待执行 {snapshot.queued}</summary>
    <p>插话在下一个工具批次边界生效；追加在本轮结束后执行。停止会暂停当前任务；已保存的待执行项在重启或重建后恢复，继续任务时才执行。已消费或已撤回项不会重复执行，可单独撤回或清空待执行指令。</p>
    {snapshot.items.length ? <ol>{snapshot.items.map((item) => <li key={item.id} data-queue-id={item.id}>
      <span className="queue-kind">{item.kind === 'steer' ? '插话' : '追加'}</span>
      <span className="queue-text">{item.text}</span>
      <span className="queue-status">{labels[item.status] ?? item.status}</span>
      {(item.status === 'pending' || item.status === 'queued') && <button className="btn" disabled={pending} onClick={() => onWithdraw(item.id)}>撤回</button>}
    </li>)}</ol> : <p>没有已接收的队列项。</p>}
    {snapshot.queued > 0 && <button className="btn" disabled={pending} onClick={onClear}>清空待执行指令</button>}
  </details>
}
