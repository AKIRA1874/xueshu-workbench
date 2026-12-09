import { createHash } from 'crypto'
import { promises as fs } from 'fs'

/**
 * 文件字节的 SHA-256。
 * 撤销移动/覆盖时用它核对「文件还是当初那一份」：文本 hash 只对能按 utf-8 解码的文件有意义，
 * PDF、图片这类二进制文件解码一次字节就变了，必须按原始字节算。
 */
export function sha256Bytes(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

/** 读文件并算字节 hash；文件不存在或读不到返回 null */
export async function sha256File(file: string): Promise<string | null> {
  try {
    return sha256Bytes(await fs.readFile(file))
  } catch {
    return null
  }
}
