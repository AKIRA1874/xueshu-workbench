import { safeStorage } from 'electron'
import { promises as fs } from 'fs'
import path from 'path'
import type {
  Credential,
  CredentialInfo,
  CredentialStore,
  ModelsStore,
  ModelsStoreEntry
} from '@earendil-works/pi-ai'
import { dataDir } from '../main/config'

/**
 * 文件版凭证仓库：一个 provider 一条凭据，落盘时整条加密。
 * 结构：{ "<providerId>": { type: "api_key" | "oauth", blob: "enc:..." } }
 * list() 只读 type，不解密；read/modify 才解密。
 */

interface SealedEntry {
  type: Credential['type']
  blob: string
}

const queues = new Map<string, Promise<unknown>>()

function credentialFile(): string {
  return path.join(dataDir(), 'pi', 'credentials.json')
}

function modelsDir(): string {
  return path.join(dataDir(), 'pi', 'models')
}

function seal(value: string): string {
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return `enc:${safeStorage.encryptString(value).toString('base64')}`
    }
  } catch {
    /* 系统密钥库不可用时退回明文，和 config.ts 的策略一致 */
  }
  return `plain:${value}`
}

function open(value: string): string {
  if (value.startsWith('plain:')) return value.slice(6)
  if (!value.startsWith('enc:')) return value
  try {
    return safeStorage.decryptString(Buffer.from(value.slice(4), 'base64'))
  } catch {
    return ''
  }
}

async function readAll(): Promise<Record<string, SealedEntry>> {
  try {
    const raw = await fs.readFile(credentialFile(), 'utf-8')
    const parsed = JSON.parse(raw) as Record<string, SealedEntry>
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

async function writeAll(all: Record<string, SealedEntry>): Promise<void> {
  await fs.mkdir(path.dirname(credentialFile()), { recursive: true })
  await fs.writeFile(credentialFile(), JSON.stringify(all, null, 2), 'utf-8')
}

/** 同一 provider 的读改写串行，避免并发刷新把 token 覆盖 */
function enqueue<T>(providerId: string, task: () => Promise<T>): Promise<T> {
  const prev = queues.get(providerId) ?? Promise.resolve()
  const next = prev.then(task, task)
  queues.set(
    providerId,
    next.catch(() => undefined)
  )
  return next
}

export class FileCredentialStore implements CredentialStore {
  async read(providerId: string): Promise<Credential | undefined> {
    const all = await readAll()
    const entry = all[providerId]
    if (!entry?.blob) return undefined
    try {
      const parsed = JSON.parse(open(entry.blob)) as Credential
      return parsed?.type ? parsed : undefined
    } catch {
      return undefined
    }
  }

  async list(): Promise<readonly CredentialInfo[]> {
    const all = await readAll()
    return Object.entries(all)
      .filter(([, entry]) => entry?.type === 'api_key' || entry?.type === 'oauth')
      .map(([providerId, entry]) => ({ providerId, type: entry.type }))
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>
  ): Promise<Credential | undefined> {
    return enqueue(providerId, async () => {
      const all = await readAll()
      const entry = all[providerId]
      let current: Credential | undefined
      if (entry?.blob) {
        try {
          current = JSON.parse(open(entry.blob)) as Credential
        } catch {
          current = undefined
        }
      }
      const next = await fn(current)
      if (!next) {
        delete all[providerId]
      } else {
        all[providerId] = { type: next.type, blob: seal(JSON.stringify(next)) }
      }
      await writeAll(all)
      return next
    })
  }

  async delete(providerId: string): Promise<void> {
    await enqueue(providerId, async () => {
      const all = await readAll()
      delete all[providerId]
      await writeAll(all)
    })
  }
}

/** 动态模型目录缓存：ModelsStore 的落盘实现 */
export class FileModelsStore implements ModelsStore {
  private file(providerId: string): string {
    const safe = providerId.replace(/[^a-zA-Z0-9._-]/g, '_')
    return path.join(modelsDir(), `${safe}.json`)
  }

  async read(providerId: string): Promise<ModelsStoreEntry | undefined> {
    try {
      const raw = await fs.readFile(this.file(providerId), 'utf-8')
      const parsed = JSON.parse(raw) as ModelsStoreEntry
      return Array.isArray(parsed?.models) ? parsed : undefined
    } catch {
      return undefined
    }
  }

  async write(providerId: string, entry: ModelsStoreEntry): Promise<void> {
    await fs.mkdir(modelsDir(), { recursive: true })
    await fs.writeFile(this.file(providerId), JSON.stringify(entry, null, 2), 'utf-8')
  }

  async delete(providerId: string): Promise<void> {
    try {
      await fs.unlink(this.file(providerId))
    } catch {
      /* 不存在就算了 */
    }
  }
}
