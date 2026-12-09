import { useEffect, useState } from 'react'
import type { TaskResourceReply, TaskResourceSnapshot, TaskResourceSource, TaskResourcesApi } from '../../shared/taskResources'

export interface TaskResourcesPanelProps {
  api: TaskResourcesApi
  /** Place the original explicit command into the task composer; expansion belongs to main. */
  onUsePrompt?: (text: string) => void
}

export function TaskResourcesPanel({ api, onUsePrompt }: TaskResourcesPanelProps) {
  const [snapshot, setSnapshot] = useState<TaskResourceSnapshot>({ version: 1, catalogId: '', generation: 0, resources: [], loaded: [], issues: [] })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [command, setCommand] = useState('')
  const [preview, setPreview] = useState('')
  const [previewSource, setPreviewSource] = useState<TaskResourceSource | undefined>()
  function showPreview(value: { text: string; source?: TaskResourceSource }) {
    setPreview(value.text)
    setPreviewSource(value.source)
    // Re-read the authority so native/model loads and this explicit preview share one source list.
    void api.list().then((reply) => { if (reply.ok) setSnapshot(reply.value) }).catch(() => undefined)
  }
  async function run<T>(job: () => Promise<TaskResourceReply<T>>, apply: (value: T) => void) {
    setBusy(true)
    setError('')
    try {
      const reply = await job()
      if (!reply.ok) throw new Error(reply.error)
      apply(reply.value)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      try { const reply = await api.list(); if (reply.ok) setSnapshot(reply.value) } catch { /* retain visible error */ }
    } finally { setBusy(false) }
  }
  useEffect(() => {
    let mounted = true
    void api.list().then((reply) => {
      if (!mounted) return
      if (reply.ok) setSnapshot(reply.value)
      else setError(reply.error)
    }).catch((err) => { if (mounted) setError(String(err)) })
    return () => { mounted = false }
  }, [api])
  return <section aria-label="任务资源" style={{ padding: 16, overflow: 'auto' }}>
    <header style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
      <h2>技能、受信扩展与提示模板</h2>
      <button className="btn ghost" disabled={busy} onClick={() => void run(() => api.reload(), (value) => { setSnapshot(value); setPreview('') })}>重新加载</button>
    </header>
    <p>技能只广告名称与说明，正文按需加载。工作区优先于用户目录；同名冲突与加载错误在此显示。</p>
    <p role="note">扩展是拥有宿主权限的 JavaScript，不是沙箱。必须逐次核对绝对路径、版本与内容哈希并在系统对话框中明确授权；自主任务权限不构成信任。禁用或撤销会阻止后续工具调用，已发生的宿主副作用需重启清除。</p>
    {error && <p role="alert">{error}</p>}
    <div aria-live="polite">{busy ? '处理中…' : `${snapshot.resources.length} 个资源，${snapshot.issues.length} 个诊断`}</div>
    <p aria-label="资源快照版本" style={{ overflowWrap: 'anywhere' }}>资源快照 v{snapshot.version} · 代次 {snapshot.generation} · 目录标识 {snapshot.catalogId}</p>
    <ul style={{ paddingLeft: 20 }}>
      {snapshot.resources.map((row) => <li key={row.id} style={{ marginBottom: 16 }}>
        <strong>{row.name}</strong> · {row.kind} · {row.scope === 'workspace' ? '工作区' : '用户'} · {!row.enabled ? '已禁用' : row.selected ? '已选中' : '同名覆盖'}
        <p>{row.description}</p>
        <div style={{ overflowWrap: 'anywhere' }}>来源：{row.scope === 'workspace' ? '工作区' : '用户'} · {row.path}</div>
        {row.kind !== 'extension' && row.sha256 && <div style={{ overflowWrap: 'anywhere' }}>发现时内容 SHA-256：{row.sha256}</div>}
        {row.shadowedBy && <div style={{ overflowWrap: 'anywhere' }}>覆盖来源：{row.shadowedBy}</div>}
        <button className="btn ghost" disabled={busy} onClick={() => void run(() => api.setEnabled(row.id, !row.enabled), (value) => { setSnapshot(value); setPreview('') })}>{row.enabled ? '禁用' : '启用'}</button>
        {row.kind !== 'extension' && <button className="btn ghost" disabled={busy || !row.enabled || !row.selected} onClick={() => {
          setCommand(`/${row.kind}:${row.name} `)
          setPreview('')
        }}>{row.kind === 'skill' ? '使用技能' : '使用模板'}</button>}
        {row.kind === 'skill' && <button className="btn ghost" disabled={busy || !row.enabled || !row.selected} onClick={() => void run(() => api.loadSkill(row.name), (value) => showPreview(value))}>按需查看正文</button>}
        {row.kind === 'extension' && <>
          <div style={{ overflowWrap: 'anywhere' }}>入口：{row.entry}<br />版本：{row.version}<br />SHA-256：{row.sha256}<br />{row.trusted ? '当前内容已信任' : '未授权，不会执行'}</div>
          {row.trusted
            ? <button className="btn ghost" disabled={busy} onClick={() => void run(() => api.revoke(row.id), setSnapshot)}>撤销信任</button>
            : <button className="btn ghost" disabled={busy || !row.enabled || !row.selected} onClick={() => {
              if (!row.entry || !row.version || !row.sha256) return
              void run(() => api.trust({ id: row.id, entry: row.entry!, version: row.version!, sha256: row.sha256! }), setSnapshot)
            }}>申请信任此路径、版本和哈希</button>}
        </>}
      </li>)}
    </ul>
    <h3>显式使用与命令预览</h3>
    <p className="set-hint">选择技能或模板后补全请求、参数，再放入任务输入框。发送时使用最新资源展开；预览不会自动发送。</p>
    <label htmlFor="task-resource-command">/skill:name 用户请求，或 /prompt:name key="值"</label>
    <textarea id="task-resource-command" value={command} onChange={(event) => { setCommand(event.target.value); setPreview('') }} rows={3} style={{ display: 'block', width: '100%' }} />
    <div className="set-inline">
      <button className="btn ghost" disabled={busy || !command.trim()} onClick={() => { setPreview(''); void run(() => api.expand(command), (value) => showPreview(value)) }}>展开预览（不执行）</button>
      {onUsePrompt && <button className="btn ghost" disabled={busy || !/^\/(?:skill|prompt):\S+/.test(command.trim())} onClick={() => onUsePrompt(command.trim())}>放入任务输入框（不发送）</button>}
    </div>
    {preview && <>
      {previewSource && <p aria-label="已加载资源来源" style={{ overflowWrap: 'anywhere' }}>已加载来源：{previewSource.scope === 'workspace' ? '工作区' : '用户'} · {previewSource.path}<br />内容 SHA-256：{previewSource.sha256} · 代次 {previewSource.generation}</p>}
      <pre aria-label="资源正文预览" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{preview}</pre>
    </>}
    {(snapshot.loaded ?? []).length > 0 && <section aria-label="已加载资源"><h3>已加载来源</h3><ul>{snapshot.loaded.map((source) => {
      const row = snapshot.resources.find((item) => item.id === source.resourceId)
      const current = source.catalogId === snapshot.catalogId && source.generation === snapshot.generation && row?.enabled && row.selected
      return <li key={source.resourceId} style={{ overflowWrap: 'anywhere' }}>{source.name} · {source.scope === 'workspace' ? '工作区' : '用户'} · {current ? '当前代次已加载' : '已失效，请重新加载'}<br />{source.path}<br />内容 SHA-256：{source.sha256} · 代次 {source.generation}</li>
    })}</ul></section>}
    {snapshot.issues.length > 0 && <section aria-label="资源诊断"><h3>错误与冲突</h3><ul>{snapshot.issues.map((issue, index) => <li key={`${issue.path}:${index}`} style={{ overflowWrap: 'anywhere' }}><strong>{issue.stage}</strong> · {issue.path}<br />{issue.message}</li>)}</ul></section>}
  </section>
}

export default TaskResourcesPanel
