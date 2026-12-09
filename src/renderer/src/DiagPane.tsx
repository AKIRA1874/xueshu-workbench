import { useEffect, useState } from 'react'
import type { AppInfo, ChatResult } from './types'

/** 诊断：连通性、最近失败、日志尾、运行环境 */
export default function DiagPane(props: { info: AppInfo | null; testing: boolean; testResult: ChatResult | null; onTest: () => void }): React.JSX.Element {
  const [log, setLog] = useState<{ text: string; fails: string[]; total: number; path?: string } | null>(null)
  const [loading, setLoading] = useState(false)

  const load = async (): Promise<void> => {
    setLoading(true)
    const res = await window.api.diagLogs(300)
    setLoading(false)
    if (res.ok) setLog({ text: res.text, fails: res.fails, total: res.total ?? 0, path: res.path })
  }

  useEffect(() => {
    void load()
  }, [])

  return (
    <>
      <div className="set-row">
        <div className="set-row-head">
          <div className="set-label">连通性</div>
          <div className="set-hint">用当前默认模型发一条最短请求，看端点是否在线、多久回</div>
        </div>
        <div className="set-control">
          <div className="set-inline">
            <button className="btn ghost" disabled={props.testing} onClick={props.onTest}>
              {props.testing ? '测试中…' : '测试连接'}
            </button>
            {props.testResult && (
              <span className={`diag-pill ${props.testResult.ok ? 'ok' : 'bad'}`}>
                {props.testResult.ok ? `通过 · ${props.testResult.latencyMs ?? 0}ms` : `失败 · ${props.testResult.error ?? ''}`}
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="set-row">
        <div className="set-row-head">
          <div className="set-label">最近失败调用</div>
          <div className="set-hint">从日志里挑出失败、超时、被限流的记录（最多 10 条）</div>
        </div>
        <div className="set-control">
          {log?.fails.length ? (
            <div className="diag-fails">
              {log.fails.map((f, i) => (
                <div key={i} className="diag-fail">
                  {f.length > 200 ? `${f.slice(0, 200)}…` : f}
                </div>
              ))}
            </div>
          ) : (
            <div className="set-hint">{loading ? '读取中…' : '最近没有失败记录'}</div>
          )}
        </div>
      </div>

      <div className="set-row">
        <div className="set-row-head">
          <div className="set-label">日志</div>
          <div className="set-hint">{log ? `共 ${log.total} 行，这里显示最后 ${Math.min(log.total, 300)} 行` : '读取中'}</div>
        </div>
        <div className="set-control">
          <div className="set-inline">
            <button className="btn ghost sm" onClick={() => void load()} disabled={loading}>
              刷新
            </button>
            <span className="set-mono">{log?.path ?? ''}</span>
          </div>
          <pre className="diag-log">{log?.text || '（还没有日志）'}</pre>
        </div>
      </div>

      <div className="set-row">
        <div className="set-row-head">
          <div className="set-label">运行环境</div>
          <div className="set-hint">排查问题时把这几行一起发过来就够了</div>
        </div>
        <div className="set-control">
          <span className="set-mono">
            v{props.info?.version ?? '-'} · Electron {props.info?.electron ?? '-'} · Chrome {props.info?.chrome ?? '-'} · Node{' '}
            {props.info?.node ?? '-'}
          </span>
        </div>
      </div>
    </>
  )
}
