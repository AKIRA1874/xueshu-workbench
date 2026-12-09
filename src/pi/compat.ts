import {
  completeSimple as compatComplete,
  fauxAssistantMessage,
  registerFauxProvider,
  retryAssistantCall
} from '@earendil-works/pi-ai/compat'

/**
 * compat 回归：同一份 faux 响应分别走 old compat API 和 Models，
 * 断言最终文本一致。只用于设置页自测，不进入主链路。
 */
export async function runCompatRegression(): Promise<{ ok: boolean; compatText: string; modelsText: string; error?: string }> {
  let reg: ReturnType<typeof registerFauxProvider> | undefined
  try {
    reg = registerFauxProvider({
      api: 'faux-compat',
      provider: 'faux-compat',
      models: [{ id: 'compat-check' }]
    })
    reg.setResponses([fauxAssistantMessage('compat 一致')])
    const model = reg.models[0]
    const msg = await retryAssistantCall(
      () =>
        compatComplete(model, {
          messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }]
        }),
      { enabled: true, maxRetries: 1, baseDelayMs: 300 },
      undefined
    )
    const compatText = msg.content
      .filter((block) => block.type === 'text')
      .map((block) => (block as { text: string }).text)
      .join('')
      .trim()

    const { createModels } = await import('@earendil-works/pi-ai')
    const { fauxProvider } = await import('@earendil-works/pi-ai')
    const faux = fauxProvider({ provider: 'faux-models' })
    faux.setResponses([fauxAssistantMessage('compat 一致')])
    const models = createModels()
    models.setProvider(faux.provider)
    const direct = await models.completeSimple(
      faux.getModel()!,
      { messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }] },
      {}
    )
    const modelsText = direct.content
      .filter((block) => block.type === 'text')
      .map((block) => (block as { text: string }).text)
      .join('')
      .trim()
    return { ok: compatText === modelsText && Boolean(compatText), compatText, modelsText }
  } catch (err) {
    return { ok: false, compatText: '', modelsText: '', error: String((err as Error)?.message ?? err) }
  } finally {
    reg?.unregister()
  }
}
