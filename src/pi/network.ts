import { getGlobalDispatcher, ProxyAgent, setGlobalDispatcher } from 'undici'

let baseline = getGlobalDispatcher()
let applied = ''

/**
 * 给主进程的 fetch 加 HTTP/HTTPS 代理。pi 的云端 provider 与自建端点都走 fetch，
 * 所以在这里换全局 dispatcher 就够了；空字符串恢复系统原有 dispatcher。
 */
export function applyProxy(url: string | undefined, log?: (line: string) => void): void {
  const clean = String(url ?? '').trim()
  if (clean === applied) return
  try {
    if (clean) {
      if (!/^https?:\/\//i.test(clean)) throw new Error('代理地址必须以 http:// 或 https:// 开头')
      setGlobalDispatcher(new ProxyAgent(clean))
    } else {
      setGlobalDispatcher(baseline)
    }
    applied = clean
    log?.(clean ? `已启用 HTTP 代理 ${clean}` : '已关闭 HTTP 代理')
  } catch (err) {
    log?.(`代理设置失败：${err instanceof Error ? err.message : String(err)}`)
  }
}
