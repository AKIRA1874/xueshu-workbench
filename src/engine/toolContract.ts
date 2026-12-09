/**
 * 工具契约：schema 之外还要有时间、重试、幂等、失败归一。
 *
 * - 只读工具可以重试一次；写/改/移绝不自动重试，避免“第一次其实落盘了、
 *   第二次又写一遍”的重复副作用。
 * - 读工具可设超时；写工具不设超时，因为 Promise.race 取消不了已经 commit 的写。
 * - execute 抛出的异常统一转成 isError 结果，模型能看见原因，界面不会白屏。
 */
import { fail } from '../shared/toolResult.ts'

export interface ToolContract {
  /** 0 = 不设超时（写工具必须是 0） */
  timeoutMs: number
  retries: number
  idempotent: boolean
  sideEffect: boolean
}

const READ: ToolContract = { timeoutMs: 30_000, retries: 1, idempotent: true, sideEffect: false }
const SEARCH: ToolContract = { timeoutMs: 60_000, retries: 1, idempotent: true, sideEffect: false }
const WRITE: ToolContract = { timeoutMs: 0, retries: 0, idempotent: false, sideEffect: true }
const LONG: ToolContract = { timeoutMs: 0, retries: 0, idempotent: false, sideEffect: true }

const CONTRACTS: Record<string, ToolContract> = {
  read_file: READ,
  read_context_source: READ,
  load_skill: READ,
  academic_list: READ,
  academic_read: READ,
  academic_library_search: SEARCH,
  academic_verify_artifact: READ,
  academic_workflow_read: READ,
  read_image: READ,
  list_dir: READ,
  search_text: SEARCH,
  search: SEARCH,
  write_file: WRITE,
  edit_file: WRITE,
  move_file: WRITE,
  run_code: LONG,
  generate_image: LONG,
  finish_task: { timeoutMs: 0, retries: 0, idempotent: true, sideEffect: false },
  todo_write: { timeoutMs: 0, retries: 0, idempotent: true, sideEffect: false }
}

export function contractFor(name: string): ToolContract {
  return CONTRACTS[name] ?? WRITE
}

/** 统一包一层；不改变 schema、label、description 等模型可见字段。 */
export function applyToolContract<T extends { name: string; execute: (...args: any[]) => Promise<any> }>(
  tool: T
): T {
  const contract = contractFor(tool.name)
  return {
    ...tool,
    execute: async (...args: any[]) => {
      let last: any = null
      for (let attempt = 0; attempt <= contract.retries; attempt += 1) {
        try {
          const run = Promise.resolve().then(() => tool.execute(...args))
          if (contract.timeoutMs > 0) {
            let timer: NodeJS.Timeout | undefined
            const timeout = new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error(`工具 ${tool.name} 超过 ${contract.timeoutMs}ms`)), contract.timeoutMs)
            })
            try {
              last = await Promise.race([run, timeout])
            } finally {
              if (timer) clearTimeout(timer)
            }
          } else {
            last = await run
          }
          if (!last?.isError || attempt >= contract.retries) return last
        } catch (err) {
          last = fail(`工具 ${tool.name} 失败：${String((err as Error)?.message ?? err)}`)
          if (attempt >= contract.retries) return last
        }
      }
      return last
    }
  } as T
}
