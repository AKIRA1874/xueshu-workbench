import { app, utilityProcess } from 'electron'
import path from 'path'
import { randomUUID } from 'crypto'
import { RemoteCodemodeSandbox, type CodemodeRemote, type CodemodeRemoteReply, type CodemodeTool } from '@earendil-works/pi-codemode'

/** One bounded VM transport per batch. Nested calls still execute through the injected host policy. */
export function createUtilityCodemodeSandbox(tools: CodemodeTool[], timeoutMs = 30_000): RemoteCodemodeSandbox {
  const entry = path.join(app.getAppPath(), 'out', 'main', 'utility', 'codemode.js')
  let child: Electron.UtilityProcess | null = null
  const exchanges = new Map<string, (messages: unknown[]) => Promise<CodemodeRemoteReply>>()
  const waiters = new Map<string, { resolve: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>()
  const settle = (id: string, error?: Error): void => {
    const waiter = waiters.get(id)
    exchanges.delete(id); waiters.delete(id)
    if (!waiter) return
    clearTimeout(waiter.timer)
    if (error) waiter.reject(error)
    else waiter.resolve()
  }
  const stop = (): void => {
    const proc = child; child = null
    for (const id of [...waiters.keys()]) settle(id, new Error('代码沙箱已关闭或取消'))
    proc?.kill()
  }
  const ensureChild = (): Electron.UtilityProcess => {
    if (child) return child
    const proc = utilityProcess.fork(entry, [], { stdio: 'pipe' })
    child = proc
    proc.on('message', async (message: any) => {
      const id = String(message?.id ?? '')
      if (message?.type === 'exchange') {
        try {
          const exchange = exchanges.get(id)
          const reply = exchange ? await exchange(message.messages ?? []) : ({ type: 'stop' } as CodemodeRemoteReply)
          if (child === proc) proc.postMessage({ type: 'reply', id, reply })
        } catch (error) {
          settle(id, new Error(`嵌套工具传输失败：${String((error as Error)?.message ?? error)}`))
          stop()
        }
      } else if (message?.type === 'done' || message?.type === 'failed') {
        settle(id, message.type === 'failed' ? new Error(String(message.error ?? 'utility 执行失败')) : undefined)
      }
    })
    proc.on('exit', () => {
      if (child !== proc) return
      child = null
      for (const id of [...waiters.keys()]) settle(id, new Error('utility process 已退出'))
    })
    return proc
  }
  const remote: CodemodeRemote = {
    execute: (request, exchange) => new Promise<void>((resolve, reject) => {
      const proc = ensureChild(), id = randomUUID()
      const timer = setTimeout(() => { settle(id, new Error('代码沙箱超时')); stop() }, Math.max(timeoutMs + 5000, 10_000))
      timer.unref?.()
      exchanges.set(id, exchange as never)
      waiters.set(id, { resolve, reject, timer })
      try { proc.postMessage({ type: 'execute', id, request }) }
      catch (error) { settle(id, error as Error); stop() }
    })
  }
  const sandbox = new RemoteCodemodeSandbox({ tools, timeoutMs, interruptBudget: 200_000, memoryLimitBytes: 32 * 1024 * 1024, remote: () => remote })
  const close = sandbox.close.bind(sandbox)
  sandbox.close = async () => { try { await close() } finally { stop() } }
  return sandbox
}
