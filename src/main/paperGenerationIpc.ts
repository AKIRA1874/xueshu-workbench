import { randomUUID } from 'crypto'
import { llmFor, loadConfig, type ModelRef } from './config'
import { runDocumentTask, paperOutcome, paperTaskOutput, confirmDocumentTasksForSaved } from './documentTasks'
import { taskStore } from './taskRuns'
import { flatten, listLibs, pickLibs } from './glossaryLibs'
import { jobStart } from './jobs'
import { streamChat } from './llm'
import { askPaper, gatherFacts, suggestAbstract, suggestOutline, writeSection, readPaper, savePaper, type PaperDoc } from './paper'
import { duplicateParagraphs, joinResume } from '../shared/paperText'
import type { DocumentIpcDependencies } from './documentIpc'

export interface PaperGenerationIpcDependencies extends Pick<DocumentIpcDependencies, 'ipc' | 'send' | 'log' | 'documentJobs'> {}

/** Owns paper generation jobs, replacement and cancellation, without document file access. */
export function registerPaperGenerationIpc(deps: PaperGenerationIpcDependencies): void {
  const { ipc, send, log } = deps
  // ---------- 论文 ----------
  /** 每个写作任务一个 controller：大纲与各章节互不干扰，重复点击只替换自己 */
  const paperJobs = new Map<string, AbortController>()
  const takePaperJob = (key: string, reason: string): AbortController => {
    const prev = paperJobs.get(key)
    if (prev && !prev.signal.aborted) prev.abort(reason)
    const controller = new AbortController()
    paperJobs.set(key, controller)
    return controller
  }
  const paperAbortReason = (signal: AbortSignal): string => {
    const why = String(signal.reason ?? '')
    if (why === 'replaced') return '已被同一章节的新任务替换'
    if (why === 'user') return '你停止了本次写作'
    if (why === 'timeout') return '超时'
    if (why === 'unmount') return '页面已关闭'
    return '已取消'
  }

  /** 论文内容翻译：保留 Markdown、公式、引用键，术语库优先 */
  ipc.handle(
    'paper:translate',
    async (_e, req: { doc?: PaperDoc; text: string; target?: string; model?: ModelRef }) => {
      const text = String(req?.text ?? '').trim()
      if (!text) return { ok: false, error: '这一节还没有内容', text: '' }
      const target = req?.target === 'English' ? 'English' : '中文'
      const cfg = await loadConfig()
      let glossary = ''
      try {
        const libs = await listLibs(req?.doc?.projectId)
        const picked = flatten(pickLibs(libs, req?.doc?.glossaryUse)).slice(0, 80)
        if (picked.length) glossary = picked.map((x) => `${x.src} → ${x.dst}`).join('\n')
      } catch {
        /* 术语库读不到不影响翻译 */
      }
      const system = [
        `你是学术论文翻译。把用户给出的论文内容翻译成${target}。`,
        '硬性要求：',
        '1. 保留全部 Markdown 标记：**加粗**、*斜体*、# 标题、列表符号、表格竖线、代码反引号，原样保留。',
        '2. 保留 $...$、$$...$$ 公式与其中 LaTeX 命令，不改写。',
        '3. 保留 [@citation-key] 引用键、\\cite{}、图片/链接地址，原样不动。',
        '4. 只输出译文本身，不要解释、不要加引号、不要输出“译文：”之类前缀。',
        '5. 学术书面语，术语前后一致。',
        glossary ? `术语对照（优先采用）：\n${glossary}` : ''
      ]
        .filter(Boolean)
        .join('\n')
      const res = await streamChat(
        llmFor(cfg, req?.model ?? cfg.defaults.paper),
        [
          { role: 'system', content: system },
          { role: 'user', content: text }
        ],
        () => {},
        AbortSignal.timeout(180000)
      )
      if (!res.ok) return { ok: false, error: res.error || '翻译失败', text: '' }
      return { ok: true, text: res.text.trim() }
    }
  )

  ipc.handle(
    'paper:write',
    async (_e, req: { doc: PaperDoc; sectionId: string; instruction?: string; words?: number; mode?: 'resume'; model?: ModelRef; workflow?: 'fixed' | 'autonomous' }) => {
      const sectionId = String(req?.sectionId ?? '')
      const doc = req?.doc
      const sec = doc?.sections?.find((section) => section.id === sectionId)
      if (!doc || !sec) return { ok: false, error: '找不到这一节', text: '' }
      const jobKey = `sec:${doc.id}:${sectionId}`
      if ((await deps.documentJobs?.list({ type: 'paper', id: doc.id }))?.some((job) => job.status === 'running')) return { ok: false, text: '', error: '这篇文稿已有后台任务，请先等待或取消' }
      const controller = takePaperJob(jobKey, 'replaced')
      const registryId = `paper:${doc.id}:${sectionId}:${randomUUID()}`
      try {
        await deps.documentJobs?.begin({ jobId: registryId, type: 'paper', id: doc.id, sectionId, text: sec.content, baselineText: sec.content, baselineRev: doc.rev }, controller)
      } catch (error) {
        paperJobs.delete(jobKey)
        return { ok: false, text: '', error: String(error) }
      }
      let streamed = ''
      const base = req.mode === 'resume' ? sec.content : ''
      const title = `写「${sec.title}」`
      const started = Date.now()
      const seq = started
      log(`开始写「${sec.title}」目标=${req.words ?? 600}字`)
      const execution = await runDocumentTask({
        kind: 'paper',
        jobId: registryId,
        sectionId,
        target: { type: 'paper', id: doc.id, role: 'target' },
        title,
        prompt: `为论文《${doc.title}》撰写章节「${sec.title}」`,
        store: taskStore(),
        notify: (run) => send('tasks:changed', run),
        signal: controller.signal,
        evidence: () => deps.documentJobs?.evidence(registryId),
        registerJob: (id) => {
          const unregister = jobStart({
            id,
            kind: 'paper',
            title,
            paperId: doc.id,
            sectionId
          }, (why) => controller.abort(why))
          return () => {
            unregister()
            if (paperJobs.get(jobKey) === controller) paperJobs.delete(jobKey)
          }
        },
        work: async (taskRunId) => {
          const cfg = await loadConfig()
          const execute = async () => {
            const guard = setTimeout(() => controller.abort('timeout'), 900000)
            try {
              // Abort first, then await provider/SDK/accounting cleanup before finalizing the job.
              const result = await writeSection(
                  llmFor(cfg, req.model ?? cfg.defaults.paper),
                  {
                    doc,
                    sectionId,
                    instruction: String(req.instruction ?? ''),
                    words: Number(req.words) || 600,
                    mode: req.mode === 'resume' ? 'resume' : undefined,
                    workflow: req.workflow === 'autonomous' ? 'autonomous' : 'fixed'
                  },
                  controller.signal,
                  (text) => {
                    if (controller.signal.aborted) return
                    streamed += text
                    deps.documentJobs?.patch(registryId, { text: base + streamed })
                    send('paper:delta', { sectionId, text, seq, docId: doc.id, jobId: registryId })
                  },
                  (status, writeJobId) => send('paper:status', { sectionId, status, jobId: writeJobId, docId: doc.id, documentJobId: registryId })
                )
              if (controller.signal.aborted && controller.signal.reason === 'timeout') {
                throw new Error('这次请求超过 15 分钟仍未结束，已自动停止。请检查端点是否可用后重试。')
              }
              return result
            } finally {
              if (guard) clearTimeout(guard)
            }
          }
          return deps.documentJobs
            ? deps.documentJobs.run(registryId, taskRunId, llmFor(cfg, req.model ?? cfg.defaults.paper), { tokenBudget: cfg.runtime?.tokenBudget, maxRequests: cfg.runtime?.maxTurns }, execute)
            : execute()
        },
        evaluate: paperOutcome,
        output: (result) => result.ok && result.text?.trim()
          ? paperTaskOutput(sectionId, req.mode === 'resume'
              ? joinResume(sec.content, result.text, doc.lang === 'en' ? 'en' : 'zh')
              : result.text)
          : undefined,
        finalize: async (execution) => {
          if (!deps.documentJobs) return
          let saveError: string | undefined
          const result = execution.result
          const text = execution.status === 'done' && !controller.signal.aborted && result?.ok && result.text?.trim()
            ? (req.mode === 'resume' ? joinResume(sec.content, result.text, doc.lang === 'en' ? 'en' : 'zh') : result.text)
            : base + streamed
          let savedRev: number | undefined
          if (execution.status === 'done' && result?.ok && !controller.signal.aborted) {
            try {
              const current = await readPaper(doc.id)
              const target = current?.sections.find((section) => section.id === sectionId)
              if (controller.signal.aborted) throw new Error('写作已取消，未保存生成结果')
              if (!current || !target || (target.content !== sec.content && target.content !== text)) throw new Error('章节在后台生成期间被修改；结果已保留在任务快照，请手动合并')
              const saved = await savePaper({ ...current, sections: current.sections.map((section) => section.id === sectionId ? { ...section, content: text, status: 'draft' } : section) })
              savedRev = saved.rev
            } catch (error) { saveError = String(error) }
          }
          await deps.documentJobs.finish(registryId, saveError ? 'failed' : execution.status, { text, ...(savedRev !== undefined ? { savedRev } : {}), ...(saveError || execution.error ? { error: saveError || execution.error } : {}) })
          if (saveError) throw new Error(saveError)
          return { savedRev }
        }
      })
      if (execution.status === 'failed') return { ok: false, text: '', error: execution.error || '论文写作失败', taskRunId: execution.taskRunId }
      log(`写完「${sec.title}」${Date.now() - started}ms status=${execution.status} ${execution.error ?? ''}`)
      if (!execution.result) {
        const cancelled = execution.status === 'cancelled'
        return {
          ok: false,
          text: '',
          error: cancelled ? `已取消：${paperAbortReason(controller.signal)}` : execution.error || '论文写作失败',
          ...(cancelled ? { reason: String(controller.signal.reason ?? '') } : {}),
          taskRunId: execution.taskRunId
        }
      }
      if (controller.signal.aborted && controller.signal.reason !== 'timeout') {
        return {
          ...execution.result,
          ok: false,
          text: '',
          error: `已取消：${paperAbortReason(controller.signal)}`,
          reason: String(controller.signal.reason ?? ''),
          taskRunId: execution.taskRunId
        }
      }
      return { ...execution.result, text: execution.result.text ?? '', taskRunId: execution.taskRunId }
    }
  )

  /**
   * polish 只做三类**局部**操作（v9 §4.1/§4.4）：重复段改写、跨节/段交界缝合、一致性清单。
   * 不再整节重写——整节重写会把字数控制全部作废，还可能半句收尾。
   * 返回 { from, to }，由渲染端在正文里定位替换；没有可改处就返回空 from。
   */
  ipc.handle(
    'paper:polish',
    async (_e, payload: { text: string; lang?: string; op?: 'dedupe' | 'stitch' }) => {
      const text = String(payload?.text ?? '').trim()
      if (!text) return { ok: false, error: '这一节还没有正文', from: '', to: '' }
      const cfg = await loadConfig()
      const en = payload?.lang === 'en'
      const op = payload?.op === 'stitch' ? 'stitch' : 'dedupe'
      const paras = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)
      let from = ''
      let task = ''
      if (op === 'dedupe') {
        const dups = duplicateParagraphs(text)
        if (!dups.length) return { ok: true, from: '', to: '', note: '没有发现高度重复的段落' }
        from = paras[dups[0]]
        task = en
          ? 'Rewrite ONLY this paragraph: keep its argument, data, citation keys and conclusion; remove what repeats earlier paragraphs; keep roughly the same length. Output the rewritten paragraph only.'
          : '只重写这一段：保留它的论点、数据、引用 key 与结论，删掉与前文重复的表述，长度与原文接近。只输出改写后的这一段。'
      } else {
        let idx = -1
        for (let i = 1; i < paras.length; i += 1) {
          if (/^(此外|同时|另外|然而|而且|再者)/.test(paras[i])) {
            idx = i
            break
          }
        }
        if (idx < 0) return { ok: true, from: '', to: '', note: '没有发现需要缝合的段落交界' }
        const prevLast = (paras[idx - 1].split(/(?<=[。！？.!?])/).filter(Boolean).slice(-1)[0] ?? '').trim()
        const nextFirst = (paras[idx].split(/(?<=[。！？.!?])/)[0] ?? '').trim()
        from = prevLast ? `${prevLast}\n${nextFirst}` : nextFirst
        task = en
          ? 'Rewrite ONLY these two boundary sentences so the transition is natural and picks up the previous conclusion. Do not touch other sentences, do not add claims. Output the two rewritten sentences in order.'
          : '只改写这两句的交界：让过渡自然、承接上一句的结论；不要改写两段的其他句子，不要新增论点。按原顺序输出改写后的两句。'
      }
      const system = [
        en ? 'You are an academic copy editor working on a tiny snippet.' : '你是中文学术论文的文字编辑，只改极小的一段。',
        'Keep numbers, citations ([1], [@key]), terms and direct quotes unchanged; no preamble, no explanation.',
        task
      ].join('\n')
      const res = await streamChat(
        llmFor(cfg, cfg.defaults.paper),
        [
          { role: 'system', content: system },
          { role: 'user', content: from }
        ],
        () => {},
        AbortSignal.timeout(180000)
      )
      if (!res.ok) return { ok: false, error: res.error || '润色失败', from: '', to: '' }
      const to = res.text.trim()
      if (!to || to === from) return { ok: true, from: '', to: '', note: '没有需要改的地方' }
      return { ok: true, from, to }
    }
  )

  /** 取材轮：不流式、不出正文，只产事实卡（v9 §4.3） */
  ipc.handle('paper:facts', async (_e, payload: { doc: PaperDoc; sectionId: string; model?: ModelRef }) => {
    const cfg = await loadConfig()
    const controller = takePaperJob(`facts:${payload?.sectionId ?? ''}`, 'replaced')
    const res = await gatherFacts(
      llmFor(cfg, payload?.model ?? cfg.defaults.paper),
      payload?.doc,
      String(payload?.sectionId ?? ''),
      controller.signal
    )
    return res
  })

  ipc.handle('paper:abort', async (_e, key?: string) => {
    if (key) {
      const requested = String(key)
      const direct = paperJobs.get(requested) ?? paperJobs.get(`sec:${requested}`)
      if (direct) direct.abort('user')
      else {
        // sectionId 不全局唯一；旧接口只带 sectionId 时取消所有匹配文稿中的同名节，
        // 绝不把它当作某一篇指定论文的唯一身份。
        for (const [jobKey, controller] of paperJobs) {
          if (jobKey.endsWith(`:${requested}`)) controller.abort('user')
        }
      }
      return true
    }
    for (const controller of paperJobs.values()) controller.abort('user')
    return true
  })

  ipc.handle('paper:outline', async (_e, payload: { doc: PaperDoc; model?: ModelRef }) => {
    const cfg = await loadConfig()
    const doc = payload?.doc
    const controller = takePaperJob('outline', 'replaced')
    log(`生成大纲 ${doc?.title ?? ''}`)
    const res = await suggestOutline(llmFor(cfg, payload?.model ?? cfg.defaults.paper), doc, controller.signal)
    if (!res.ok && controller.signal.aborted) {
      return { ...res, error: `已取消：${paperAbortReason(controller.signal)}` }
    }
    return res
  })

  /** 摘要 AI：正文提炼 → 四要素 + 3 版摘要 */
  ipc.handle('paper:abstract', async (_e, doc: PaperDoc) => {
    const cfg = await loadConfig()
    const controller = takePaperJob('abstract', 'replaced')
    const started = Date.now()
    log(`摘要 AI 开始 ${doc?.title ?? ''}`)
    const res = await suggestAbstract(llmFor(cfg, cfg.defaults.paper), doc, controller.signal)
    log(`摘要 AI 结束 ${Date.now() - started}ms ok=${res.ok} ${res.error ?? ''}`)
    if (!res.ok && controller.signal.aborted) {
      return { ...res, error: `已取消：${paperAbortReason(controller.signal)}` }
    }
    return res
  })

  /** 论文页右侧 AI 对话：带当前论文/当前节上下文回答 */
  ipc.handle(
    'paper:ask',
    async (
      _e,
      payload: {
        doc: PaperDoc
        question: string
        sectionId?: string
        history?: { role: 'user' | 'assistant'; content: string }[]
        model?: ModelRef | null
        askId?: string
      }
    ) => {
      const cfg = await loadConfig()
      const controller = takePaperJob('ask', 'replaced')
      const askId = String(payload?.askId ?? '')
      const res = await askPaper(
        llmFor(cfg, payload?.model ?? cfg.defaults.paper),
        payload?.doc,
        String(payload?.question ?? ''),
        String(payload?.sectionId ?? ''),
        Array.isArray(payload?.history) ? payload.history.slice(-8) : [],
        controller.signal,
        askId ? (text) => send('paper:ask-delta', { askId, text }) : undefined
      )
      if (!res.ok && controller.signal.aborted) return { ...res, error: `已取消：${paperAbortReason(controller.signal)}` }
      return res
    }
  )
}
