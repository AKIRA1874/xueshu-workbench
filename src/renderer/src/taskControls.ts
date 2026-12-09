import type { Api, QueueSnapshot, SessionSnapshot } from './types'

export interface HistoryMessage {
  id: string
  role: 'user' | 'assistant'
}

/** UI 前缀与目标稳定 ID 一起提交；失败时调用者不能裁掉可见历史。 */
export async function commitHistoryRewind(
  api: Pick<Api, 'rewindToUsers'>,
  prefix: HistoryMessage[],
  target?: HistoryMessage
): Promise<SessionSnapshot | undefined> {
  const userCount = prefix.filter((m) => m.role === 'user').length
  const result = await api.rewindToUsers(userCount, prefix, target ? { userId: target.id, userTurnIndex: userCount } : undefined)
  if (!result.ok) throw new Error(result.error || '历史未保存，保留原对话')
  return result.snapshot
}

/** 当前 SDK 的运行时队列仅接收文本，不能假装支持附件或引用。 */
export async function appendRunningInstruction(
  api: Pick<Api, 'steer' | 'followUp' | 'queueStatus'>,
  mode: 'steer' | 'follow',
  text: string,
  attachments: readonly string[],
  hasReferences: boolean
): Promise<QueueSnapshot> {
  if (attachments.length || hasReferences) throw new Error('运行中暂不支持附件或 @ 引用。请移除后追加，或等待本轮结束再发送；输入内容已保留。')
  const result = await (mode === 'follow' ? api.followUp(text) : api.steer(text))
  if (!result.ok) throw new Error(result.error || '追加未接收，输入内容已保留')
  try { return await api.queueStatus() }
  catch {
    throw Object.assign(new Error('指令已接收，但队列刷新失败。请勿重复发送，可稍后刷新队列。'), { accepted: true })
  }
}

export async function withdrawInstruction(api: Pick<Api, 'removeQueued' | 'queueStatus'>, id: string): Promise<QueueSnapshot> {
  const result = await api.removeQueued(id)
  if (!result.ok) throw new Error(result.error || '撤回失败，该指令可能已执行')
  return result.snapshot ?? api.queueStatus()
}
