import '@earendil-works/pi-agent-core'

/**
 * 应用自定义消息：只存在于 transcript / UI，不直接发给模型。
 * convertToLlm 会把 notice 转成一条用户可见的短通知（或按需过滤），
 * 引用/批注/diff 只留在 UI 侧。
 */
declare module '@earendil-works/pi-agent-core' {
  interface CustomAgentMessages {
    notice: {
      role: 'notice'
      content: string
      level?: 'info' | 'warn' | 'error'
      timestamp: number
    }
    citation: {
      role: 'citation'
      title: string
      url?: string
      snippet?: string
      timestamp: number
    }
    annotation: {
      role: 'annotation'
      path: string
      quote: string
      note: string
      timestamp: number
    }
    retrieval: {
      role: 'retrieval'
      query: string
      sources: { title: string; url?: string; snippet?: string }[]
      timestamp: number
    }
    diff: {
      role: 'diff'
      path: string
      before: string
      after: string
      timestamp: number
    }
  }
}
