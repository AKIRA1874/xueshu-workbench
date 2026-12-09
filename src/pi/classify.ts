import { builtinModels } from '@earendil-works/pi-ai/providers/all'
import type { ClassifierModel, Usage } from '@earendil-works/pi-ai'
import { piCredentials } from './runtime'

export interface ClassifyResult {
  ok: boolean
  choice?: string
  confidence?: number
  probabilities?: Record<string, number>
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

export async function availableClassifierModels(): Promise<ClassifierModel<any>[]> {
  return (await models().getAvailableOfType('classifier')) as ClassifierModel<any>[]
}

/**
 * 带图/带文本的分类：让内置分类模型在给定标签里选一个。
 * 没有配置分类模型时返回 ok:false，调用方按规则降级。
 */
export async function classifyText(input: {
  text: string
  labels: string[]
  instructions?: string
  image?: { data: string; mimeType: string }
  modelId?: string
}): Promise<ClassifyResult> {
  const list = await availableClassifierModels()
  if (list.length === 0) return { ok: false, error: '没有可用的分类模型' }
  const model = input.modelId ? list.find((m) => m.id === input.modelId) ?? list[0] : list[0]
  const criteria: Record<string, string> = {}
  for (const label of input.labels) criteria[label] = label
  const res = await models().classify(
    model,
    {
      state: { text: input.text },
      ...(input.image
        ? { images: [{ type: 'image' as const, data: input.image.data, mimeType: input.image.mimeType }] }
        : {}),
      questions: {
        label: {
          type: 'choice',
          instructions: input.instructions ?? '判断这段内容属于哪个类别',
          criteria
        }
      }
    },
    {}
  )
  if (res.stopReason !== 'stop') {
    return { ok: false, error: res.errorMessage ?? `分类模型返回 ${res.stopReason}`, provider: res.provider, model: res.model }
  }
  const answer: any = res.answers.label
  return {
    ok: true,
    choice: answer?.choice,
    confidence: answer?.confidence,
    probabilities: answer?.probabilities,
    provider: res.provider,
    model: res.model,
    usage: res.usage
  }
}
