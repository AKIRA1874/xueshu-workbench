import type { DocumentJobSnapshot } from '../../main/documentJobs'

export interface DocumentJobApi {
  documentJobs(target: { type: 'paper' | 'doc'; id: string }): Promise<DocumentJobSnapshot[]>
  cancelDocumentJob(jobId: string): Promise<boolean>
  onDocumentJob(callback: (job: DocumentJobSnapshot) => void): () => void
}

/** Subscribe first, replay second; per-job sequence gates exclude delayed replay/events. */
export function observeDocumentJobs(api: DocumentJobApi, target: { type: 'paper' | 'doc'; id: string }, receive: (job: DocumentJobSnapshot, replay: boolean) => void, fail: (error: unknown) => void = () => {}): () => void {
  let alive = true
  const seqs = new Map<string, number>()
  let newest = 0
  const accept = (job: DocumentJobSnapshot, replay: boolean): void => {
    if (!alive || job.type !== target.type || job.id !== target.id || job.startedAt < newest || job.seq <= (seqs.get(job.jobId) ?? 0)) return
    newest = Math.max(newest, job.startedAt)
    seqs.set(job.jobId, job.seq)
    receive(job, replay)
  }
  const off = api.onDocumentJob((job) => accept(job, false))
  void api.documentJobs(target).then((jobs) => {
    const latest = jobs.sort((a, b) => b.startedAt - a.startedAt)[0]
    if (latest) accept(latest, true)
  }).catch((error) => { if (alive) fail(error) })
  return () => { alive = false; off() }
}
