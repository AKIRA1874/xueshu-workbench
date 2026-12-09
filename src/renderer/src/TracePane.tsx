import { useEffect, useRef, useState } from 'react'
import type { TraceSummary } from './types'

/** 最近几轮 trace：只看结构，不看正文 */
export default function TracePane(): React.JSX.Element {
  const [rows, setRows] = useState<TraceSummary[] | null>(null)
  const [rt, setRt] = useState<{ piVersion: string; telemetrySchema?: number; overflowPatterns: string[] } | null>(null)
  const [inspect, setInspect] = useState<{
    systemPrompt: string
    model: string
    tools: string[]
    allTools: { name: string; label: string; enabled: boolean }[]
    messages: number
    pendingToolCalls: number
    isStreaming: boolean
    queue: { queued: number; preview: string }
  } | null>(null)
  const [sectionName, setSectionName] = useState('workbench:extra')
  const [sectionText, setSectionText] = useState('')
  const [batchText, setBatchText] = useState('')
  const [batchOut, setBatchOut] = useState('')
  const [batchId, setBatchId] = useState<string | null>(null)
  const batchOwner = useRef<string | null>(null)
  const [jobs, setJobs] = useState<Awaited<ReturnType<typeof window.api.jobs>>>([])
  const [metrics, setMetrics] = useState<{ turns: number; tools: number; errors: number; input: number; output: number; cost: number } | null>(null)
  const [diag, setDiag] = useState<{ at: number; kind: string; payload: unknown }[]>([])
  const load = async (): Promise<void> => {
    setRows(await window.api.traces())
    setRt(await window.api.runtimeInfo())
    setInspect(await window.api.inspect())
    setJobs(await window.api.jobs())
    setMetrics(await window.api.metrics())
    setDiag(await window.api.diagnostics())
  }
  useEffect(() => {
    void load()
  }, [])
  if (!rows) return <div className="set-hint">正在读取 trace…</div>
  return (
    <>
      <div className="set-row">
        <div className="set-row-head">
          <div className="set-label">最近运行</div>
          <div className="set-hint">每轮对话一个 trace，含工具次数、错误数和总耗时；不记录正文</div>
        </div>
        <div className="set-control">
          <button className="btn ghost" onClick={() => void load()}>
            刷新
          </button>
        </div>
      </div>
      {inspect && (
        <div className="set-row">
          <div className="set-row-head">
            <div className="set-label">当前会话</div>
            <div className="set-hint">
              {inspect.model} · {inspect.messages} 条消息 · {inspect.tools.length} 个工具 · 待执行 {inspect.pendingToolCalls} ·{' '}
              {inspect.isStreaming ? '运行中' : '空闲'} · 队列 {inspect.queue.queued}
            </div>
          </div>
          <div className="set-control">
            <textarea
              readOnly
              rows={8}
              value={inspect.systemPrompt}
              style={{ width: '100%', padding: '8px 10px', fontFamily: 'ui-monospace, monospace', fontSize: 11 }}
            />
            <div className="set-hint" style={{ marginTop: 6 }}>
              工具：{inspect.tools.join('、') || '无'}
            </div>
          </div>
        </div>
      )}
      {metrics && (
        <div className="set-row">
          <div className="set-row-head">
            <div className="set-label">指标</div>
            <div className="set-hint">
              {metrics.turns} 轮 · {metrics.tools} 次工具 · {metrics.errors} 个错误 · 输入 {metrics.input} token · 输出{' '}
              {metrics.output} token · 估算 ${metrics.cost.toFixed(4)}
            </div>
          </div>
          <div className="set-control">
            <button
              className="btn ghost"
              onClick={async () => {
                const res = await window.api.exportMetrics()
                setBatchOut(`指标已导出：${res.path}`)
              }}
            >
              导出指标
            </button>
          </div>
        </div>
      )}
      {inspect && (
        <div className="set-row">
          <div className="set-row-head">
            <div className="set-label">会话工具开关</div>
            <div className="set-hint">停用后 Agent 会把工具差异作为 system 消息告诉模型；下一条消息生效</div>
          </div>
          <div className="set-control">
            <div className="set-inline" style={{ flexWrap: 'wrap', gap: 10 }}>
              {inspect.allTools.map((tool) => (
                <label key={tool.name} className="set-inline" title={tool.label}>
                  <input
                    type="checkbox"
                    checked={tool.enabled}
                    onChange={async (e) => {
                      await window.api.setToolEnabled(tool.name, e.target.checked)
                      setInspect(await window.api.inspect())
                    }}
                  />
                  <span className="set-hint">{tool.name}</span>
                </label>
              ))}
            </div>
          </div>
        </div>
      )}
      {inspect && (
        <div className="set-row">
          <div className="set-row-head">
            <div className="set-label">提示词 section</div>
            <div className="set-hint">按名字追加/替换系统提示词段；留空内容表示移除该段</div>
          </div>
          <div className="set-control">
            <div className="set-inline">
              <input value={sectionName} onChange={(e) => setSectionName(e.target.value)} placeholder="section 名称" />
              <button
                className="btn ghost"
                onClick={async () => {
                  await window.api.setSection(sectionName, sectionText.trim() ? sectionText : null)
                  setInspect(await window.api.inspect())
                }}
              >
                应用
              </button>
            </div>
            <textarea
              rows={4}
              value={sectionText}
              onChange={(e) => setSectionText(e.target.value)}
              placeholder="例如：本轮只做审稿，不要改文件。"
              style={{ width: '100%', marginTop: 8, padding: '8px 10px' }}
            />
          </div>
        </div>
      )}
      <div className="set-row">
        <div className="set-row-head">
          <div className="set-label">延迟任务</div>
          <div className="set-hint">provider 返回 deferred 后落盘；运行中的任务可以直接取消</div>
        </div>
        <div className="set-control">
          {jobs.length === 0 && <span className="set-hint">没有延迟任务</span>}
          {jobs.map((job) => (
            <div key={job.id} className="set-inline" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
              <span className="set-hint">
                {job.status} · {job.provider}/{job.model} · {new Date(job.createdAt).toLocaleString()}
              </span>
              {job.status === 'waiting' && (
                <button
                  className="btn ghost"
                  onClick={async () => {
                    const res = await window.api.cancelJob(job.id)
                    setBatchOut(res.ok ? '已取消延迟任务' : res.error ?? '取消失败')
                    setJobs(await window.api.jobs())
                  }}
                >
                  取消
                </button>
              )}
              {job.status === 'waiting' && (
                <button
                  className="btn ghost"
                  onClick={async () => {
                    const res = await window.api.resumeJob(job.id)
                    setBatchOut(res.ok ? `已恢复：${res.result ?? ''}` : res.error ?? '恢复失败')
                    setJobs(await window.api.jobs())
                  }}
                >
                  恢复
                </button>
              )}
            </div>
          ))}
        </div>
      </div>
      <div className="set-row">
        <div className="set-row-head">
          <div className="set-label">批量任务</div>
          <div className="set-hint">每行一个提示词，独立上下文顺序执行，共享文稿任务预算</div>
        </div>
        <div className="set-control">
          <textarea
            rows={4}
            value={batchText}
            onChange={(e) => setBatchText(e.target.value)}
            placeholder={'总结这篇文章的贡献\n列出三条审稿意见'}
            style={{ width: '100%', padding: '8px 10px' }}
          />
          <div className="set-inline" style={{ marginTop: 6 }}>
            <button
              className="btn ghost"
              disabled={Boolean(batchId)}
              onClick={async () => {
                if (batchOwner.current) return
                const prompts = batchText
                  .split('\n')
                  .map((line) => line.trim())
                  .filter(Boolean)
                if (!prompts.length) return
                const id = crypto.randomUUID()
                batchOwner.current = id
                setBatchId(id)
                setBatchOut('运行中…')
                try {
                  const rows = await window.api.batch(prompts, undefined, id)
                  setBatchOut(rows.map((r) => `【${r.prompt}】\n${r.error ?? r.text}`).join('\n\n'))
                  setMetrics(await window.api.metrics())
                } catch (error) {
                  setBatchOut(`批处理失败：${error instanceof Error ? error.message : String(error)}`)
                } finally {
                  batchOwner.current = null
                  setBatchId(null)
                }
              }}
            >
              顺序执行
            </button>
            {batchId && <button className="btn ghost" onClick={async () => {
              try {
                if (await window.api.cancelBatch(batchId) && batchOwner.current === batchId) setBatchOut('正在停止，等待当前请求结算…')
              } catch (error) {
                setBatchOut(`停止批处理失败：${error instanceof Error ? error.message : String(error)}`)
              }
            }}>停止批处理</button>}
            <button
              className="btn ghost"
              onClick={async () => {
                const res = await window.api.fauxTest()
                setBatchOut(res.ok ? `离线自测通过：${res.text}${res.tool ? `（工具 ${res.tool}）` : ''}` : `离线自测失败：${res.error}`)
              }}
            >
              离线自测
            </button>
            <button
              className="btn ghost"
              onClick={async () => {
                const res = await window.api.compatTest()
                setBatchOut(
                  res.ok
                    ? `compat 对照通过：${res.compatText}`
                    : `compat 对照失败：${res.error ?? `compat=${res.compatText} models=${res.modelsText}`}`
                )
              }}
            >
              compat 对照
            </button>
            <button
              className="btn ghost"
              onClick={async () => {
                const res = await window.api.codemodeTest()
                setBatchOut(res.ok ? `代码沙箱通过：${res.text}` : `代码沙箱失败：${res.error ?? res.text}`)
              }}
            >
              代码沙箱自测
            </button>
          </div>
          {batchOut && (
            <pre className="set-hint" style={{ whiteSpace: 'pre-wrap', maxHeight: 180, overflow: 'auto', marginTop: 8 }}>
              {batchOut}
            </pre>
          )}
        </div>
      </div>
      <div className="set-row">
        <div className="set-row-head">
          <div className="set-label">请求诊断</div>
          <div className="set-hint">最近 payload / HTTP 响应 / provider 原始事件；敏感头已脱敏</div>
        </div>
        <div className="set-control">
          <button className="btn ghost" onClick={() => void load()}>
            刷新
          </button>
          {diag.length === 0 && <span className="set-hint">还没有请求诊断</span>}
          {diag.slice(0, 12).map((row, index) => (
            <details key={`${row.at}-${index}`} style={{ marginTop: 6 }}>
              <summary className="set-hint">
                {new Date(row.at).toLocaleTimeString()} · {row.kind}
              </summary>
              <pre className="set-hint" style={{ whiteSpace: 'pre-wrap', maxHeight: 220, overflow: 'auto' }}>
                {JSON.stringify(row.payload, null, 2)}
              </pre>
            </details>
          ))}
        </div>
      </div>
      {rt && (
        <div className="set-row">
          <div className="set-row-head">
            <div className="set-label">运行时</div>
            <div className="set-hint">pi-ai {rt.piVersion}；遥测 schema v{rt.telemetrySchema ?? '-'}；溢出识别规则 {rt.overflowPatterns.length} 条</div>
          </div>
          <div className="set-control">
            <span className="set-hint" style={{ wordBreak: 'break-all' }}>
              {rt.overflowPatterns.join('  ·  ') || '无'}
            </span>
          </div>
        </div>
      )}
      {rows.length === 0 && <div className="set-hint">还没有 trace，发一轮对话后再来看。</div>}
      {rows.map((r) => (
        <div className="set-row" key={`${r.sessionId}-${r.at}`}>
          <div className="set-row-head">
            <div className="set-label set-mono">{r.sessionId}</div>
            <div className="set-hint">
              {new Date(r.at).toLocaleString()} · {r.spans} span · {r.tools} 次工具 · {(r.durationMs / 1000).toFixed(1)}s
            </div>
          </div>
          <div className="set-control">
            <span className={`diag-pill ${r.errors > 0 ? 'bad' : 'ok'}`}>{r.errors > 0 ? `${r.errors} 个错误` : '无错误'}</span>
          </div>
        </div>
      ))}
    </>
  )
}
