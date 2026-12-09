import type { ToolResult } from './toolResult.ts'

export const ACADEMIC_READONLY_TOOL_NAMES = ['academic_list', 'academic_read', 'academic_library_search', 'academic_verify_artifact', 'academic_workflow_read'] as const
export type AcademicResourceType = 'paper' | 'doc' | 'snippet' | 'glossary' | 'book' | 'artifact'
/** Missing resources require rev=0; legacy resources without numeric revisions use a content digest. */
export interface AcademicRef {
  type: AcademicResourceType
  id: string
  rev: number | string
}
export interface ArtifactExpectation {
  includes?: string[]
  excludes?: string[]
  equals?: string
  sha256?: string
  tables?: { sheet?: string; rows: string[][] }[]
}
export interface ArtifactVerification {
  ok: boolean
  path: string
  format: string
  sha256?: string
  chars?: number
  pages?: number
  checks: { kind: string; ok: boolean; detail: string }[]
  error?: string
  /** Content verification is not a typography, visual-layout, OCR or scientific-validity claim. */
  scope: 'document-content'
}
/** Host-owned provenance, carried separately from model-visible tool arguments.
 * Missing identifiers remain absent; sdkEntryId is the actual originating SDK assistant entry.
 */
export interface AcademicExecutionContext {
  toolCallId?: string
  parentToolCallId?: string
  taskRunId?: string
  sessionId?: string
  requestId?: string
  sdkEntryId?: string
}
export interface AcademicWorkflowStep {
  id: string
  tool: string
  args: Record<string, unknown>
  /** Optional explicit binding to a committed reference from an earlier step. */
  refFrom?: string
  status: 'pending' | 'running' | 'done' | 'failed'
  result?: ToolResult
  error?: string
  /** Actual approved child execution, checkpointed before dispatch. */
  executionContext?: AcademicExecutionContext
}
export interface AcademicWorkflow {
  id: string
  revision: number
  requestKey: string
  fingerprint: string
  title: string
  status: 'paused' | 'running' | 'done' | 'failed' | 'cancelled'
  steps: AcademicWorkflowStep[]
  refs: AcademicRef[]
  updatedAt: number
  error?: string
  /** First known creation/execution provenance; resumes do not reassign ownership. */
  executionContext?: AcademicExecutionContext
}
export interface AcademicOperationReceipt {
  fingerprint: string
  status: 'pending' | 'done' | 'failed'
  result?: ToolResult
  error?: string
  /** First attempted operation's trusted context, retained for pending and committed receipts. */
  executionContext?: AcademicExecutionContext
}
export interface AcademicStateStore {
  getWorkflow(id: string): Promise<AcademicWorkflow | null>
  saveWorkflow(run: AcademicWorkflow): Promise<void>
  getReceipt(key: string): Promise<AcademicOperationReceipt | null>
  saveReceipt(key: string, receipt: AcademicOperationReceipt): Promise<void>
  /** Shared lock identity, including across factory instances. */
  namespace: string
}
