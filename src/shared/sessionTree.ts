export interface SessionTreeNodeSnapshot {
  id: string
  parentId: string | null
  type: string
  timestamp: string
  label: string
  role?: string
  preview: string
  childrenIds: string[]
  isActive: boolean
  isCurrent: boolean
}

export interface SessionTreeSnapshot {
  sessionId: string
  leafId: string | null
  nodes: SessionTreeNodeSnapshot[]
}

export interface SessionTreeNavigationRequest {
  sessionId: string
  entryId: string
  expectedLeafId: string | null
  summarize: boolean
}

export interface SessionTreeNavigationResult {
  cancelled: boolean
  aborted?: boolean
  editorText?: string
  summaryEntryId?: string
  leafId: string | null
  snapshot: SessionTreeSnapshot
}
