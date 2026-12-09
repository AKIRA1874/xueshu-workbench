import { promises as fs } from 'fs'
import path from 'path'
import { Buffer } from 'buffer'
import { apiBase } from './providers'
import { dataDir, type AppConfig, type Provider, type ProviderModel } from './config'
import { assertManagedWritable } from './paths'

/** 一个可用于生图的「供应商 + 模型」组合 */
export interface ImageModelOption {
  providerId: string
  providerName: string
  baseUrl: string
  apiFormat: string
  model: string
  label: string
}

export interface ImageGenRequest {
  prompt: string
  /** 直接给像素尺寸，如 1024x1024；给了就优先于比例 */
  size?: string
  /** 比例，如 1:1、16:9、9:16 */
  aspectRatio?: string
  n?: number
  providerId?: string
  modelId?: string
  signal?: AbortSignal
}

export interface ImageGenResult {
  ok: boolean
  data?: string
  mimeType?: string
  path?: string
  provider?: string
  model?: string
  ms: number
  error?: string
}

/** 配置里所有「用途=生图」的模型，按供应商顺序 */
export function listImageModels(cfg: AppConfig): ImageModelOption[] {
  const out: ImageModelOption[] = []
  for (const p of cfg.providers ?? []) {
    if (!p.enabled) continue
    for (const m of p.models ?? []) {
      if (m.kind !== 'image' || !m.enabled) continue
      out.push({
        providerId: p.id,
        providerName: p.name,
        baseUrl: p.baseUrl,
        apiFormat: p.apiFormat,
        model: m.id,
        label: m.label || m.id
      })
    }
  }
  return out
}

/** 比例换算成像素：宽高都取 32 的倍数，长边不超过 2048，避免动辄 4K 的账单 */
export function sizeForRatio(ratio?: string): string {
  const table: Record<string, [number, number]> = {
    '1:1': [1024, 1024],
    '4:3': [1280, 960],
    '3:4': [960, 1280],
    '3:2': [1280, 864],
    '2:3': [864, 1280],
    '16:9': [1536, 864],
    '9:16': [864, 1536],
    '2:1': [1536, 768],
    '1:2': [768, 1536]
  }
  const hit = table[String(ratio ?? '').trim()] ?? table['1:1']
  return `${hit[0]}x${hit[1]}`
}

function pickTarget(cfg: AppConfig, req: ImageGenRequest): { provider: Provider; model: ProviderModel } | null {
  const list = listImageModels(cfg)
  if (!list.length) return null
  const hit =
    (req.providerId && req.modelId
      ? list.find((x) => x.providerId === req.providerId && x.model === req.modelId)
      : undefined) ??
    (req.modelId ? list.find((x) => x.model === req.modelId) : undefined) ??
    list[0]
  const provider = (cfg.providers ?? []).find((p) => p.id === hit.providerId)
  const model = provider?.models.find((m) => m.id === hit.model)
  return provider && model ? { provider, model } : null
}

function mimeFor(buf: Buffer): { mime: string; ext: string } {
  if (buf[0] === 0x89 && buf[1] === 0x50) return { mime: 'image/png', ext: '.png' }
  if (buf[0] === 0xff && buf[1] === 0xd8) return { mime: 'image/jpeg', ext: '.jpg' }
  if (buf.slice(0, 4).toString('ascii') === 'RIFF') return { mime: 'image/webp', ext: '.webp' }
  return { mime: 'image/png', ext: '.png' }
}

/**
 * 走「供应商 + 生图模型」直连 /images/generations。
 * 兼容 OpenAI 的 images 接口；商汤这类端点额外认 watermark / prompt_extend / output_format，
 * 只在对应域名上加这些字段，避免把别的网关顶回去。
 */
export async function generateImageVia(cfg: AppConfig, req: ImageGenRequest): Promise<ImageGenResult> {
  const started = Date.now()
  const prompt = String(req.prompt ?? '').trim()
  if (!prompt) return { ok: false, ms: 0, error: '没有给提示词' }
  const target = pickTarget(cfg, req)
  if (!target) return { ok: false, ms: 0, error: '还没有可用的生图模型：在设置 → 供应商里把某个模型标成「生图」' }

  const { provider, model } = target
  const base = apiBase(provider.apiFormat, provider.baseUrl)
  const isSenseNova = /sensenova/i.test(provider.baseUrl)
  const size = String(req.size ?? '').trim() || sizeForRatio(req.aspectRatio)
  const body: Record<string, unknown> = {
    model: model.id,
    prompt,
    n: Math.max(1, Math.min(4, Number(req.n) || 1)),
    size,
    response_format: 'b64_json'
  }
  if (isSenseNova) {
    body.watermark = false
    body.prompt_extend = true
    body.output_format = 'png'
  }

  const timeout = AbortSignal.timeout(240_000)
  const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout

  try {
    const res = await fetch(`${base}/images/generations`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {})
      },
      body: JSON.stringify(body),
      signal
    })
    const text = await res.text()
    if (!res.ok) {
      const brief = text.replace(/\s+/g, ' ').slice(0, 220)
      const hint =
        res.status === 404
          ? ' 这个端点可能不支持 /images/generations，或模型名不对'
          : res.status === 401 || res.status === 403
            ? ' Key 没有这个模型的权限'
            : ''
      return { ok: false, ms: Date.now() - started, provider: provider.name, model: model.id, error: `HTTP ${res.status}${hint}｜${brief}` }
    }
    const data = JSON.parse(text) as {
      data?: { b64_json?: string; url?: string; image_url?: string }[]
      output?: string[]
      images?: string[]
    }
    const first = data.data?.[0]
    let buf: Buffer | null = null
    if (first?.b64_json) {
      buf = Buffer.from(first.b64_json, 'base64')
    } else if (first?.url || first?.image_url || data.output?.[0] || data.images?.[0]) {
      const url = first?.url ?? first?.image_url ?? data.output?.[0] ?? data.images?.[0] ?? ''
      const img = await fetch(url, { signal: AbortSignal.timeout(120_000) })
      if (!img.ok) return { ok: false, ms: Date.now() - started, provider: provider.name, model: model.id, error: `下载结果图失败 HTTP ${img.status}` }
      buf = Buffer.from(await img.arrayBuffer())
    }
    if (!buf || buf.length === 0) {
      const keys = data && typeof data === 'object' ? Object.keys(data).join(',') : typeof data
      return { ok: false, ms: Date.now() - started, provider: provider.name, model: model.id, error: `回包里没有图片（字段：${keys}）` }
    }

    const { mime, ext } = mimeFor(buf)
    const dir = path.join(dataDir(), 'media', 'image')
    await fs.mkdir(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const file = path.join(dir, `gen-${stamp}-${Math.random().toString(36).slice(2, 6)}${ext}`)
    assertManagedWritable(file)
    await fs.writeFile(file, buf)
    return {
      ok: true,
      data: buf.toString('base64'),
      mimeType: mime,
      path: file,
      provider: provider.name,
      model: model.id,
      ms: Date.now() - started
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      ms: Date.now() - started,
      provider: provider.name,
      model: model.id,
      error: /abort|timeout/i.test(msg) ? '生图超时或已取消' : msg
    }
  }
}
