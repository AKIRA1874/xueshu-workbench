import { promises as fs } from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import type { BrowserWindow } from 'electron'
import { dataDir, loadConfig, resolveRef, type AppConfig, type Provider, type ProviderModel } from './config'
import { assertManagedWritable } from './paths'

/**
 * 视频生成：异步任务 + 断点续跑。
 *
 * 供应商协议（Agnes）：
 *   POST {base}/videos            → { video_id }
 *   GET  {origin}/agnesapi?video_id=...&model_name=... → { status, progress, url }
 * 通用 OpenAI 兼容：
 *   POST {base}/videos            → { id }
 *   GET  {base}/videos/{id}       → { status, progress, url }
 *
 * 注意：轮询地址是站点根，不是 /v1；参考图必须是公网可访问的 URL。
 */

export type VideoStatus = 'queued' | 'running' | 'completed' | 'failed' | 'canceled' | 'expired'
export type VideoMode = 'text' | 'keyframe' | 'reference'

export interface VideoJob {
  id: string
  kind: 'video'
  status: VideoStatus
  providerId: string
  modelId: string
  prompt: string
  mode: VideoMode
  seconds: number
  size: string
  aspectRatio: string
  firstFrame?: string
  lastFrame?: string
  images?: string[]
  audios?: string[]
  remoteId?: string
  progress: number
  error?: string
  resultPath?: string
  createdAt: number
  updatedAt: number
  attempts: number
  pricePerSecond?: number
  priceCurrency?: string
}

export interface VideoCreateRequest {
  prompt: string
  providerId?: string
  modelId?: string
  mode?: VideoMode
  seconds?: number
  size?: string
  aspectRatio?: string
  firstFrame?: string
  lastFrame?: string
  images?: string[]
  audios?: string[]
}

const jobs = new Map<string, VideoJob>()
let windowRef: BrowserWindow | null = null
let pumpTimer: NodeJS.Timeout | null = null
let pumping = false
let loaded = false

export function attachVideoWindow(win: BrowserWindow | null): void {
  windowRef = win
}

function jobsDir(): string {
  return path.join(dataDir(), 'jobs', 'media')
}

function jobFile(id: string): string {
  return path.join(jobsDir(), `${id}.json`)
}

function videosDir(): string {
  const d = new Date()
  const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
  return path.join(dataDir(), 'media', 'video', month)
}

function emit(job: VideoJob): void {
  try {
    windowRef?.webContents.send('media:video:update', job)
  } catch {
    /* 窗口关了也不影响任务 */
  }
}

async function saveJob(job: VideoJob): Promise<void> {
  job.updatedAt = Date.now()
  jobs.set(job.id, job)
  const file = jobFile(job.id)
  assertManagedWritable(file)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await fs.writeFile(tmp, JSON.stringify(job, null, 2), 'utf8')
  await fs.rename(tmp, file)
  emit(job)
}

function apiBase(provider: Provider): string {
  const base = String(provider.baseUrl ?? '').trim().replace(/\/+$/, '')
  if (!base) throw new Error('供应商没有配置 Base URL')
  return /\/v\d+$/i.test(base) ? base : `${base}/v1`
}

