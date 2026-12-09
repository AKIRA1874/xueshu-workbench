import type { AgentTool } from '@earendil-works/pi-agent-core'
import type { Tool, ToolCall } from '@earendil-works/pi-ai'
import {
  contentText,
  parseJsonWithRepair,
  parseStreamingJson,
  parseToolCallArguments,
  repairJson,
  ToolCallArgumentsStream,
  validateToolArguments,
  validateToolCall
} from '@earendil-works/pi-ai'
import { StringEnum } from '@earendil-works/pi-ai'

/**
 * 工具入口的统一容错层：
 * - 模型把 JSON 写坏时先 repair，再 parse；
 * - 流式参数用 ToolCallArgumentsStream 增量解析；
 * - 直接调用工具时复用 pi-ai 的 validateToolCall / validateToolArguments。
 * 这样 Agent 内部校验和外部批处理/测试走的是同一套规则。
 */

export interface ParsedArgs {
  value: Record<string, unknown>
  repaired: boolean
  error?: string
}

export function parseArgsLoose(raw: string | undefined): ParsedArgs {
  if (!raw || !raw.trim()) return { value: {}, repaired: false }
  try {
    const value = JSON.parse(raw) as unknown
    return {
      value: value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {},
      repaired: false
    }
  } catch (first) {
    const repaired = repairJson(raw)
    try {
      const value = parseJsonWithRepair<unknown>(repaired)
      return {
        value: value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {},
        repaired: repaired !== raw
      }
    } catch {
      return { value: {}, repaired: false, error: String((first as Error)?.message ?? first) }
    }
  }
}

export function parseFinishedCall(call: ToolCall): Pick<ToolCall, 'arguments' | 'argumentsError'> {
  return parseToolCallArguments(
    typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {})
  )
}

export function parsePartialArgs(delta: string, stream?: ToolCallArgumentsStream): Record<string, unknown> {
  if (stream) return stream.append(delta)
  return parseStreamingJson<Record<string, unknown>>(delta)
}

export function validateDirectCall(tools: Tool[], call: ToolCall): unknown {
  return validateToolCall(tools, call)
}

export function validateDirectArguments(tool: Tool, call: ToolCall): unknown {
  return validateToolArguments(tool, call)
}

/** 工具结果转成模型可读文本，长度由调用方决定 */
export function resultText(result: { content?: readonly unknown[] }): string {
  return contentText(result.content as never, '\n').trim()
}

/** 统一生成字符串枚举 schema，Google/OpenAI 都接受 */
export function enumParam<T extends readonly string[]>(
  values: T,
  options?: { description?: string; default?: T[number] }
): ReturnType<typeof StringEnum<T>> {
  return StringEnum(values, options)
}

/** 便于主进程诊断：把 AgentTool 转成轻量描述 */
export function describeTools(tools: readonly AgentTool<any>[]): { name: string; label: string; replay: string }[] {
  return tools.map((tool) => ({
    name: tool.name,
    label: tool.label,
    replay: tool.replay ?? 'never'
  }))
}
