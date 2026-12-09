import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core'
import { InlineCodemodeSandbox, loadQuickJSWasm, renderDeclarations, type CodemodeResult, type CodemodeTool } from '@earendil-works/pi-codemode'
import { arr, bool, num, obj, opt, str } from '@earendil-works/pi-schema'
import { createUtilityCodemodeSandbox } from './codemodeUtility'
import { applyPolicyToolContract, isReadonlyTool } from '../engine/toolExecutor'
import { validateToolArguments } from '@earendil-works/pi-ai'
import { randomUUID } from 'crypto'

const CODE_PARAMS = obj({ code: str({ description: 'async JS函数体；tools.<只读工具名>(参数)，text()仅提交必要结论和来源；store/load为成功执行后的跨批状态。' }) })
const MAX_OUTPUT = 16_000
const MAX_STORE = 1_048_576
export interface CodemodeHost {
  execute?: (name: string, args: Record<string, unknown>, signal?: AbortSignal, id?: string) => Promise<AgentToolResult<any>>
  getStore?: () => Record<string, unknown>
  commitStore?: (store: Record<string, unknown>) => void | Promise<void>
}
function resultText(result: CodemodeResult): string {
  const out = result.output.filter((item) => item.type === 'text').map((item) => item.text).join('\n').trim()
  if (!result.ok) return `${out ? `${out}\n\n` : ''}脚本失败（${result.error.kind}）：${result.error.message}`.slice(0, MAX_OUTPUT)
  const value = result.value === undefined ? '' : JSON.stringify(result.value, null, 2)
  const text = out || value || '（无输出）'
  return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n[批处理输出已截断；请在VM内过滤/聚合后输出]` : text
}

/** Only explicitly safe replay tools. A policy executor is injected by ChatSession; never expose arbitrary tools. */
export function createRunCodeTool(tools: AgentTool<any>[], useUtility = true, host: CodemodeHost = {}): AgentTool<typeof CODE_PARAMS> {
  const safeTools = tools.filter((t) => t.replay === 'safe' && isReadonlyTool(t) && !['finish_task', 'run_code', 'academic_workflow'].includes(t.name))
  let localStore: Record<string, unknown> = {}
  return {
    name: 'run_code', label: '批量执行',
    description: `受控只读批处理：中间大数据留在VM，只输出结论及来源。30秒/32MiB/16000字符输出；store/load仅在整批成功且无工具失败时提交，失败/取消不改宿主状态。可用工具：\n${renderDeclarations({ tools: safeTools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters as Record<string, unknown>, execute: async () => undefined })) })}`,
    parameters: CODE_PARAMS,
    outputSchema: obj({ ok: bool(), calls: opt(arr(obj({ name: str(), status: str(), ms: num() }))) }),
    replay: 'safe', executionMode: 'sequential',
    execute: async (toolCallId, params, signal) => {
      let callsStarted = 0, nestedFailed = false
      const codemodeTools: CodemodeTool[] = safeTools.map((t) => ({
        name: t.name, description: t.description, inputSchema: t.parameters as Record<string, unknown>, outputSchema: t.outputSchema as Record<string, unknown> | undefined,
        execute: async (args, ctx) => {
          callsStarted++
          if (callsStarted > 128) { nestedFailed = true; throw new Error('批处理嵌套调用超过128次上限') }
          const id = `${toolCallId}/nested/${randomUUID()}`
          if (ctx.signal?.aborted || signal?.aborted) { nestedFailed = true; throw new Error('批处理已取消') }
          let res: AgentToolResult<any>
          try {
            if (host.execute) res = await host.execute(t.name, (args ?? {}) as Record<string, unknown>, ctx.signal, id)
            else {
              // Standalone/self-test mode still validates and honors the same retry/error contract.
              validateToolArguments(t, { type: 'toolCall', id, name: t.name, arguments: args ?? {} } as never)
              res = await applyPolicyToolContract(t).execute(id, (args ?? {}) as never, ctx.signal)
            }
            if (res.isError) { nestedFailed = true; throw new Error(res.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n') || '嵌套工具失败') }
            return { content: res.content, details: res.details, structuredContent: res.structuredContent, isError: false }
          } catch (error) { nestedFailed = true; throw error }
        }
      }))
      const execute = async (utility: boolean): Promise<CodemodeResult> => {
        const sandbox = utility ? createUtilityCodemodeSandbox(codemodeTools, 30_000) : new InlineCodemodeSandbox({
          wasm: loadQuickJSWasm(), timeoutMs: 30_000, interruptBudget: 200_000, memoryLimitBytes: 32 * 1024 * 1024, tools: codemodeTools
        })
        try { return await sandbox.execute(params.code, { signal, timeoutMs: 30_000, store: host.getStore?.() ?? localStore }) }
        finally { await sandbox.close() }
      }
      try {
        if (signal?.aborted) throw new Error('批处理已取消')
        let result: CodemodeResult
        let fallback = ''
        try { result = await execute(useUtility) }
        catch (error) {
          // Never replay a batch after a tool ran, a timeout, or cancellation.
          if (!useUtility || callsStarted || signal?.aborted || /超时|timeout|取消|abort/i.test(String(error))) throw error
          fallback = `utility 沙箱不可用，已在相同限制与策略下回退到进程内执行。\n`
          result = await execute(false)
        }
        if (useUtility && !result.ok && result.error.kind === 'sandbox' && !callsStarted && !signal?.aborted) {
          fallback = 'utility 沙箱不可用，已在相同限制与策略下回退到进程内执行。\n'
          result = await execute(false)
        }
        const ok = result.ok && !nestedFailed && !signal?.aborted
        if (ok && result.ok) {
          const next = Object.assign(Object.create(null), host.getStore?.() ?? localStore)
          for (const key of result.storeWrites.delete) delete next[key]
          for (const [key, value] of Object.entries(result.storeWrites.set)) next[key] = value
          if (JSON.stringify(next).length > MAX_STORE) throw new Error('批处理持久状态超过1MiB，未提交')
          if (host.commitStore) await host.commitStore(next)
          else localStore = next
        }
        return { content: [{ type: 'text' as const, text: `${fallback}${resultText(result)}${nestedFailed && result.ok ? '\n[存在失败的嵌套工具；状态未提交]' : ''}`.slice(0, MAX_OUTPUT + 100) }],
          details: { ok, calls: result.calls.map((c) => ({ name: c.name, status: c.status, ms: c.durationMs })) }, isError: !ok }
      } catch (error) {
        return { content: [{ type: 'text' as const, text: `代码沙箱失败：${String((error as Error)?.message ?? error)}` }], details: { ok: false }, isError: true }
      }
    }
  }
}
export async function runCodemodeSelfTest(): Promise<{ ok: boolean; text: string; error?: string }> {
  try {
    const res = await createRunCodeTool([], true).execute('codemode-selftest', { code: 'return 1 + 1' } as never)
    const text = res.content.map((b) => b.type === 'text' ? b.text : '').join('\n').trim()
    return { ok: !res.isError && text.includes('2'), text }
  } catch (error) { return { ok: false, text: '', error: String((error as Error)?.message ?? error) } }
}