function headersFor(provider: Provider): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`
  return headers
}

function isAgnes(provider: Provider): boolean {
  try {
    return /agnes/i.test(new URL(provider.baseUrl).hostname)
  } catch {
    return /agnes/i.test(provider.baseUrl)
  }
}

function pickModel(cfg: AppConfig, req: VideoCreateRequest): { provider: Provider; model: ProviderModel } {
  const ref =
    req.providerId && req.modelId
      ? { providerId: req.providerId, modelId: req.modelId }
      : (cfg.media.videoModel ?? null)
  const hit = ref ? resolveRef(cfg, ref) : null
  if (hit) {
    if (hit.model.kind !== 'video') throw new Error(`模型 ${hit.model.id} 的用途不是视频，请先在设置里改成“视频”`)
    return hit
  }
  for (const p of cfg.providers) {
    if (!p.enabled) continue
    const m = p.models.find((x) => x.enabled && x.kind === 'video')
    if (m) return { provider: p, model: m }
  }
  throw new Error('还没有可用的视频模型：到 设置 → 供应商与模型，把这个模型的用途改成“视频”')
}

function normalizeRequest(cfg: AppConfig, req: VideoCreateRequest, model: ProviderModel): {
  mode: VideoMode
  seconds: number
  size: string
  aspectRatio: string
} {
  const mode: VideoMode =
    req.mode === 'keyframe' || req.mode === 'reference' || req.mode === 'text' ? req.mode : cfg.video.mode
  let seconds = Math.round(Number(req.seconds ?? cfg.video.seconds) || 5)
  let size = String(req.size ?? cfg.video.size ?? '720P').trim() || '720P'
  const aspectRatio = String(req.aspectRatio ?? cfg.video.aspectRatio ?? '16:9').trim() || '16:9'

  const flash = /flash/i.test(model.id)
  if (flash) {
    // 文档硬限制：Flash 只有 720P、4–12 秒
    size = '720P'
    seconds = Math.max(4, Math.min(12, seconds))
  } else {
    seconds = Math.max(1, Math.min(30, seconds))
  }
  if (!/^(21:9|16:9|4:3|1:1|3:4|9:16)$/.test(aspectRatio)) {
    throw new Error(`不支持的比例：${aspectRatio}`)
  }
  if (mode === 'reference' && !(req.images?.length || req.audios?.length)) {
    throw new Error('参考模式至少需要一张参考图或一段参考音频')
  }
  if (mode === 'keyframe' && !req.firstFrame) {
    throw new Error('首尾帧模式至少需要首帧 URL')
  }
  return { mode, seconds, size, aspectRatio }
}

function assertPublicUrl(value: string, label: string): void {
  if (!/^https?:\/\//i.test(value)) {
    throw new Error(`${label}必须是公网可访问的 URL（当前端点不接受本地文件）`)
  }
}

/** 创建任务：只负责提交和落盘，轮询交给后台 */
export async function createVideoJob(req: VideoCreateRequest): Promise<VideoJob> {
  const cfg = await loadConfig()
  const { provider, model } = pickModel(cfg, req)
  const prompt = String(req.prompt ?? '').trim()
  if (!prompt) throw new Error('描述不能为空')
  const { mode, seconds, size, aspectRatio } = normalizeRequest(cfg, req, model)

  for (const [value, label] of [
    [req.firstFrame, '首帧'],
    [req.lastFrame, '尾帧']
  ] as const) {
    if (value) assertPublicUrl(value, label)
  }
  for (const url of [...(req.images ?? []), ...(req.audios ?? [])]) assertPublicUrl(url, '参考素材')

  const body: Record<string, unknown> = {
    model: model.id,
    prompt,
    mode,
    seconds: String(seconds),
    size,
    aspect_ratio: aspectRatio,
    n: 1
  }
  if (req.firstFrame) body.first_frame = req.firstFrame
  if (req.lastFrame) body.last_frame = req.lastFrame
  if (req.images?.length) body.images = req.images.slice(0, 5)
  if (req.audios?.length) body.audios = req.audios.slice(0, 3)

  const res = await fetch(`${apiBase(provider)}/videos`, {
    method: 'POST',
    headers: headersFor(provider),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000)
  })
  const text = await res.text()
  let data: Record<string, unknown> = {}
  try {
    data = JSON.parse(text) as Record<string, unknown>
  } catch {
    /* 非 JSON 错误体 */
  }
  if (!res.ok) {
    const raw = data.detail ?? data.error ?? data.message
    const detail = (typeof raw === 'string' ? raw : raw ? JSON.stringify(raw) : text || '').slice(0, 500)
    throw new Error(`提交失败（HTTP ${res.status}）${detail ? `：${detail}` : ''}`)
  }
  const remoteId = String(data.video_id ?? data.id ?? data.task_id ?? '').trim()
  if (!remoteId) throw new Error('提交成功但没拿到任务 ID')

  const now = Date.now()
  const job: VideoJob = {
    id: randomUUID(),
    kind: 'video',
    status: 'running',
    providerId: provider.id,
    modelId: model.id,
    prompt,
    mode,
    seconds,
    size,
    aspectRatio,
    firstFrame: req.firstFrame,
    lastFrame: req.lastFrame,
    images: req.images?.slice(0, 5),
    audios: req.audios?.slice(0, 3),
    remoteId,
    progress: 0,
    createdAt: now,
    updatedAt: now,
    attempts: 0,
    pricePerSecond: model.pricePerSecond,
    priceCurrency: model.priceCurrency
  }
  await saveJob(job)
  ensurePump()
  return job
}

async function pollAgnes(job: VideoJob, provider: Provider): Promise<{ status: VideoStatus; progress: number; url?: string; error?: string }> {
  const origin = new URL(provider.baseUrl).origin
  const q = new URLSearchParams({ video_id: String(job.remoteId), model_name: job.modelId })
  if (job.mode === 'text') q.delete('model_name')
  const res = await fetch(`${origin}/agnesapi?${q.toString()}`, {
    headers: headersFor(provider),
    signal: AbortSignal.timeout(30_000)
  })
  const text = await res.text()
  let data: Record<string, unknown> = {}
  try {
    data = JSON.parse(text) as Record<string, unknown>
  } catch {
    /* 忽略 */
  }
  if (!res.ok) {
    return { status: 'running', progress: job.progress, error: `查询失败（HTTP ${res.status}）` }
  }
  const raw = String(data.status ?? '').toLowerCase()
  // Agnes 的 progress 是 0–100 的百分数（文档示例 completed=100）
  const progress = Math.max(0, Math.min(100, Number(data.progress ?? job.progress) || 0))
  const url = String(data.url ?? data.video_url ?? '').trim()
  if (raw === 'completed' || raw === 'succeeded' || raw === 'success') {
    return url
      ? { status: 'completed', progress: 100, url }
      : { status: 'failed', progress, error: '任务完成但没有返回视频地址' }
  }
  if (raw === 'failed' || raw === 'error') {
    const err = data.error ?? data.detail ?? data.message
    return {
      status: 'failed',
      progress,
      error: typeof err === 'string' ? err : err ? JSON.stringify(err) : '生成失败'
    }
  }
  return { status: 'running', progress }
}

async function pollGeneric(job: VideoJob, provider: Provider): Promise<{ status: VideoStatus; progress: number; url?: string; error?: string }> {
  const res = await fetch(`${apiBase(provider)}/videos/${encodeURIComponent(String(job.remoteId))}`, {
    headers: headersFor(provider),
    signal: AbortSignal.timeout(30_000)
  })
  const text = await res.text()
  let data: Record<string, unknown> = {}
  try {
    data = JSON.parse(text) as Record<string, unknown>
  } catch {
    /* 忽略 */
  }
  if (!res.ok) return { status: 'running', progress: job.progress, error: `查询失败（HTTP ${res.status}）` }
  const root = (data.data ?? data) as Record<string, unknown>
  const raw = String(root.status ?? '').toLowerCase()
  // Agnes 的 progress 是 0–100 的百分数（文档示例 completed=100）
  const progress = Math.max(0, Math.min(100, Number(root.progress ?? job.progress) || 0))
  const output = (root.output ?? {}) as Record<string, unknown>
  const url = String(root.url ?? root.video_url ?? output.url ?? '').trim()
  if (raw === 'completed' || raw === 'succeeded' || raw === 'success') {
    return url ? { status: 'completed', progress: 100, url } : { status: 'failed', progress, error: '任务完成但没有返回视频地址' }
  }
  if (raw === 'failed' || raw === 'error') {
    const err = root.error ?? root.detail ?? root.message
    return {
      status: 'failed',
      progress,
      error: typeof err === 'string' ? err : err ? JSON.stringify(err) : '生成失败'
    }
  }
  return { status: 'running', progress }
}

async function download(job: VideoJob, provider: Provider, url: string): Promise<string> {
  let res = await fetch(url, { signal: AbortSignal.timeout(300_000) })
  if (!res.ok && (res.status === 401 || res.status === 403)) {
    res = await fetch(url, { headers: headersFor(provider), signal: AbortSignal.timeout(300_000) })
  }
  if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`)
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length < 1024) throw new Error('下载到的视频为空')
  const dir = videosDir()
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, `${job.id}.mp4`)
  assertManagedWritable(file)
  const tmp = `${file}.part`
  await fs.writeFile(tmp, buf)
  await fs.rename(tmp, file)
  const sidecar = path.join(dir, `${job.id}.json`)
  assertManagedWritable(sidecar)
  await fs.writeFile(
    sidecar,
    JSON.stringify(
      {
        id: job.id,
        prompt: job.prompt,
        modelId: job.modelId,
        mode: job.mode,
        seconds: job.seconds,
        size: job.size,
        aspectRatio: job.aspectRatio,
        createdAt: job.createdAt,
        url
      },
      null,
      2
    ),
    'utf8'
  )
  return file
}

