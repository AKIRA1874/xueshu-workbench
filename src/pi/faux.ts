import {
  contentText,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall
} from '@earendil-works/pi-ai'

/**
 * 离线回归：不碰网络，用 pi 的 faux provider 走一遍 Models.streamSimple。
 * 设置页“离线自测”按钮调用它，用来确认流、工具调用、消息内容都能被正确解析。
 */
export async function runFauxSelfTest(): Promise<{ ok: boolean; text: string; tool?: string; error?: string }> {
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'offline', name: '离线模型' }] })
  const models = createModels()
  models.setProvider(faux.provider)
  faux.setResponses([
    fauxAssistantMessage([{ type: 'text', text: '离线链路正常' } as never, fauxToolCall('read_file', { path: 'a.txt' })]),
    fauxAssistantMessage('工具参数也解析正常')
  ])
  try {
    const model = faux.getModel('offline')!
    const stream = models.streamSimple(
      model,
      {
        messages: [
          { role: 'system', content: '离线测试', timestamp: Date.now() },
          { role: 'user', content: 'ping', timestamp: Date.now() }
        ]
      },
      {}
    )
    let text = ''
    let tool: string | undefined
    for await (const event of stream) {
      if (event.type === 'text_delta') text += event.delta
      if (event.type === 'toolcall_end') tool = event.toolCall?.name
    }
    const final = await models.completeSimple(model, { messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }] }, {})
    return { ok: Boolean(text || tool), text: text || contentText(final.content, '').trim(), tool }
  } catch (err) {
    return { ok: false, text: '', error: String((err as Error)?.message ?? err) }
  }
}
