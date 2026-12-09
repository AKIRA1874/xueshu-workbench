import { useEffect, useState } from 'react'
import type { SessionTreeNode } from './types'

/** 只排列主进程持久化的父子关系；不从消息内容推测分支。 */
export function orderSessionTree(nodes: SessionTreeNode[]): { node: SessionTreeNode; depth: number }[] {
  const ids = new Set(nodes.map((n) => n.id))
  const seen = new Set<string>()
  const result: { node: SessionTreeNode; depth: number }[] = []
  const visit = (node: SessionTreeNode, depth: number): void => {
    if (seen.has(node.id)) return
    seen.add(node.id)
    result.push({ node, depth })
    nodes.filter((n) => n.parentId === node.id).forEach((n) => visit(n, depth + 1))
  }
  nodes.filter((n) => !n.parentId || !ids.has(n.parentId)).forEach((n) => visit(n, 0))
  nodes.forEach((n) => visit(n, 0))
  return result
}

export function SessionTreeView({ nodes, activeId, busy, error, onSelect, onRefresh }: {
  nodes: SessionTreeNode[]; activeId: string | null; busy: boolean; error: string
  onSelect: (id: string) => void; onRefresh: () => void
}): React.JSX.Element {
  return <details className="session-tree">
    <summary>会话分支 · {nodes.length}</summary>
    <p>切换只恢复对话上下文，不撤销或重跑文件改动。分支继承模型与工作目录，新分支用量单独累计。</p>
    {error && <div role="alert">{error}</div>}
    <button className="btn" onClick={onRefresh}>刷新分支</button>
    <ul aria-label="会话分支导航">{orderSessionTree(nodes).map(({ node, depth }) => <li key={node.id} style={{ paddingInlineStart: `${Math.min(depth, 6) * 12}px` }}>
      <button className={`btn ${node.id === activeId ? 'active' : ''}`} disabled={busy || node.id === activeId} aria-current={node.id === activeId ? 'page' : undefined} onClick={() => onSelect(node.id)}>
        {node.parentId ? '分支 · ' : '会话 · '}{node.title}{node.id === activeId ? '（当前）' : ''}
      </button>
    </li>)}</ul>
    {busy && <p>请先暂停当前任务，再切换分支。</p>}
  </details>
}

export default function SessionTree({ activeId, busy, revision, onSelect }: {
  activeId: string | null; busy: boolean; revision: unknown; onSelect: (id: string) => void
}): React.JSX.Element {
  const [nodes, setNodes] = useState<SessionTreeNode[]>([])
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    let alive = true
    void window.api.sessionTree().then((tree) => {
      if (alive) { setNodes(tree.nodes); setError('') }
    }).catch((e) => { if (alive) setError(`分支读取失败：${String(e?.message ?? e)}`) })
    return () => { alive = false }
  }, [activeId, revision, refresh])
  return <SessionTreeView nodes={nodes} error={error} activeId={activeId} busy={busy} onSelect={onSelect} onRefresh={() => setRefresh((n) => n + 1)} />
}