async function tick(): Promise<void> {
  if (pumping) return
  pumping = true
  try {
    await loadJobs()
    const cfg = await loadConfig()
    const now = Date.now()
    for (const job of [...jobs.values()]) {
      if (job.status !== 'running' && job.status !== 'queued') continue
      const started = job.createdAt
      if (now - started > 20 * 60_000) {
        job.status = 'expired'
        job.error = '超过 20 分钟仍未完成，任务可能还在服务端'
        await saveJob(job)
        continue
      }
      const hit = resolveRef(cfg, { providerId: job.providerId, modelId: job.modelId })
      if (!hit) {
        job.status = 'failed'
        job.error = '供应商或模型已被删除'
        await saveJob(job)
        continue
      }
      try {
        const result = isAgnes(hit.provider)
          ? await pollAgnes(job, hit.provider)
          : await pollGeneric(job, hit.provider)
        job.attempts += 1
        job.progress = result.progress
        if (result.error && result.status === 'running') job.error = result.error
        if (result.status === 'completed' && result.url) {
          job.resultPath = await download(job, hit.provider, result.url)
          job.status = 'completed'
          job.progress = 100
          job.error = undefined
        } else if (result.status === 'failed') {
          job.status = 'failed'
          job.error = result.error ?? '生成失败'
        }
        await saveJob(job)
      } catch (err) {
        job.attempts += 1
        job.error = err instanceof Error ? err.message : String(err)
        await saveJob(job)
      }
    }
  } finally {
    pumping = false
  }
}

