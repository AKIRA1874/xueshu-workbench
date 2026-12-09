import { promises as fs } from 'fs'

/**
 * 续跑前核实「被中断的步骤」（v11 A-06）。
 *
 * 应用在执行工具途中被关掉时，transcript 末尾是一条发起了工具调用、却没有结果的助手消息。
 * 直接让模型重跑可能把文件写两遍；直接假设它做完了又可能漏做。
 * 所以先按工具的真实副作用核对一遍，把结论作为工具结果补进 transcript，模型据此决定跳过还是重做。
 *
 * 只对有明确可观察结果的写文件类工具下结论，其余一律「不确定」——
 * 宁可让模型先用只读工具看一眼，也不替它猜。
 */
export type StepState = 'done' | 'not-done' | 'unknown'

export interface StepCheck {
  state: StepState
  /** 给人和模型看的核实依据 */
  detail: string
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

async function readText(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf8')
  } catch {
    return null
  }
}

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false
  )
}

export async function verifyInterruptedStep(tool: string, args: unknown): Promise<StepCheck> {
  const a = (args ?? {}) as Record<string, unknown>
  try {
    if (tool === 'write_file') {
      const file = str(a.path)
      const want = str(a.content)
      if (!file) return { state: 'unknown', detail: '调用参数里没有路径' }
      const cur = await readText(file)
      if (cur === null) return { state: 'not-done', detail: `${file} 不存在` }
      if (cur === want) return { state: 'done', detail: `${file} 的内容与要求写入的内容一致` }
      return { state: 'unknown', detail: `${file} 存在，但内容与要求写入的不一样（可能后来又被改过）` }
    }
    if (tool === 'edit_file') {
      const file = str(a.path)
      const from = str(a.old_string)
      const to = str(a.new_string)
      if (!file) return { state: 'unknown', detail: '调用参数里没有路径' }
      const cur = await readText(file)
      if (cur === null) return { state: 'not-done', detail: `${file} 不存在` }
      const hasNew = to ? cur.includes(to) : !cur.includes(from)
      const hasOld = from ? cur.includes(from) : false
      if (hasNew && !hasOld) return { state: 'done', detail: `${file} 里已经是替换后的内容` }
      if (hasOld && !hasNew) return { state: 'not-done', detail: `${file} 里还是替换前的内容` }
      return { state: 'unknown', detail: `${file} 里新旧内容同时存在或都不在，判断不了替换有没有生效` }
    }
    if (tool === 'move_file') {
      const from = str(a.source ?? a.from)
      const to = str(a.target ?? a.to)
      if (!from || !to) return { state: 'unknown', detail: '调用参数里缺少源路径或目标路径' }
      const [src, dst] = [await exists(from), await exists(to)]
      if (dst && !src) return { state: 'done', detail: `${to} 已存在，${from} 已不在原处` }
      if (src && !dst) return { state: 'not-done', detail: `${from} 还在原处，${to} 不存在` }
      return { state: 'unknown', detail: `${from} 与 ${to} ${src && dst ? '同时存在' : '都不存在'}` }
    }
    return { state: 'unknown', detail: '这一类操作没有可自动核对的结果' }
  } catch (err) {
    return { state: 'unknown', detail: `核实时出错：${String((err as Error)?.message ?? err)}` }
  }
}

/** 补进 transcript 的核实结果：模型据此跳过已完成的步骤、重做没做的步骤 */
export function stepCheckText(check: StepCheck): string {
  const head = '【系统核实】上次运行在执行这一步时被中断。'
  if (check.state === 'done') return `${head}已核对：这一步已经完成（${check.detail}）。不要重复执行，直接继续后面的内容。`
  if (check.state === 'not-done') return `${head}已核对：这一步没有生效（${check.detail}）。如果它是任务必需的，请重新执行这一步。`
  return `${head}结果不确定（${check.detail}）。请先用只读工具（read_file / list_dir）核对现状，再决定是否重做；不要盲目重复执行。`
}
