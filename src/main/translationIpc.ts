import { randomUUID } from 'crypto'
import type { TranslationExportPayload } from '../shared/types'
import { llmFor, loadConfig, saveConfig, type ModelRef } from './config'
import { runDocumentTask, translationOutcome, translationTaskOutput, confirmDocumentTasksForSaved } from './documentTasks'
import { taskStore } from './taskRuns'
import { deleteDoc, listDocs, patchDoc, readDoc, saveDoc, type TranslateDoc } from './translateDocs'
import { exportTranslation } from './translationService'
import { splitSegments, translateOne, translateSegments, type GlossaryItem, type TrStyle } from '../engine/translate'
import { jobStart } from './jobs'
import { streamChat } from './llm'
import { registerTranslationImportIpc } from './translationImportIpc'
import type { DocumentIpcDependencies } from './documentIpc'

export interface TranslationIpcDependencies extends Pick<DocumentIpcDependencies,
  'ipc' | 'dialog' | 'getMainWindow' | 'send' | 'log' | 'allowRead' | 'isReadAllowed' | 'documentsDir' | 'documentJobs'> {}

/** Translation persistence and task execution; importing/OCR has its own file boundary. */
export function registerTranslationIpc(deps: TranslationIpcDependencies): void {
  const { ipc, dialog, getMainWindow, send, log, documentsDir } = deps
  registerTranslationImportIpc(deps)

  const clampConcurrency = (value: unknown): number => {
    const n = Math.round(Number(value))
    if (!Number.isFinite(n)) return 4
    return Math.min(8, Math.max(1, n))
  }

  /** 翻译任务按 jobId 管理：整篇与「重译选中」互不干扰，两篇文档可以同时跑 */
  const trJobs = new Map<string, AbortController>()
  function newTrJob(jobId: string): AbortController {
    if (trJobs.has(jobId)) throw new Error('任务 ID 正在运行，不能重复提交')
    const controller = new AbortController()
    trJobs.set(jobId, controller)
    return controller
  }
  function endTrJob(jobId: string, controller: AbortController): void {
    if (trJobs.get(jobId) === controller) trJobs.delete(jobId)
  }

  async function finishTranslation(input: { jobId: string; docId?: string; source: string; indexes: number[]; baseline: string[]; streamed: string[]; output?: string[]; status: 'done' | 'failed' | 'cancelled'; error?: string; signal: AbortSignal }): Promise<{ savedRev?: number } | void> {
    if (!deps.documentJobs || !input.docId) return
    const segments = [...input.streamed]
    input.output?.forEach((text, i) => { if (text) segments[input.indexes[i]] = text })
    let savedRev: number | undefined
    let error = input.error
    let status = input.status
    if (status === 'done' && !input.signal.aborted) {
      try {
        const current = await readDoc(input.docId)
        if (input.signal.aborted) throw new Error('翻译已取消，未保存生成结果')
        if (!current || current.text.trim() !== input.source.trim()) throw new Error('原文在后台翻译期间被修改；结果已保留在任务快照')
        const out = [...current.out]
        for (const index of input.indexes) {
          if ((current.out[index] ?? '') !== (input.baseline[index] ?? '') && current.out[index] !== segments[index]) throw new Error('译文在后台生成期间被修改；请从任务快照手动合并')
          out[index] = segments[index] ?? ''
        }
        const saved = await saveDoc({ ...current, out })
        savedRev = saved.rev
      } catch (cause) { error = String(cause); status = 'failed' }
    }
    try {
      await deps.documentJobs.finish(input.jobId, status, { segments, ...(savedRev !== undefined ? { savedRev } : {}), ...(error ? { error } : {}) })
    } catch (cause) { throw new Error(`后台任务快照保存失败：${String(cause)}`) }
    if (status === 'failed') throw new Error(error || '翻译失败')
    return { savedRev }
  }

  // ---------- 翻译文档 ----------
  ipc.handle('docs:list', async () => listDocs())
  ipc.handle('docs:open', async (_e, id: string) => readDoc(String(id ?? '')))
  ipc.handle('docs:save', async (_e, doc: Partial<TranslateDoc>) => {
    const saved = await saveDoc(doc)
    try {
      await confirmDocumentTasksForSaved({ type: 'doc', id: saved.id, document: saved, store: taskStore(), notify: (run) => send('tasks:changed', run) })
    } catch (error) {
      log(`译文已保存，任务产物登记失败：${String(error)}`)
    }
    return saved
  })
  ipc.handle('docs:delete', async (_e, id: string) => deleteDoc(String(id ?? '')))
  ipc.handle(
    'docs:patch',
    async (_e, payload: { id: string; name?: string; projectId?: string; pinned?: boolean }) =>
      patchDoc(String(payload?.id ?? ''), {
        name: payload.name,
        projectId: payload.projectId,
        pinned: payload.pinned
      })
  )
  ipc.handle('translate:concurrency:get', async () => {
    const cfg = await loadConfig()
    return clampConcurrency(cfg.translateConcurrency)
  })

  ipc.handle('translate:concurrency:set', async (_e, value: number) => {
    const level = clampConcurrency(value)
    const next = await saveConfig({ translateConcurrency: level })
    log(`翻译并发设置为 ${next.translateConcurrency}`)
    return next.translateConcurrency
  })

  ipc.handle(
    'translate:run',
    async (_e, req: { text: string; target: string; style: TrStyle; glossary: GlossaryItem[]; refs?: string[]; bypassCache?: boolean; jobId?: string; docId?: string; model?: ModelRef }) => {
      const jobId = String(req?.jobId ?? `tr-${Date.now().toString(36)}`)
      const registryId = `tr:${jobId}:${randomUUID()}`
      const segments = splitSegments(String(req?.text ?? ''))
      const controller = newTrJob(jobId)
      let baseline: TranslateDoc | null | undefined
      try { baseline = req.docId ? await readDoc(req.docId) : undefined }
      catch (error) { endTrJob(jobId, controller); return { ok: false, segments: [], jobId, error: String(error) } }
      const initial = baseline?.out ?? []
      const indexes = segments.map((_, index) => index)
      const streamed = [...initial]
      const attempts = new Map<number, number>()
      const finalized = new Set<number>()
      if (req.docId) {
        try {
          if (!baseline || baseline.text.trim() !== String(req.text ?? '').trim()) throw new Error('翻译目标不存在或原文已改变，请保存后重试')
          await deps.documentJobs?.begin({ jobId, type: 'doc', id: req.docId, sourceText: String(req.text ?? ''), segments: initial, baselineSegments: initial, baselineRev: baseline.rev }, controller)
        }
        catch (error) { endTrJob(jobId, controller); return { ok: false, segments: [], jobId, error: String(error) } }
      }
      const title = `翻译 ${segments.length} 段 → ${req.target || '中文'}`
      const execution = await runDocumentTask({
        kind: 'translate',
        jobId: registryId,
        ...(req.docId ? { target: { type: 'doc' as const, id: req.docId, role: 'target' as const } } : {}),
        title,
        prompt: `将 ${segments.length} 段原文翻译为${req.target || '中文'}`,
        store: taskStore(),
        notify: (run) => send('tasks:changed', run),
        signal: controller.signal,
        evidence: () => deps.documentJobs?.evidence(jobId),
        registerJob: (id) => {
          const unregister = jobStart({
            id,
            kind: 'translate',
            title,
            ...(req.docId ? { docId: req.docId } : {}),
            detail: req.style
          }, (why) => controller.abort(why))
          return () => {
            unregister()
            endTrJob(jobId, controller)
          }
        },
        work: async (taskRunId) => {
          if (!segments.length) throw new Error('原文为空')
          const cfg = await loadConfig()
          const execute = async () => {
            log(`开始翻译 ${segments.length} 段 → ${req.target} 风格=${req.style}${Array.isArray(req.refs) && req.refs.length ? ` 参考${req.refs.length}条` : ''} job=${jobId}`)
            const timer = setTimeout(() => controller.abort('timeout'), 900000)
            try {
              // Keep the job running until every aborted segment and its accounting have drained.
              const result = await translateSegments(
                  llmFor(cfg, req.model ?? cfg.defaults.translate),
                  {
                    segments,
                    target: req.target || '中文',
                    style: req.style ?? 'academic',
                    glossary: Array.isArray(req.glossary) ? req.glossary : [],
                    refs: Array.isArray(req.refs) ? req.refs.map((r) => String(r ?? '')) : [],
                    bypassCache: req.bypassCache === true
                  },
                  controller.signal,
                  {
                    onDelta: (index, text, seq) => {
                      if (controller.signal.aborted || finalized.has(index) || seq < (attempts.get(index) ?? 0)) return
                      if (seq > (attempts.get(index) ?? 0)) { attempts.set(index, seq); streamed[index] = '' }
                      streamed[index] = (streamed[index] ?? '') + text
                      deps.documentJobs?.patch(jobId, { segments: streamed })
                      send('translate:delta', { index, text, seq, jobId, docId: req.docId })
                    },
                    onSegment: (index, text, seq) => {
                      if (controller.signal.aborted || seq < (attempts.get(index) ?? 0)) return
                      attempts.set(index, seq)
                      finalized.add(index)
                      streamed[index] = text
                      deps.documentJobs?.patch(jobId, { segments: streamed })
                      send('translate:segment', { index, text, seq, jobId, docId: req.docId })
                    },
                    onFail: (index) => send('translate:fail', { index, jobId }),
                    onProgress: (done, total) => send('translate:progress', { done, total, jobId })
                  },
                  clampConcurrency(cfg.translateConcurrency)
                )
              if (controller.signal.aborted && controller.signal.reason === 'timeout') throw new Error('翻译超时')
              return result
            } finally {
              if (timer) clearTimeout(timer)
            }
          }
          return deps.documentJobs
            ? deps.documentJobs.run(jobId, taskRunId, llmFor(cfg, req.model ?? cfg.defaults.translate), { tokenBudget: cfg.runtime?.tokenBudget, maxRequests: cfg.runtime?.maxTurns }, execute)
            : execute()
        },
        evaluate: (out) => translationOutcome(out, segments.length),
        output: (out) => translationTaskOutput(String(req.text ?? ''), out, segments.map((_, index) => index)),
        finalize: (execution) => finishTranslation({ jobId, docId: req.docId, source: String(req.text ?? ''), indexes, baseline: initial, streamed, output: execution.result, status: execution.status, error: execution.error, signal: controller.signal })
      })
      endTrJob(jobId, controller)
      if (execution.status === 'failed') return { ok: false, segments: [] as string[], jobId, error: execution.error || '翻译失败', taskRunId: execution.taskRunId }
      if (controller.signal.aborted) {
        const msg = controller.signal.reason === 'timeout' ? '翻译超时' : '已取消'
        log(`翻译结束 ${msg} job=${jobId}`)
        return { ok: false, error: msg, segments: [] as string[], jobId, taskRunId: execution.taskRunId }
      }
      if (!execution.result) {
        const msg = execution.error || '翻译失败'
        log(`翻译失败 ${msg} job=${jobId}`)
        return { ok: false, error: msg, segments: [] as string[], jobId, taskRunId: execution.taskRunId }
      }
      log(`翻译完成 segments=${execution.result.length} status=${execution.status} job=${jobId}`)
      // 即使某些段为空，保留旧的 ok 返回兼容；持久任务会如实记为 failed 与 N/M。
      return { ok: true, segments: execution.result, jobId, taskRunId: execution.taskRunId }
    }
  )

  ipc.handle('translate:abort', async (_e, jobId?: string) => {
    if (jobId) {
      trJobs.get(String(jobId))?.abort()
      return true
    }
    // 没给 id：只取消当前正在跑的（兼容旧调用）
    for (const controller of trJobs.values()) controller.abort()
    return true
  })

  /** 只重译选中的段落：批量操作的入口，返回与传入等长的译文数组 */
  ipc.handle(
    'translate:subset',
    async (_e, req: { texts: string[]; sourceText?: string; outputIndexes?: number[]; target: string; style: TrStyle; glossary: GlossaryItem[]; refs?: string[]; bypassCache?: boolean; jobId?: string; docId?: string; model?: ModelRef }) => {
      const jobId = String(req?.jobId ?? `tr-${Date.now().toString(36)}`)
      const registryId = `tr:${jobId}:${randomUUID()}`
      const texts = (Array.isArray(req?.texts) ? req.texts : []).map((text) => String(text ?? ''))
      const sourceText = String(req?.sourceText ?? texts.join(''))
      const outputIndexes = Array.isArray(req?.outputIndexes) && req.outputIndexes.length === texts.length
        ? req.outputIndexes.map((index) => Number(index))
        : texts.map((_, index) => index)
      const controller = newTrJob(jobId)
      let baseline: TranslateDoc | null | undefined
      try { baseline = req.docId ? await readDoc(req.docId) : undefined }
      catch (error) { endTrJob(jobId, controller); return { ok: false, segments: [], jobId, error: String(error) } }
      const initial = baseline?.out ?? []
      const streamed = [...initial]
      if (req.docId) {
        try {
          if (!baseline || baseline.text.trim() !== sourceText.trim()) throw new Error('翻译目标不存在或原文已改变，请保存后重试')
          const sourceSegments = splitSegments(sourceText)
          if (new Set(outputIndexes).size !== texts.length || outputIndexes.some((index, i) => !Number.isInteger(index) || index < 0 || sourceSegments[index] !== texts[i])) throw new Error('重译段落与原文索引不匹配')
          await deps.documentJobs?.begin({ jobId, type: 'doc', id: req.docId, sourceText, segments: initial, baselineSegments: initial, baselineRev: baseline.rev }, controller)
        }
        catch (error) { endTrJob(jobId, controller); return { ok: false, segments: [], jobId, error: String(error) } }
      }
      const title = `重译 ${texts.length} 段 → ${req.target || '中文'}`
      const execution = await runDocumentTask({
        kind: 'translate',
        jobId: registryId,
        ...(req.docId ? { target: { type: 'doc' as const, id: req.docId, role: 'target' as const } } : {}),
        title,
        prompt: `重译已选中的 ${texts.length} 段为${req.target || '中文'}`,
        store: taskStore(),
        notify: (run) => send('tasks:changed', run),
        signal: controller.signal,
        evidence: () => deps.documentJobs?.evidence(jobId),
        registerJob: (id) => {
          const unregister = jobStart({
            id,
            kind: 'translate',
            title,
            ...(req.docId ? { docId: req.docId } : {}),
            detail: 'subset'
          }, (why) => controller.abort(why))
          return () => {
            unregister()
            endTrJob(jobId, controller)
          }
        },
        work: async (taskRunId) => {
          if (!texts.length) throw new Error('没有选中段落')
          const cfg = await loadConfig()
          const execute = async () => {
            log(`重译选中 ${texts.length} 段 → ${req.target}${Array.isArray(req.refs) && req.refs.length ? ` 参考${req.refs.length}条` : ''} job=${jobId}`)
            const timer = setTimeout(() => controller.abort('timeout'), 900000)
            try {
              // Keep the job running until every aborted segment and its accounting have drained.
              const result = await translateSegments(
                  llmFor(cfg, req.model ?? cfg.defaults.translate),
                  {
                    segments: texts,
                    target: req.target || '中文',
                    style: req.style ?? 'academic',
                    glossary: Array.isArray(req.glossary) ? req.glossary : [],
                    refs: Array.isArray(req.refs) ? req.refs.map((ref) => String(ref ?? '')) : [],
                    bypassCache: req.bypassCache === true
                  },
                  controller.signal,
                  {
                    onDelta: () => {},
                    onSegment: (index, text) => {
                      if (controller.signal.aborted) return
                      streamed[outputIndexes[index]] = text
                      deps.documentJobs?.patch(jobId, { segments: streamed })
                    },
                    onProgress: () => {}
                  },
                  clampConcurrency(cfg.translateConcurrency)
                )
              if (controller.signal.aborted && controller.signal.reason === 'timeout') throw new Error('翻译超时')
              return result
            } finally {
              if (timer) clearTimeout(timer)
            }
          }
          return deps.documentJobs
            ? deps.documentJobs.run(jobId, taskRunId, llmFor(cfg, req.model ?? cfg.defaults.translate), { tokenBudget: cfg.runtime?.tokenBudget, maxRequests: cfg.runtime?.maxTurns }, execute)
            : execute()
        },
        evaluate: (out) => translationOutcome(out, texts.length),
        output: (out) => translationTaskOutput(sourceText, out, outputIndexes),
        finalize: (execution) => finishTranslation({ jobId, docId: req.docId, source: sourceText, indexes: outputIndexes, baseline: initial, streamed, output: execution.result, status: execution.status, error: execution.error, signal: controller.signal })
      })
      endTrJob(jobId, controller)
      if (execution.status === 'failed') return { ok: false, segments: [] as string[], jobId, error: execution.error || '翻译失败', taskRunId: execution.taskRunId }
      if (controller.signal.aborted) {
        const msg = controller.signal.reason === 'timeout' ? '翻译超时' : '已取消'
        log(`翻译结束 ${msg} job=${jobId}`)
        return { ok: false, error: msg, segments: [] as string[], jobId, taskRunId: execution.taskRunId }
      }
      if (!execution.result) {
        const msg = execution.error || '翻译失败'
        log(`重译失败 ${msg} job=${jobId}`)
        return { ok: false, error: msg, segments: [] as string[], jobId, taskRunId: execution.taskRunId }
      }
      log(`重译 ${texts.length} 段 status=${execution.status} job=${jobId}`)
      return { ok: true, segments: execution.result, jobId, taskRunId: execution.taskRunId }
    }
  )

  ipc.handle('translate:one', async (_e, payload: { text: string; target: string; model?: ModelRef }) => {
    const cfg = await loadConfig()
    const text = String(payload?.text ?? '').trim()
    if (!text) return { ok: false, error: '没有选中内容', text: '' }
    const controller = new AbortController()
    try {
      const out = await translateOne(llmFor(cfg, payload.model ?? cfg.defaults.translate), text, payload.target || '中文', controller.signal)
      return { ok: true, text: out }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), text: '' }
    }
  })

  /** 译后润色：只改表达，不动事实、数字、引用和术语 */
  ipc.handle(
    'translate:polish',
    async (_e, payload: { text: string; target?: string; style?: string; glossary?: { src: string; dst: string }[] }) => {
      const text = String(payload?.text ?? '').trim()
      if (!text) return { ok: false, error: '这段还没有译文', text: '' }
      const cfg = await loadConfig()
      const target = payload?.target || '中文'
      const styleWord =
        payload?.style === 'literal' ? '直译、贴原文语序' : payload?.style === 'plain' ? '平实、少修辞' : '学术书面语'
      const terms = (payload?.glossary ?? []).filter((g) => g?.src && g?.dst).slice(0, 80)
      const system = [
        `你是${target}译审。润色用户给出的译文，让它更通顺、更符合${styleWord}，但不得改变原意。`,
        '硬性要求：',
        '1. 事实、数字、年份、人名、机构名、引用标记（如 [1]、[@key]）必须原样保留。',
        '2. 术语按下表统一；表中没有的专有名词不要擅自换译法。',
        '3. 不增删句子，不做解释，不加“润色后：”之类前缀。',
        '4. 只输出润色后的译文。',
        terms.length ? `术语对照：\n${terms.map((g) => `${g.src} → ${g.dst}`).join('\n')}` : ''
      ]
        .filter(Boolean)
        .join('\n')
      const res = await streamChat(
        llmFor(cfg, cfg.defaults.translate),
        [
          { role: 'system', content: system },
          { role: 'user', content: text }
        ],
        () => {},
        AbortSignal.timeout(120000)
      )
      if (!res.ok) return { ok: false, error: res.error || '润色失败', text: '' }
      return { ok: true, text: res.text.trim() }
    }
  )

  ipc.handle('translate:export', async (_e, payload: TranslationExportPayload) => {
    if (!getMainWindow()) return { ok: false }
    const owner = getMainWindow()!
    const result = await exportTranslation(payload, {
      documentsDir: documentsDir(),
      chooseFile: (options) => dialog.showSaveDialog(owner, options)
    })
    if (result.ok) log(`导出翻译 ${result.path}`)
    return result
  })
}
