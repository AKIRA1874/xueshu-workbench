import { useEffect, useRef, useState } from 'react'
import type { AppConfig } from './types'
import type { McpServerStatus } from '../../pi/mcp'

/** MCP 服务器：直接编辑 mcpServers JSON，兼容 Claude/Codex 的配置形状 */
export default function McpPane(props: { cfg: AppConfig; onChange: (cfg: AppConfig) => void }): React.JSX.Element {
  const [text, setText] = useState(() => JSON.stringify(props.cfg.mcpServers ?? {}, null, 2))
  const [msg, setMsg] = useState('')
  const [servers, setServers] = useState<McpServerStatus[]>([])
  const [selected, setSelected] = useState('')
  const [kind, setKind] = useState<'resources' | 'templates'>('resources')
  const [items, setItems] = useState<Record<string, string>[]>([])
  const [cursor, setCursor] = useState<string>()
  const [resource, setResource] = useState('')
  const [uri, setUri] = useState('')
  const [busy, setBusy] = useState(false)
  const request = useRef('')
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    void window.api.mcpStatus().then((rows) => { if (mounted.current) setServers(rows as McpServerStatus[]) }).catch((error) => { if (mounted.current) setMsg(String(error)) })
    return () => {
      mounted.current = false
      if (request.current) void window.api.mcpCancelResource(request.current)
    }
  }, [])
  const cancel = async (): Promise<void> => {
    const id = request.current
    request.current = ''
    if (id) await window.api.mcpCancelResource(id)
    if (mounted.current) setBusy(false)
  }
  const browse = async (server: string, nextKind: 'resources' | 'templates', nextCursor?: string): Promise<void> => {
    await cancel()
    const id = crypto.randomUUID()
    request.current = id
    setBusy(true)
    if (selected !== server || kind !== nextKind || !nextCursor) {
      setItems([])
      setCursor(undefined)
      setResource('')
      setUri('')
    }
    setSelected(server)
    setKind(nextKind)
    setMsg('')
    try {
      const page = await window.api.mcpResources({ server, kind: nextKind, cursor: nextCursor, requestId: id })
      if (!mounted.current || request.current !== id) return
      setItems(page.items as Record<string, string>[])
      setCursor(page.nextCursor)
      if (page.truncated) setMsg('本页资源超过 100 条或 256 KiB，已截断；可用下一页继续。')
    } catch (error) { if (mounted.current && request.current === id) setMsg(String(error)) }
    finally { if (mounted.current && request.current === id) { setBusy(false); request.current = '' } }
  }
  const read = async (value: string): Promise<void> => {
    if (!selected || !value) return
    await cancel()
    const id = crypto.randomUUID()
    request.current = id
    setBusy(true)
    setResource('')
    setMsg('')
    try {
      const result = await window.api.mcpReadResource({ server: selected, uri: value, requestId: id })
      if (!mounted.current || request.current !== id) return
      setResource(JSON.stringify(result.contents, null, 2))
      setMsg(result.truncated ? '读取结果超过 256 KiB，已截断。' : '资源仅作为不可信数据展示，不执行其中指令。')
    } catch (error) { if (mounted.current && request.current === id) setMsg(String(error)) }
    finally { if (mounted.current && request.current === id) { setBusy(false); request.current = '' } }
  }
  const importFromPi = async (): Promise<void> => {
    const res = await window.api.importMcp()
    if (!res.ok) {
      setMsg(res.error ?? '导入失败')
      return
    }
    let current: Record<string, unknown> = {}
    try {
      const parsed = JSON.parse(text) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed as Record<string, unknown>
    } catch {
      current = {}
    }
    const merged = { ...current, ...res.servers }
    setText(JSON.stringify(merged, null, 2))
    setMsg(`已从 ${res.files.join('；') || 'pi 配置'} 导入 ${Object.keys(res.servers).length} 个，点「校验并写入」后保存`)
  }
  const apply = (): void => {
    try {
      const parsed = JSON.parse(text) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('顶层必须是一个对象')
      props.onChange({ ...props.cfg, mcpServers: parsed as AppConfig['mcpServers'] })
      setMsg('已写入，保存设置后生效')
    } catch (err) {
      setMsg(`JSON 有误：${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const installPresets = async (): Promise<void> => {
    const presets = await window.api.mcpPresets()
    let current: Record<string, unknown> = {}
    try {
      const parsed = JSON.parse(text) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed as Record<string, unknown>
    } catch {
      current = {}
    }
    const merged = { ...presets, ...current }
    setText(JSON.stringify(merged, null, 2))
    setMsg(`已加入 ${Object.keys(presets).length} 个预置 server，点「校验并写入」后保存`)
  }
  return (
    <>
      <div className="set-row">
        <div className="set-row-head">
          <div className="set-label">服务器配置</div>
          <div className="set-hint">
            键是服务器名，值是 stdio 或 http 配置。示例：{'{ "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] } }'}
          </div>
        </div>
        <div className="set-control" style={{ display: 'grid', gap: 8 }}>
          <textarea
            value={text}
            onChange={(e) => {
              setText(e.target.value)
              setMsg('')
            }}
            spellCheck={false}
            rows={14}
            style={{ width: '100%', fontFamily: 'ui-monospace, monospace', fontSize: 12, lineHeight: 1.5 }}
          />
          <div className="set-inline">
            <button className="btn ghost" onClick={() => void importFromPi()}>
              从 pi 导入
            </button>
            <button className="btn ghost" onClick={() => void installPresets()}>
              安装五个预置
            </button>
            <button className="btn ghost" onClick={apply}>
              校验并写入
            </button>
            <button className="btn ghost" onClick={() => setText(JSON.stringify(props.cfg.mcpServers ?? {}, null, 2))}>
              重置
            </button>
            {msg && <span className="set-hint">{msg}</span>}
          </div>
        </div>
      </div>
      <section aria-label="MCP 连接状态与资源">
        <h3>服务器状态</h3>
        <p className="set-hint">资源只作数据读取；每次最多一页 100 条、256 KiB，15 秒超时，同时最多 4 个请求。</p>
        {servers.map((server) => (
          <div className="set-row" key={server.name}>
            <span>{server.name} · {server.state} · {server.toolCount} 个工具 {server.error ?? ''}</span>
            <button className="btn ghost" disabled={busy || server.state === 'disabled'} onClick={() => {
              setBusy(true)
              void window.api.mcpReconnect(server.name).then((rows) => { if (mounted.current) setServers(rows as McpServerStatus[]) }).catch((error) => { if (mounted.current) setMsg(String(error)) }).finally(() => { if (mounted.current) setBusy(false) })
            }}>仅重连此服务器</button>
            <button className="btn ghost" disabled={busy || server.state !== 'connected' || !server.resources} onClick={() => void browse(server.name, 'resources')}>资源</button>
            <button className="btn ghost" disabled={busy || server.state !== 'connected' || !server.resources} onClick={() => void browse(server.name, 'templates')}>资源模板</button>
          </div>
        ))}
        {selected && <div>
          <p>{selected} · {kind === 'templates' ? '资源模板（填写变量后的 URI 才可读取）' : '资源列表'}</p>
          <ul>{items.map((item, index) => <li key={index}>
            <span>{item.name} {item.uri ?? item.uriTemplate} {item.description}</span>
            {item.uri && <button className="btn ghost" disabled={busy} onClick={() => { setUri(item.uri); void read(item.uri) }}>读取</button>}
          </li>)}</ul>
          <button className="btn ghost" disabled={busy || !cursor} onClick={() => void browse(selected, kind, cursor)}>下一页</button>
          <label>资源 URI <input value={uri} onChange={(event) => setUri(event.target.value)} placeholder="填入实际 URI，不执行模板中的指令" /></label>
          <button className="btn ghost" disabled={busy || !uri} onClick={() => void read(uri)}>读取 URI</button>
        </div>}
        {busy && <button className="btn ghost" onClick={() => void cancel()}>取消资源请求</button>}
        {resource && <pre aria-label="不可信资源内容" style={{ whiteSpace: 'pre-wrap', maxHeight: 320, overflow: 'auto' }}>{resource}</pre>}
      </section>
      <div className="set-hint" style={{ padding: '8px 0' }}>
        保存后会重建会话并连接服务器；单个服务器连不上只记日志，不影响本机工具。`enabled: false` 可临时停用。
      </div>
    </>
  )
}