function ensurePump(): void {
  if (pumpTimer) return
  pumpTimer = setInterval(() => {
    void tick()
  }, 2500)
  pumpTimer.unref?.()
}

async function loadJobs(): Promise<void> {
  if (loaded) return
  loaded = true
  try {
    const entries = await fs.readdir(jobsDir(), { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      try {
        const raw = JSON.parse(await fs.readFile(path.join(jobsDir(), entry.name), 'utf8')) as VideoJob
        if (raw?.id && raw.kind === 'video') jobs.set(raw.id, raw)
      } catch {
        /* 单个坏文件跳过 */
      }
    }
  } catch {
    /* 还没有任务目录 */
  }
}

/** 启动时续跑未完成任务 */
export async function resumeVideoJobs(): Promise<void> {
  await loadJobs()
  ensurePump()
  void tick()
}

export async function listVideoJobs(limit = 30): Promise<VideoJob[]> {
  await loadJobs()
  return [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, Math.max(1, limit))
}

export async function getVideoJob(id: string): Promise<VideoJob | null> {
  await loadJobs()
  const job = jobs.get(id)
  if (job) return job
  try {
    return JSON.parse(await fs.readFile(jobFile(id), 'utf8')) as VideoJob
  } catch {
    return null
  }
}

export async function cancelVideoJob(id: string): Promise<boolean> {
  const job = await getVideoJob(id)
  if (!job) return false
  if (job.status === 'completed') return false
  job.status = 'canceled'
  job.error = '已停止等待（服务端任务可能仍在运行）'
  await saveJob(job)
  return true
}

export async function retryVideoJob(id: string): Promise<VideoJob> {
  const old = await getVideoJob(id)
  if (!old) throw new Error('任务不存在')
  return createVideoJob({
    prompt: old.prompt,
    providerId: old.providerId,
    modelId: old.modelId,
    mode: old.mode,
    seconds: old.seconds,
    size: old.size,
    aspectRatio: old.aspectRatio,
    firstFrame: old.firstFrame,
    lastFrame: old.lastFrame,
    images: old.images,
    audios: old.audios
  })
}

/** 模型能力：给界面裁剪参数用 */
export function videoCaps(modelId: string): { sizes: string[]; seconds: [number, number]; modes: VideoMode[] } {
  if (/flash/i.test(modelId)) {
    return { sizes: ['720P'], seconds: [4, 12], modes: ['text', 'keyframe', 'reference'] }
  }
  return { sizes: ['480P', '720P', '1080P'], seconds: [1, 30], modes: ['text', 'keyframe', 'reference'] }
}
