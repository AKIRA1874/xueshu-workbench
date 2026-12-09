export interface LlmConfig {
  baseUrl: string
  apiKey: string
  model: string
  temperature: number
  maxTokens: number
}

export interface AppConfig {
  version: number
  llm: LlmConfig
  pricing: { currency: string; inputPerMillion: number; outputPerMillion: number }
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface Usage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
}

export interface ChatResult {
  ok: boolean
  text: string
  usage?: Usage
  error?: string
  latencyMs?: number
}

export interface AppInfo {
  version: string
  electron: string
  chrome: string
  node: string
  installRoot: string
  dataDir: string
  configPath: string
  packaged: boolean
}

export interface PickedFile {
  path: string
  name: string
  size: number
  content: string
}

declare module '*.svg' {
  const src: string
  export default src
}

declare global {
  interface Window {
    api: {
      appInfo: () => Promise<AppInfo>
      getConfig: () => Promise<AppConfig>
      /** 支持只提交改动的字段：主进程以磁盘配置为基线做合并 */
      saveConfig: (cfg: unknown) => Promise<AppConfig>
      testConnection: (cfg: AppConfig) => Promise<ChatResult>
      openDataDir: () => Promise<boolean>
      chat: (payload: { requestId: string; messages: ChatMessage[] }) => Promise<ChatResult>
      cancelChat: () => Promise<boolean>
      onChatChunk: (cb: (data: { requestId: string; delta: string }) => void) => () => void
      pickTextFile: () => Promise<PickedFile[] | null>
    }
  }
}

export {}
