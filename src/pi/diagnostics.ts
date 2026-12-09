import { promises as fs } from 'fs'
import path from 'path'
import { dataDir } from '../main/config'

/** 请求诊断与错误边界共用请求范围的脱敏；不处理模型正常回答。 */
const SECRET_KEYS = /authorization|api[-_]?key|token|cookie|secret|password|(?:^|[-_])key(?:$|[-_])/i

export function createRequestRedactor(...sources: unknown[]) {
  const secrets = new Set<string>()
  const add = (value: unknown): void => {
    if (!value || typeof value !== 'object') return
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEYS.test(key) && typeof item === 'string' && item) {
        secrets.add(item)
        const credential = item.match(/^(?:Bearer|Basic)\s+(.+)$/i)?.[1]
        if (credential) secrets.add(credential)
      } else if (item && typeof item === 'object') add(item)
    }
  }
  sources.forEach(add)
  const text = (value: unknown): string => {
    let result = String(value instanceof Error ? value.message : value)
    for (const secret of [...secrets].sort((a, b) => b.length - a.length)) result = result.split(secret).join('[redacted]')
    return result
  }
  const value = <T>(input: T): T => {
    const visit = (item: unknown): unknown => {
      if (typeof item === 'string') return text(item)
      if (Array.isArray(item)) return item.map(visit)
      if (item && typeof item === 'object') {
        const entries = item instanceof Error ? { name: item.name, message: item.message, stack: item.stack, cause: item.cause } : item
        return Object.fromEntries(Object.entries(entries).map(([key, nested]) => [text(key), SECRET_KEYS.test(key) && typeof nested === 'string' ? '[redacted]' : visit(nested)]))
      }
      return item
    }
    return visit(input) as T
  }
  return { add, text, value }
}
export type RequestRedactor = ReturnType<typeof createRequestRedactor>

/** Provider partials share mutable output objects; copy their metadata before delivery. */
export function redactStreamEvent<T extends { type: string; partial?: unknown; message?: unknown }>(event: T, request: RequestRedactor): T {
  if (event.type === 'error') return request.value(event)
  const message = (input: unknown): unknown => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return input
    const { content, ...metadata } = input as Record<string, unknown>
    return { ...request.value(metadata), ...(Object.hasOwn(input, 'content') ? { content: structuredClone(content) } : {}) }
  }
  return { ...event,
    ...(event.partial ? { partial: message(event.partial) } : {}),
    ...(event.type === 'done' && event.message ? { message: message(event.message) } : {}) }
}

function redact(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[deep]'
  if (Array.isArray(value)) return value.slice(0, 40).map((item) => redact(item, depth + 1))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEYS.test(key) ? '[redacted]' : redact(val, depth + 1)
    }
    return out
  }
  if (typeof value === 'string' && value.length > 2000) return `${value.slice(0, 2000)}…`
  return value
}

function file(): string {
  return path.join(dataDir(), 'pi', 'diagnostics.jsonl')
}

export async function logDiagnostic(kind: string, payload: unknown, request?: RequestRedactor): Promise<void> {
  try {
    // Remove embedded credentials before truncation can leave a partial secret in the file.
    const safe = redact((request ?? createRequestRedactor(payload)).value(payload))
    await fs.mkdir(path.dirname(file()), { recursive: true })
    await fs.appendFile(
      file(),
      `${JSON.stringify({ at: Date.now(), kind, payload: safe })}\n`,
      'utf-8'
    )
  } catch {
    /* 诊断写不进去不影响请求 */
  }
}

export interface DiagnosticRow {
  at: number
  kind: string
  payload: unknown
}

export async function recentDiagnostics(limit = 30): Promise<DiagnosticRow[]> {
  try {
    const raw = await fs.readFile(file(), 'utf-8')
    return raw
      .split('\n')
      .filter(Boolean)
      .slice(-Math.max(1, limit))
      .map((line) => JSON.parse(line) as DiagnosticRow)
      .reverse()
  } catch {
    return []
  }
}
