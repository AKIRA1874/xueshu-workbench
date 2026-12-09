import { promises as fs } from 'fs'
import path from 'path'
import {
  createTypedMetrics,
  defineTelemetrySchema,
  InMemoryTelemetryContext,
  NOOP_TELEMETRY_CONTEXT,
  NOOP_TELEMETRY_METRICS,
  type MetricQuery,
  type TelemetryContext,
  type TelemetryMetrics,
  type TraceQuery
} from '@earendil-works/pi-telemetry'
import { dataDir } from '../main/config'

/**
 * 学术工作台自己的指标层。
 * 根 context 常驻内存；遥测关闭时切换到 NOOP_*，调用点不用分支。
 * 指标与 trace 分开存：trace 看单轮瀑布，metrics 看累计成本/耗时。
 */

const SCHEMA = defineTelemetrySchema({
  version: 1,
  spans: {
    'workbench.turn': {
      description: '一轮对话/论文/翻译任务',
      parents: { kind: 'any' },
      startAttributes: {
        task: { type: 'string', required: true },
        model: { type: 'string', required: false }
      },
      endAttributes: {
        stop: { type: 'string' },
        'usage.input': { type: 'number' },
        'usage.output': { type: 'number' },
        'cost.total': { type: 'number' }
      },
      events: {
        'workbench.tool': { description: '一次工具调用', attributes: {} }
      },
      status: { default: 'ok', errorWhen: '任务以 error 结束' }
    }
  },
  metrics: {
    'workbench.turns': {
      kind: 'counter',
      description: '任务轮数',
      attributes: { task: { type: 'string', required: true } }
    },
    'workbench.tokens': {
      kind: 'counter',
      description: 'token 用量',
      unit: 'token',
      attributes: {
        task: { type: 'string', required: true },
        direction: { type: 'string', required: true, values: ['input', 'output', 'cacheRead', 'cacheWrite'] }
      }
    },
    'workbench.tool.calls': {
      kind: 'counter',
      description: '工具调用次数',
      attributes: {
        tool: { type: 'string', required: true },
        outcome: { type: 'string', required: true, values: ['ok', 'error'] }
      }
    },
    'workbench.tool.ms': {
      kind: 'histogram',
      description: '工具耗时',
      unit: 'ms',
      boundaries: [10, 50, 100, 500, 1000, 5000, 30000],
      attributes: { tool: { type: 'string', required: true } }
    }
  }
} as never)

export interface MetricsSnapshot {
  turns: number
  tools: number
  errors: number
  input: number
  output: number
  cost: number
}

let enabled = true
let root: InMemoryTelemetryContext | null = enabled ? new InMemoryTelemetryContext() : null

function context(): TelemetryContext {
  return root ?? (NOOP_TELEMETRY_CONTEXT as TelemetryContext)
}

function instruments(): TelemetryMetrics {
  return (root?.metrics ?? NOOP_TELEMETRY_METRICS) as TelemetryMetrics
}

function typed(): ReturnType<typeof createTypedMetrics> {
  // pi-telemetry 这一版收的是 schema 元组，不是单个 schema；传对象会在 for..of 处抛
  // “schemas is not iterable”，导致整轮 prompt 直接失败
  return createTypedMetrics(instruments(), [SCHEMA] as never) as ReturnType<typeof createTypedMetrics>
}

export function setMetricsEnabled(on: boolean): void {
  enabled = on
  if (!on) root = null
  else if (!root) root = new InMemoryTelemetryContext()
}

export function metricsContext(): TelemetryContext {
  return context()
}

export function recordTurn(input: {
  task: string
  model?: string
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } }
  error?: string
}): void {
  if (!enabled) return
  const m = typed() as any
  m.counter('workbench.turns').add(1, { task: input.task } as never)
  const usage = input.usage
  if (usage) {
    const directions: [string, number][] = [
      ['input', usage.input ?? 0],
      ['output', usage.output ?? 0],
      ['cacheRead', usage.cacheRead ?? 0],
      ['cacheWrite', usage.cacheWrite ?? 0]
    ]
    for (const [direction, value] of directions) {
      if (value > 0) m.counter('workbench.tokens').add(value, { task: input.task, direction } as never)
    }
  }
}

export function recordTool(input: { tool: string; durationMs?: number; isError?: boolean }): void {
  if (!enabled) return
  const m = typed() as any
  m.counter('workbench.tool.calls').add(1, {
    tool: input.tool,
    outcome: input.isError ? 'error' : 'ok'
  } as never)
  if (typeof input.durationMs === 'number' && input.durationMs >= 0) {
    m.histogram('workbench.tool.ms').record(input.durationMs, { tool: input.tool } as never)
  }
}

export async function metricsSnapshot(): Promise<MetricsSnapshot> {
  if (!root) return { turns: 0, tools: 0, errors: 0, input: 0, output: 0, cost: 0 }
  const turns = await root.findMetrics({ name: 'workbench.turns' })
  const tokens = await root.findMetrics({ name: 'workbench.tokens' })
  const tools = await root.findMetrics({ name: 'workbench.tool.calls' })
  const sum = (rows: readonly { sum: number }[]): number => rows.reduce((n, r) => n + r.sum, 0)
  const totalTokens = sum(tokens)
  const turnCount = sum(turns)
  const toolCount = sum(tools)
  return {
    turns: turnCount,
    tools: toolCount,
    errors: sum(tools.filter((r) => String(r.attributes.outcome) === 'error')),
    // 当前适配器没有单独的 input/output 汇总，按方向属性拆开算
    input: sum(tokens.filter((r) => String(r.attributes.direction) === 'input')),
    output: sum(tokens.filter((r) => String(r.attributes.direction) === 'output')),
    // 粗估值：按每百万 token 3 美元，仅作诊断占位，真实成本看 costs.jsonl
    cost: (totalTokens / 1_000_000) * 3 + turnCount * 0
  }
}

export async function queryMetrics(query: MetricQuery): Promise<unknown> {
  return root ? root.findMetrics(query) : []
}

export async function queryTraces(query?: TraceQuery): Promise<unknown> {
  return root ? root.findTraces(query) : { traces: [] }
}

export async function exportMetrics(): Promise<string> {
  const dir = path.join(dataDir(), 'pi', 'metrics')
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, `metrics-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  const payload = {
    exportedAt: Date.now(),
    enabled,
    snapshot: await metricsSnapshot(),
    measurements: root?.getMetrics() ?? [],
    spans: root?.getSpans() ?? []
  }
  await fs.writeFile(file, JSON.stringify(payload, null, 2), 'utf-8')
  return file
}
