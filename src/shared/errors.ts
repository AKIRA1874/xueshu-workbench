/**
 * 错误分类（v9 §6 P0-5）：把模型/网络原始报错归成「用户能采取动作」的几类。
 * 只做分类与建议，不吞掉原文——原文仍在上方照常显示。
 */
export type ErrorKind = 'timeout' | 'rate' | 'balance' | 'auth' | 'network' | 'context' | 'unknown'

export interface ErrorAdvice {
  kind: ErrorKind
  label: string
  hint: string
  canRetry: boolean
  suggestModel: boolean
  suggestCompact: boolean
}

const RULES: { kind: ErrorKind; re: RegExp; label: string; hint: string; retry: boolean; model: boolean; compact: boolean }[] = [
  {
    kind: 'balance',
    re: /余额|额度|欠费|insufficient|quota|402|billing|payment required/i,
    label: '额度不足',
    hint: '这个供应商的余额/额度不够了：换一个供应商或模型，或充值后再试。',
    retry: false,
    model: true,
    compact: false
  },
  {
    kind: 'auth',
    re: /401|403|unauthorized|forbidden|invalid api key|api key|鉴权|密钥/i,
    label: '鉴权失败',
    hint: 'Key 无效或没有该模型权限：到设置里检查这个供应商的 Key 与模型权限。',
    retry: false,
    model: true,
    compact: false
  },
  {
    kind: 'rate',
    re: /429|rate limit|too many requests|限流|频率|并发/i,
    label: '被限流',
    hint: '请求太密被限流：等几秒重试，或在设置里调低并发。',
    retry: true,
    model: false,
    compact: false
  },
  {
    kind: 'timeout',
    re: /timeout|timed out|超时|ETIMEDOUT/i,
    label: '请求超时',
    hint: '端点长时间没响应：重试一次；仍超时就换模型或换端点。',
    retry: true,
    model: true,
    compact: false
  },
  {
    kind: 'context',
    re: /context|token|too long|上下文|过长|超出.*长度|max_tokens|length/i,
    label: '上下文过长',
    hint: '这段对话超过模型上下文：先压缩上下文，或新开会话继续。',
    retry: false,
    model: true,
    compact: true
  },
  {
    kind: 'network',
    re: /ECONN|ENOTFOUND|fetch failed|network|socket|断网|连接/i,
    label: '网络连不上',
    hint: '连不上端点：检查网络/代理，或换一个供应商再试。',
    retry: true,
    model: true,
    compact: false
  }
]

export function classifyError(raw: string | undefined): ErrorAdvice {
  const text = String(raw ?? '')
  for (const r of RULES) {
    if (r.re.test(text)) {
      return {
        kind: r.kind,
        label: r.label,
        hint: r.hint,
        canRetry: r.retry,
        suggestModel: r.model,
        suggestCompact: r.compact
      }
    }
  }
  return {
    kind: 'unknown',
    label: '请求失败',
    hint: '先重试一次；反复失败就到设置里检查模型、端点和 Key。',
    canRetry: true,
    suggestModel: true,
    suggestCompact: false
  }
}
