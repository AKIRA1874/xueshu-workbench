import { promises as fs } from 'fs'
import path from 'path'
import type { InMemoryTelemetryContext } from '@earendil-works/pi-telemetry'
import { dataDir } from '../main/config'

/**
 * 把一次会话的 trace 落成 JSONL：一轮一个文件，出问题能回看模型/工具时序。
 * 只记结构化的工具名、耗时、token，不记正文。
 */
export async function flushTrace(telemetry: InMemoryTelemetryContext, sessionId: string, since = 0): Promise<number> {
  try {
    const spans = telemetry.getSpans()
    const fresh = spans.slice(since)
    if (fresh.length === 0) return spans.length
    const dir = path.join(dataDir(), 'pi', 'traces')
    await fs.mkdir(dir, { recursive: true })
    const file = path.join(dir, `${sessionId}.jsonl`)
    await fs.appendFile(file, `${JSON.stringify({ at: Date.now(), sessionId, spans: fresh })}\n`, 'utf-8')
    return spans.length
  } catch {
    /* trace 写不进去不影响对话 */
    return since
  }
}

export interface TraceSummary {
  sessionId: string
  at: number
  spans: number
  errors: number
  tools: number
  durationMs: number
}

/** 读最近几轮 trace 的摘要，给诊断面板用；不返回 prompt/正文 */
export async function recentTraces(limit = 8): Promise<TraceSummary[]> {
  const dir = path.join(dataDir(), 'pi', 'traces')
  let files: string[] = []
  try {
    files = (await fs.readdir(dir)).filter((f) => f.endsWith('.jsonl'))
  } catch {
    return []
  }
  const rows: TraceSummary[] = []
  for (const file of files) {
    try {
      const raw = await fs.readFile(path.join(dir, file), 'utf-8')
      const lines = raw.trim().split('\n').filter(Boolean)
      const line = lines[lines.length - 1]
      if (!line) continue
      const parsed = JSON.parse(line) as {
        at?: number
        sessionId?: string
        spans?: Array<{ startedMs?: number; endedMs?: number; status?: { status?: string }; events?: Array<{ name?: string }> }>
      }
      const spans = parsed.spans ?? []
      const starts = spans.map((s) => s.startedMs).filter((n): n is number => typeof n === 'number')
      const ends = spans.map((s) => s.endedMs).filter((n): n is number => typeof n === 'number')
      rows.push({
        sessionId: parsed.sessionId ?? file.replace(/\.jsonl$/, ''),
        at: parsed.at ?? 0,
        spans: spans.length,
        errors: spans.filter((s) => s.status?.status === 'error').length,
        tools: spans.reduce((n, s) => n + (s.events ?? []).filter((e) => e.name === 'tool.start').length, 0),
        durationMs: starts.length && ends.length ? Math.max(...ends) - Math.min(...starts) : 0
      })
    } catch {
      /* 单个 trace 坏了跳过 */
    }
  }
  return rows.sort((a, b) => b.at - a.at).slice(0, limit)
}
