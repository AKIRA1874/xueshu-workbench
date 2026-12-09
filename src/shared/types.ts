/** 人工审阅与机器翻译分开；快照不同即失效，避免改文后保留旧的已审阅状态。 */
export type TranslationReviewState = 'unreviewed' | 'reviewed' | 'needs-verification'

export interface TranslationReview {
  state: TranslationReviewState
  source: string
  translation: string
}

export interface TranslationFactIssue {
  kind: 'number' | 'unit' | 'citation'
  message: string
}

export interface TranslationDocxPayload {
  format: 'docx'
  mode: 'mono' | 'dual'
  segments: string[]
  out: string[]
  name?: string
}

export type TranslationExportPayload = TranslationDocxPayload | {
  markdown: string
  name?: string
}
