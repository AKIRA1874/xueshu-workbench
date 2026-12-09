import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import type { LlmConfig } from '../main/config'
import { collectStream } from './stream'

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp'
}

export interface VisionTextResult {
  ok: boolean
  text: string
  error?: string
}

/**
 * 视觉兜底：把图片交给视觉模型转录。
 * 只在系统 OCR 失败、且「读图 / OCR」槽位配了视觉模型时调用。
 */
export async function visionOcrFile(cfg: LlmConfig, file: string): Promise<VisionTextResult> {
  if (!cfg.vision) return { ok: false, text: '', error: '当前「读图 / OCR」模型不支持图片输入' }
  let buf: Buffer
  try {
    buf = await fs.readFile(file)
  } catch {
    return { ok: false, text: '', error: '图片不存在' }
  }
  const mimeType = MIME[path.extname(file).toLowerCase()] ?? 'image/png'
  const res = await collectStream({
    cfg,
    maxTokens: Math.min(cfg.maxTokens || 8192, 8192),
    temperature: 0,
    disableThinking: (cfg.thinking ?? 'off') === 'off',
    reasoning: cfg.thinking && cfg.thinking !== 'off' ? cfg.thinking : undefined,
    task: 'vision',
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '把这张图片里的文字按原来的段落、顺序和换行完整转录出来。只输出文字本身，不要解释、不要总结、不要补字。看不清的字用「□」代替。'
          },
          { type: 'image', data: buf.toString('base64'), mimeType }
        ]
      }
    ]
  })
  if (res.error) return { ok: false, text: res.text, error: res.error }
  const text = res.text.trim()
  if (!text) return { ok: false, text: '', error: '视觉模型没有返回文字' }
  return { ok: true, text }
}

/** 渲染进程送来的 base64 页面，落一个临时文件再走视觉模型 */
export async function visionOcrBase64(cfg: LlmConfig, base64: string): Promise<VisionTextResult> {
  const dir = path.join(os.tmpdir(), 'xueshu-vision')
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, `p-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.png`)
  try {
    await fs.writeFile(file, Buffer.from(String(base64).replace(/^data:image\/\w+;base64,/, ''), 'base64'))
    return await visionOcrFile(cfg, file)
  } catch (err) {
    return { ok: false, text: '', error: err instanceof Error ? err.message : String(err) }
  } finally {
    fs.unlink(file).catch(() => undefined)
  }
}
