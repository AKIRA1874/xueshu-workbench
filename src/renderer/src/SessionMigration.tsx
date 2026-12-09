import { useEffect, useRef, useState } from 'react'
import { Select } from './ui'
import type { SessionMeta } from './types'
import type { PiSessionMigrationResult } from '../../main/piSessionMigration'

export interface SessionMigrationProps {
  activeId: string | null
  busy: boolean
  revision: unknown
  onChanged: () => void
}

type Expected = NonNullable<Parameters<typeof window.api.migratePiSession>[0]['expected']>
type Confirmation = { sessionId: string; action: 'convert' | 'rollback'; expected?: Expected }
const PHASE: Record<PiSessionMigrationResult['phase'], string> = {
  preflight: '安全预检', import: '导入历史', verify: '核验保全', commit: '提交转换', export: '保全导出', rollback: '安全回滚'
}
const STATUS: Record<PiSessionMigrationResult['status'], string> = {
  converted: '转换完成', 'already-pi': '已经转换', exported: '导出检查完成', 'rolled-back': '回滚完成',
  rejected: '安全检查拒绝', failed: '操作失败', 'committed-needs-review': '已提交，需要检查'
}

function rollbackExpectation(result: PiSessionMigrationResult): Expected | null {
  if (!result.ok || !['converted', 'already-pi', 'exported'].includes(result.status) ||
      !Number.isSafeInteger(result.hostRev) || Number(result.hostRev) < 0 ||
      ![result.hostSha256, result.sdk?.sha256, result.sdk?.originalSha256].every((value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))) return null
  return { hostRev: result.hostRev!, hostSha256: result.hostSha256!, sdkSha256: result.sdk!.sha256, originalSha256: result.sdk!.originalSha256! }
}

