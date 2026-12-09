import { loadQuickJSWasm, serveCodemodeRemote, type CodemodeRemoteReply } from '@earendil-works/pi-codemode'

/**
 * Electron utility process：只跑 QuickJS VM，不接触文件系统与网络。
 * 工具调用通过 parentPort 回到主进程，由主进程执行并经过 beforeToolCall/afterToolCall。
 * 这样脚本死循环不会卡住主进程。
 */

const port = (process as unknown as { parentPort?: { on: Function; postMessage: Function } }).parentPort
const pending = new Map<string, (reply: CodemodeRemoteReply) => void>()

async function main(): Promise<void> {
  if (!port) throw new Error('utility process 缺少 parentPort')
  const wasm = await loadQuickJSWasm()
  port.on('message', async (event: { data?: any }) => {
    const msg = event?.data
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'reply') {
      const resolve = pending.get(String(msg.id))
      pending.delete(String(msg.id))
      resolve?.(msg.reply ?? null)
      return
    }
    if (msg.type !== 'execute') return
    const id = String(msg.id)
    try {
      await serveCodemodeRemote(
        msg.request,
        (messages) =>
          new Promise<CodemodeRemoteReply>((resolve) => {
            pending.set(id, resolve)
            port.postMessage({ type: 'exchange', id, messages })
          }),
        { wasm, maxInterruptBudget: 200_000, maxMemoryLimitBytes: 32 * 1024 * 1024 }
      )
      port.postMessage({ type: 'done', id })
    } catch (err) {
      port.postMessage({ type: 'failed', id, error: String((err as Error)?.message ?? err) })
    }
  })
}

void main()
