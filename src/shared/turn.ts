/**
 * 一轮对话的结束原因判定（纯函数，单测钉住顺序）。
 * 顺序：确认的主动取消 > 真实报错 > 用户主动停止 > token 上限 > 正常收尾。
 * 渲染端据此决定是否给「继续」入口：length / error / abort 都可以续写。
 */
export type FinishReason = 'stop' | 'length' | 'abort' | 'error'

export function finishReasonOf(error: string | undefined, aborted: boolean, stopReason?: string): FinishReason {
  // SDK 用 error 事件承载取消；只有本地主动停止且后端明确标为 aborted，才不当成真实错误。
  if (aborted && stopReason === 'aborted') return 'abort'
  if (error) return 'error'
  if (aborted) return 'abort'
  const reason = String(stopReason ?? '')
  if (reason === 'length' || reason === 'max_tokens' || reason === 'max_output_tokens') return 'length'
  return 'stop'
}
