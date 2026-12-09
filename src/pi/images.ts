import { promises as fs } from 'fs'
import path from 'path'
import { builtinModels } from '@earendil-works/pi-ai/providers/all'
import type { ImageModel, Usage } from '@earendil-works/pi-ai'
import { dataDir, type AppConfig } from '../main/config'
import { generateImageVia, listImageModels } from '../main/media'
import { piCredentials } from './runtime'

export interface GeneratedImage {
  ok: boolean
  data?: string
  mimeType?: string
  path?: string
  provider?: string
  model?: string
  usage?: Usage
  error?: string
}

let runtime: ReturnType<typeof builtinModels> | null = null

function models(): ReturnType<typeof builtinModels> {
  if (!runtime) runtime = builtinModels({ credentials: piCredentials })
  return runtime
}

/** 找到第一个已配置鉴权的内置图像模型；找不到就返回空 */
export async function availableImageModels(): Promise<ImageModel<any>[]> {
  return (await models().getAvailableOfType('image')) as ImageModel<any>[]
}

/**
 * 文生图。两条路：
 * 1) 设置里自己接的「生图」模型（任意 OpenAI 兼容 /images/generations）优先；
 * 2) 没配自定义的就退回 pi 内置图像模型。
 */
export async function generateImage(input: {
  prompt: string
  aspectRatio?: string
  size?: string
  modelId?: string
  cfg?: AppConfig
  signal?: AbortSignal
}): Promise<GeneratedImage> {
  if (input.cfg) {
    const custom = listImageModels(input.cfg)
    if (custom.length > 0) {
      const r = await generateImageVia(input.cfg, {
        prompt: input.prompt,
        aspectRatio: input.aspectRatio,
        size: input.size,
        modelId: input.modelId,
        signal: input.signal
      })
      return {
        ok: r.ok,
        data: r.data,
        mimeType: r.mimeType,
        path: r.path,
        provider: r.provider,
        model: r.model,
        error: r.error
      }
    }
  }
  const list = await availableImageModels()
  if (list.length === 0) {
    return { ok: false, error: '没有可用的图像模型：到设置 → 供应商，把某个模型标成「生图」，或给内置图像 provider 配 Key' }
  }
  const model = input.modelId ? list.find((m) => m.id === input.modelId) ?? list[0] : list[0]
  const res = await models().generateImages(
    model,
    { input: [{ type: 'text', text: input.prompt }] },
    {
      aspectRatio: input.aspectRatio,
      size: input.size
    }
  )
  if (res.stopReason !== 'stop') {
    return { ok: false, error: res.errorMessage ?? `图像模型返回 ${res.stopReason}`, provider: res.provider, model: res.model }
  }
  const image = res.output.find((item): item is { type: 'image'; data: string; mimeType: string } => item.type === 'image')
  if (!image) return { ok: false, error: '图像模型没有返回图片', provider: res.provider, model: res.model }
  const dir = path.join(dataDir(), 'media', 'image')
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.png`)
  await fs.writeFile(file, Buffer.from(image.data, 'base64'))
  return { ok: true, data: image.data, mimeType: image.mimeType, path: file, provider: res.provider, model: res.model, usage: res.usage }
}