/** Explicit maintenance only: never activates a session or replays its history. */
export default function SessionMigration({ activeId, busy, revision, onChanged }: SessionMigrationProps): React.JSX.Element {
  const [sessions, setSessions] = useState<SessionMeta[]>([])
  const [selected, setSelected] = useState('')
  const [loading, setLoading] = useState(true)
  const [running, setRunning] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [result, setResult] = useState<PiSessionMigrationResult | null>(null)
  const [reviewed, setReviewed] = useState<{ sessionId: string; expected: Expected } | null>(null)
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
  const inFlight = useRef(false)
  const current = useRef({ activeId, busy, selected, sessions, loading })
  current.current = { activeId, busy, selected, sessions, loading }

  useEffect(() => {
    let disposed = false
    setLoading(true)
    setConfirmation(null)
    void window.api.listSessions().then((rows) => {
      if (disposed) return
      setSessions(rows)
      setSelected((id) => rows.some((row) => row.id === id && row.id !== activeId) ? id : '')
    }).catch((cause: unknown) => {
      if (disposed) return
      setSessions([])
      setError(`无法读取会话列表：${cause instanceof Error ? cause.message : String(cause)}`)
    }).finally(() => { if (!disposed) setLoading(false) })
    return () => { disposed = true }
  }, [revision, activeId])

  useEffect(() => { setConfirmation(null) }, [busy])

  const available = (id: string): boolean => {
    const state = current.current
    return Boolean(id) && id === state.selected && id !== state.activeId && !state.busy && !state.loading &&
      !inFlight.current && state.sessions.some((row) => row.id === id)
  }
  const locked = busy || loading || Boolean(running)
  const canRun = !locked && selected !== activeId && sessions.some((row) => row.id === selected)
  const expected = reviewed?.sessionId === selected ? reviewed.expected : undefined
  const title = sessions.find((row) => row.id === selected)?.title || selected

  const run = async (id: string, action: 'convert' | 'export-readable' | 'rollback', snapshot?: Expected): Promise<void> => {
    if (!available(id) || (action === 'rollback' && !snapshot)) return
    inFlight.current = true
    setConfirmation(null)
    setError('')
    setNotice('')
    setResult(null)
    setRunning(action === 'export-readable' ? '等待原生保存位置并保全导出…' : action === 'rollback' ? '安全检查并回滚中…' : '安全预检、导入与核验中…')
    try {
      const response = action === 'export-readable'
        ? await window.api.exportPiSessionToFile({ sessionId: id })
        : await window.api.migratePiSession({ sessionId: id, action, ...(snapshot ? { expected: snapshot } : {}) })
      if ('cancelled' in response && response.cancelled) {
        setNotice('已取消保存，未导出文件。')
        return
      }
      if (response.sessionId !== id) throw new Error('返回会话与所选会话不一致，未采用返回结果，请保留原件检查。')
      setResult(response)
      const checked = rollbackExpectation(response)
      setReviewed(checked ? { sessionId: id, expected: checked } : null)
      if ('filePath' in response && typeof response.filePath === 'string') setNotice(`保全文件已保存：${response.filePath}`)
      if (!response.ok) setError(response.error || '安全检查未通过，请保留原件并检查结果。')
      if ((response.ok && ['converted', 'rolled-back'].includes(response.status)) || response.status === 'committed-needs-review') onChanged()
    } catch (cause) {
      setReviewed(null)
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      inFlight.current = false
      setRunning('')
    }
  }

  const request = (action: 'convert' | 'rollback'): void => {
    if (!available(selected) || (action === 'rollback' && !expected)) return
    setConfirmation({ sessionId: selected, action, ...(action === 'rollback' ? { expected } : {}) })
  }

  return (
    <details className="session-migration" style={{ padding: '8px 12px', fontSize: 12 }}>
      <summary>旧会话转换与保全</summary>
      <p>仅操作未打开的会话。转换不会自动打开或重放历史；请先保全导出，再明确选择转换。</p>
      <label>
        选择未打开的会话
        <Select aria-label="迁移会话" value={selected === activeId ? '' : selected} disabled={locked} style={{ display: 'block', width: '100%', margin: '6px 0' }} onChange={(event) => {
          if (inFlight.current || current.current.busy) return
          setSelected(event.target.value)
          setConfirmation(null)
          setResult(null)
          setReviewed(null)
          setNotice('')
          setError('')
        }}>
          <option value="">{loading ? '正在读取…' : '请选择会话'}</option>
          {sessions.filter((row) => row.id !== activeId).map((row) => <option key={row.id} value={row.id}>{row.title || '未命名会话'} · {row.id}</option>)}
        </Select>
      </label>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        <button disabled={!canRun} onClick={() => request('convert')}>转换旧会话</button>
        <button disabled={!canRun} onClick={() => void run(selected, 'export-readable')}>保全导出…</button>
        <button disabled={!canRun || !expected} onClick={() => request('rollback')}>安全回滚</button>
      </div>
      <p>回滚只接受最近转换或导出检查的版本与指纹；若已有新增历史，后端会拒绝覆盖。无完整核验结果时不可回滚。</p>
      {busy && <p role="status">工作台忙碌中，请结束当前任务后操作。</p>}
      {running && <p role="status">{running}</p>}
      {confirmation && confirmation.sessionId === selected && selected !== activeId && !busy && (
        <div role="alertdialog" aria-label={confirmation.action === 'convert' ? '确认转换旧会话' : '确认安全回滚'}>
          <p>{confirmation.action === 'convert'
            ? `确认将「${title}」转换为新会话格式？原始文件将保留，转换失败时不会自动覆盖原件或重放历史。`
            : `确认回滚「${title}」？仅在当前版本与核验指纹一致且没有新增历史时恢复旧格式；保留新格式历史及回滚前原件，任何不一致均拒绝。`}</p>
          <button disabled={!canRun} onClick={() => void run(confirmation.sessionId, confirmation.action, confirmation.expected)}>{confirmation.action === 'convert' ? '确认转换' : '确认回滚'}</button>
          <button disabled={Boolean(running)} onClick={() => setConfirmation(null)}>取消</button>
        </div>
      )}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{error} 请保留原件；不要手动覆盖或删除历史。</p>}
      {result && (
        <div aria-label="迁移结果" style={{ overflowWrap: 'anywhere' }}>
          <p>{STATUS[result.status]} · 阶段：{PHASE[result.phase]} · 会话：{result.sessionId}</p>
          {result.code && <p>错误代码：{result.code}</p>}
          {result.requiresReopen && <p>需要手动重新打开会话；本入口不会切换当前会话。</p>}
          {result.hostRev !== undefined && <p>主记录版本：{result.hostRev}</p>}
          {result.hostSha256 && <p>主记录指纹：{result.hostSha256}</p>}
          {result.sdk && <p>历史指纹：{result.sdk.sha256}<br />原件指纹：{result.sdk.originalSha256 || '未提供'}</p>}
          <p>原件与保全说明</p>
          <ul>{result.preservation.map((item, index) => <li key={index}>{item}</li>)}</ul>
          <p>限制与待检查内容</p>
          <ul>{result.limitations.map((item, index) => <li key={index}>{item}</li>)}</ul>
        </div>
      )}
    </details>
  )
}
