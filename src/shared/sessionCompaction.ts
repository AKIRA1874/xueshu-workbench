export interface SessionCompaction {
  id: string
  reason: 'manual' | 'threshold' | 'overflow'
  status: 'running' | 'succeeded' | 'failed' | 'cancelled'
  provider: string
  model: string
  source: { leafId: string | null; firstEntryId: string | null; lastEntryId: string | null; entryCount: number; firstKeptEntryId?: string }
  beforeTokens: number
  afterTokens?: number
  tokensEstimated: true
  summaryEntryId?: string
  error?: string
  requests: {
    requestId: string
    provider: string
    model: string
    input: number
    output: number
    estimated: boolean
    incomplete: boolean
    estimatedCost: number
    currency: string
    reportedCost?: number
    runtimeCost?: number
  }[]
}

export interface SessionCompactionRequest {
  sessionId: string
  expectedLeafId: string | null
}
