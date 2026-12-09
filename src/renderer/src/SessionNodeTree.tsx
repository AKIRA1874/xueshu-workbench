import { useEffect, useRef, useState } from 'react'
import type { SessionTreeNavigationRequest, SessionTreeNavigationResult, SessionTreeSnapshot } from './types'

export function SessionNodeTreeView({ tree, busy, navigating, summarize, error, editorText, onSummarize, onNavigate, onRestoreEditorText, onCancel, onRefresh }: {
  tree: SessionTreeSnapshot; busy: boolean; navigating: boolean; summarize: boolean; error: string; editorText: string | null
  onSummarize: (value: boolean) => void; onNavigate: (entryId: string) => void; onRestoreEditorText: (text: string) => boolean
  onCancel: () => void; onRefresh: () => void
}): React.JSX.Element {
  const byId = new Map(tree.nodes.map((node) => [node.id, node]))
  const depth = (id: string): number => {
    let count = 0, node = byId.get(id)
    const seen = new Set<string>()
    while (node?.parentId && !seen.has(node.id)) {
      seen.add(node.id); count++; node = byId.get(node.parentId)
    }
    return Math.min(count, 6)
  }
  return <details className="session-tree session-node-tree">
    <summary>历史节点 · {tree.nodes.length}</summary>
    <p>节点保留在当前会话中。切换上下文不会撤销或重跑文稿、文件操作，用量继续累计。</p>
    <label><input type="checkbox" checked={summarize} disabled={busy || navigating} onChange={(event) => onSummarize(event.target.checked)} />切换时保留离开分支的摘要（会使用模型并计入预算）</label>
    <button className="btn" disabled={busy || navigating} onClick={onRefresh}>刷新节点</button>
    {error && <div role="alert">{error}</div>}
    {navigating && <p role="status">正在切换历史节点… <button className="btn" onClick={onCancel}>取消节点切换</button></p>}
    {editorText !== null && <div role="status" className="session-editor-recovery"><span>已从所选节点恢复出原始问题；可放回输入框继续编辑。</span><button className="btn" disabled={busy || navigating} onClick={() => onRestoreEditorText(editorText)}>将恢复的问题放入编辑器</button></div>}
    <ul aria-label="会话内部历史节点">{tree.nodes.map((node) => <li key={node.id} style={{ paddingInlineStart: `${depth(node.id) * 12}px` }}>
      <button className={`btn ${node.isCurrent ? 'active' : ''}`} disabled={busy || navigating || node.isCurrent} aria-current={node.isCurrent ? 'step' : undefined} title={node.preview || node.label} onClick={() => onNavigate(node.id)}>
        {node.label}{node.isCurrent ? '（当前节点）' : node.isActive ? '（当前路径）' : ''}
      </button>
    </li>)}</ul>
  </details>
}

export default function SessionNodeTree({ activeId, busy, revision, activationRevision = 0, onNavigate, onRestoreEditorText }: {
  activeId: string; busy: boolean; revision: unknown; activationRevision?: number
  onNavigate: (request: SessionTreeNavigationRequest) => Promise<{ ok: boolean; error?: string; historyCommitted?: boolean; requiresReopen?: boolean; navigation?: SessionTreeNavigationResult }>
  onRestoreEditorText?: (text: string) => boolean
}): React.JSX.Element | null {
  const [tree, setTree] = useState<SessionTreeSnapshot | null>(null)
  const [error, setError] = useState('')
  const [summarize, setSummarize] = useState(true)
  const [navigating, setNavigating] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [editorText, setEditorText] = useState<string | null>(null)
  // 读取恢复不能抹掉节点已经提交但宿主落盘失败、取消等导航结果。
  const [readError, setReadError] = useState('')
  const pending = useRef(false)
  const identity = useRef(activeId)
  identity.current = activeId
  useEffect(() => {
    // 激活、续跑或历史提交结束才读取；busy 变化同时使旧读取结果失效。
    if (busy) return
    let alive = true
    void window.api.sessionEntryTree().then((result) => {
      if (!alive) return
      setTree(result.available && result.tree?.sessionId === activeId ? result.tree : null)
      setReadError('')
    }).catch((e) => { if (alive) setReadError(`历史节点读取失败：${String(e?.message ?? e)}`) })
    return () => { alive = false }
  }, [activeId, busy, revision, activationRevision, refresh])
  const navigate = async (entryId: string): Promise<void> => {
    if (busy || pending.current || !tree || tree.sessionId !== activeId) return
    const sid = activeId
    pending.current = true; setNavigating(true); setError('')
    try {
      const result = await onNavigate({ sessionId: sid, entryId, expectedLeafId: tree.leafId, summarize })
      if (identity.current !== sid) return
      if (result.navigation) {
        setTree(result.navigation.snapshot)
        if (!result.navigation.cancelled) setEditorText(result.navigation.editorText ?? null)
      }
      if (!result.ok) {
        setError(`${result.historyCommitted ? '节点已切换，界面记录未保存' : '节点切换失败'}：${result.error || (result.requiresReopen ? '请重新打开会话后再操作' : '请刷新后重试')}`)
        return
      }
      if (result.navigation?.cancelled) setError('节点切换已取消，原历史节点已保留')
    } catch (e) { if (identity.current === sid) setError(String((e as Error)?.message ?? e)) }
    finally {
      pending.current = false
      if (identity.current === sid) { setNavigating(false); setRefresh((value) => value + 1) }
    }
  }
  const restoreEditor = (text: string): boolean => {
    if (busy || pending.current || identity.current !== activeId) return false
    if (!onRestoreEditorText?.(text)) return false
    setEditorText(null)
    return true
  }
  const cancel = async (): Promise<void> => {
    try {
      const result = await window.api.cancelSessionTreeNavigation(activeId)
      if (!result.ok) setError(result.error || '取消失败')
    } catch (e) { setError(String((e as Error)?.message ?? e)) }
  }
  const visibleError = [error, readError].filter(Boolean).join('；')
  if (!tree || tree.sessionId !== activeId) return visibleError ? <div className="session-tree" role="alert">{visibleError}</div> : null
  return <SessionNodeTreeView tree={tree} busy={busy} navigating={navigating} summarize={summarize} error={visibleError} editorText={editorText} onSummarize={setSummarize} onNavigate={(entryId) => { void navigate(entryId) }} onRestoreEditorText={restoreEditor} onCancel={() => { void cancel() }} onRefresh={() => setRefresh((value) => value + 1)} />
}
