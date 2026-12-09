import { promises as fs } from 'fs'
import path from 'path'
import { dataDir } from '../main/config'

export interface ToolAuditEntry {
  at: number
  tool: string
  args: string
  isError: boolean
  contentChars: number
  truncated: boolean
}

function auditFile(): string {
  return path.join(dataDir(), 'audit', 'tools.jsonl')
}

/** 工具调用审计：只记摘要，不落完整参数，避免把密钥/长文写进日志 */
export async function auditToolCall(entry: ToolAuditEntry): Promise<void> {
  try {
    await fs.mkdir(path.dirname(auditFile()), { recursive: true })
    await fs.appendFile(auditFile(), `${JSON.stringify(entry)}\n`, 'utf-8')
  } catch {
    /* 审计失败不影响工具执行 */
  }
}
