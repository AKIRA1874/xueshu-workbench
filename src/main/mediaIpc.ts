import type { IpcMain } from 'electron'
import { loadConfig } from './config'
import { availableImageModels } from '../pi/images'
import { availableClassifierModels } from '../pi/classify'
import { generateImageVia, listImageModels } from './media'
import {
  cancelVideoJob, createVideoJob, getVideoJob, listVideoJobs, retryVideoJob, videoCaps,
  type VideoCreateRequest
} from './video'

export interface MediaIpcDependencies {
  ipc: Pick<IpcMain, 'handle'>
  log: (line: string) => void
}

/** Model discovery and standalone image/video jobs; never mutates the active chat. */
export function registerMediaIpc(deps: MediaIpcDependencies): void {
  const { ipc, log } = deps
  ipc.handle('pi:media:status', async () => {
    const cfg = await loadConfig()
    const [images, classifiers] = await Promise.all([availableImageModels(), availableClassifierModels()])
    const builtin = images.map((m) => ({ provider: m.provider, id: m.id, name: m.name, source: 'builtin' as const }))
    const custom = listImageModels(cfg).map((m) => ({
      provider: m.providerId,
      id: m.model,
      name: `${m.label}（${m.providerName}）`,
      source: 'custom' as const
    }))
    return {
      // 自定义端点排在前面：自己接的优先于内置
      images: [...custom, ...builtin],
      classifiers: classifiers.map((m) => ({ provider: m.provider, id: m.id, name: m.name }))
    }
  })

  /** 生图：设置页「试一张」和界面快捷调用共用；不走 Agent、不耗对话额度 */
  ipc.handle(
    'media:image',
    async (_e, payload: { prompt: string; size?: string; aspectRatio?: string; providerId?: string; modelId?: string }) => {
    const cfg = await loadConfig()
    const r = await generateImageVia(cfg, {
      prompt: String(payload?.prompt ?? ''),
      size: payload?.size ? String(payload.size) : undefined,
      aspectRatio: payload?.aspectRatio ? String(payload.aspectRatio) : undefined,
      providerId: payload?.providerId ? String(payload.providerId) : undefined,
      modelId: payload?.modelId ? String(payload.modelId) : undefined
    })
    log(`生图 ${r.ok ? '成功' : '失败'} ${r.provider ?? ''}/${r.model ?? ''} ${r.ms}ms${r.ok ? ` → ${r.path}` : ` ${r.error ?? ''}`}`)
    return r
    }
  )

  /** 视频：提交、查询、取消、重试；任务落盘，重启续跑 */
  ipc.handle('media:video:create', async (_e, payload: Record<string, unknown>) => {
    const job = await createVideoJob({
      prompt: String(payload?.prompt ?? ''),
      providerId: payload?.providerId ? String(payload.providerId) : undefined,
      modelId: payload?.modelId ? String(payload.modelId) : undefined,
      mode: payload?.mode as VideoCreateRequest['mode'],
      seconds: Number(payload?.seconds) || undefined,
      size: payload?.size ? String(payload.size) : undefined,
      aspectRatio: payload?.aspectRatio ? String(payload.aspectRatio) : undefined,
      firstFrame: payload?.firstFrame ? String(payload.firstFrame) : undefined,
      lastFrame: payload?.lastFrame ? String(payload.lastFrame) : undefined,
      images: Array.isArray(payload?.images) ? (payload.images as string[]) : undefined,
      audios: Array.isArray(payload?.audios) ? (payload.audios as string[]) : undefined
    })
    log(`视频任务已提交 ${job.providerId}/${job.modelId} ${job.seconds}s ${job.size} → ${job.id}`)
    return job
  })
  ipc.handle('media:video:list', async (_e, limit?: number) => listVideoJobs(Number(limit) || 30))
  ipc.handle('media:video:get', async (_e, id: string) => getVideoJob(String(id)))
  ipc.handle('media:video:cancel', async (_e, id: string) => cancelVideoJob(String(id)))
  ipc.handle('media:video:retry', async (_e, id: string) => retryVideoJob(String(id)))
  ipc.handle('media:video:caps', async (_e, modelId: string) => videoCaps(String(modelId)))

}
