import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core'
import type { ToolCall } from '@earendil-works/pi-ai'
import { arr, int, obj, opt, str, unsafe, unknown } from '@earendil-works/pi-schema'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import type { LlmConfig } from './config.ts'
import { listPapers, readPaper, savePaper, writeSection, paperToMarkdown, type PaperDoc } from './paper.ts'
import { listDocs, readDoc, saveDoc, type TranslateDoc } from './translateDocs.ts'
import { listSnippets, saveSnippet } from './snippets.ts'
import { listLibs, saveLib, flatten, pickLibs, type GlossaryLib } from './glossaryLibs.ts'
import { listBooks, searchBooks, readBookChunk } from './library.ts'
import { translateSegments } from '../engine/translate.ts'
import { splitSegments } from '../shared/segments.ts'
import { joinResume } from '../shared/paperText.ts'
import { paperToDocx } from './exportPaper.ts'
import { exportTranslation } from './translationService.ts'
import { asUserFileOperation, serialize, writeBytesAtomic, writeTextAtomic } from './atomic.ts'
import { assertUserFileWritable } from './paths.ts'
import { paperOutcome, translationOutcome } from './documentTasks.ts'
import { ok as resultOk, fail as resultFail, type ToolResult } from '../shared/toolResult.ts'
import { enumParam, validateDirectArguments } from '../pi/tooling.ts'
import { verifyArtifact } from './artifactVerification.ts'
import { academicExecutionContext, academicFingerprint, createAcademicWorkflow, runAcademicWorkflow, type AcademicWorkflowPlan } from './academicWorkflow.ts'
import { ACADEMIC_READONLY_TOOL_NAMES, type AcademicRef, type AcademicResourceType, type AcademicStateStore, type ArtifactExpectation, type AcademicExecutionContext } from '../shared/academicTypes.ts'

export const ACADEMIC_READONLY_TOOLS = new Set<string>(ACADEMIC_READONLY_TOOL_NAMES)
const resourceTypes = ['paper', 'doc', 'snippet', 'glossary', 'book'] as const
const refSchema = obj({ type: enumParam(resourceTypes), id: str({ minLength: 1 }), rev: unsafe(unknown({ description: '读取返回的修订号或内容哈希；新建为 0' })) })
const requestKeySchema = str({ minLength: 1, description: '本次写操作唯一幂等键；重复请求必须复用原键及全部原参数' })
const expectedSchema = obj({ includes: opt(arr(str())), excludes: opt(arr(str())), equals: opt(str()), sha256: opt(str()), tables: opt(arr(obj({ sheet: opt(str()), rows: arr(arr(str())) }))) })
const snapshot = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const nativeResult = (result: ToolResult): ToolResult & AgentToolResult<Record<string, unknown>> => ({ ...result, details: result.details ?? {}, structuredContent: snapshot(result.structuredContent ?? result.details ?? {}) as never })
const ok = (text: string, value?: Record<string, unknown>) => nativeResult(resultOk(text, value))
const fail = (text: string, value?: Record<string, unknown>) => nativeResult(resultFail(text, value))

/** Actual domain service defaults; tests may replace model calls, never need real credentials/data. */
export const academicDomainServices = {
  listPapers, readPaper, savePaper, writeSection, listDocs, readDoc, saveDoc, listSnippets, saveSnippet,
  listLibs, saveLib, listBooks, searchBooks, readBookChunk, translateSegments, paperToDocx, paperToMarkdown, exportTranslation
}
export interface AcademicTaskToolDependencies {
  cfg: LlmConfig | ((task: 'paper' | 'translate') => LlmConfig | Promise<LlmConfig>)
  workingDirectory: string
  store: AcademicStateStore
  /** Called after ChatSession hooks; optional extra domain approval, not a bypass of session policy. */
  approveWrite?: (request: { tool: string; args: Readonly<Record<string, unknown>> }, signal?: AbortSignal) => Promise<boolean>
  /** Main thread owns save-dialog/export path selection. No model-chosen output path is accepted. */
  chooseExport: (request: { ref: AcademicRef; format: 'md' | 'docx'; defaultPath: string }, signal?: AbortSignal) => Promise<string | null>
  services?: Partial<typeof academicDomainServices>
  /** Host lookup by the actual executor ID; never sourced from model arguments. */
  getExecutionContext?: (toolCallId: string) => AcademicExecutionContext | undefined
  /** Bind the built ChatSession.executeApprovedTool via a closure for workflow execution. */
  executeApproved?: (name: string, args: Record<string, unknown>, signal?: AbortSignal, context?: AcademicExecutionContext) => Promise<ToolResult>
}

// Readers regenerate derived updatedAt fields (including translation segments) on every open.
// A legacy revision digest must describe content, rather than those read-time clocks.
const stableContent = (value: unknown): unknown => Array.isArray(value) ? value.map(stableContent) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'updatedAt').map(([key, entry]) => [key, stableContent(entry)])) : value

export function academicRef(type: Exclude<AcademicResourceType, 'artifact'>, value: Record<string, unknown>): AcademicRef {
  // Zero is reserved for create-if-absent. Existing legacy/initial revision-zero objects use a digest.
  return { type, id: String(value.id), rev: typeof value.rev === 'number' && value.rev > 0 ? value.rev : academicFingerprint(stableContent(value)) }
}

/** Feed these extraTools into ChatSession: it remains the sole owner of before/after hooks and permissions. */
export function createAcademicTaskTools(deps: AcademicTaskToolDependencies): AgentTool<any>[] {
  const services = { ...academicDomainServices, ...deps.services }
  const cfg = (task: 'paper' | 'translate') => typeof deps.cfg === 'function' ? deps.cfg(task) : deps.cfg
  const executionContext = (toolCallId: string): AcademicExecutionContext | undefined =>
    academicExecutionContext({ ...deps.getExecutionContext?.(toolCallId), toolCallId })
  const ensureRef = (ref: AcademicRef): void => {
    if (!ref || !resourceTypes.includes(ref.type as typeof resourceTypes[number]) || !ref.id?.trim() ||
      !(typeof ref.rev === 'string' && ref.rev.length > 0 || typeof ref.rev === 'number' && Number.isSafeInteger(ref.rev) && ref.rev >= 0)) throw new Error('资源必须按 type + id + rev 定位')
  }
  const records = async (type: string, projectId?: string): Promise<Record<string, unknown>[]> => {
    switch (type) {
      case 'paper': return await Promise.all((await services.listPapers()).map((item) => services.readPaper(item.id))).then((all) => all.filter(Boolean)) as unknown as Record<string, unknown>[]
      case 'doc': return await Promise.all((await services.listDocs()).map((item) => services.readDoc(item.id))).then((all) => all.filter(Boolean)) as unknown as Record<string, unknown>[]
      case 'snippet': return await services.listSnippets(projectId) as unknown as Record<string, unknown>[]
      case 'glossary': return await services.listLibs(projectId) as unknown as Record<string, unknown>[]
      case 'book': return await services.listBooks() as unknown as Record<string, unknown>[]
      default: throw new Error('不支持的学术资源类型')
    }
  }
  const read = async (ref: AcademicRef, allowMissing = false, projectId?: string): Promise<Record<string, unknown> | null> => {
    ensureRef(ref)
    const value = ref.type === 'paper' ? await services.readPaper(ref.id) : ref.type === 'doc' ? await services.readDoc(ref.id) :
      (await records(ref.type, projectId)).find((item) => item.id === ref.id) ?? null
    if (!value) {
      if (allowMissing && ref.rev === 0) return null
      throw new Error('目标资源不存在；不会按相同 ID 切换到其他资源类型')
    }
    if (ref.rev === 0) throw new Error('REV_CONFLICT：rev=0 仅可新建，目标已存在，请读取现有引用')
    if (academicRef(ref.type as typeof resourceTypes[number], value as unknown as Record<string, unknown>).rev !== ref.rev) throw new Error('REV_CONFLICT：目标资源修订已变化，请重新读取')
    return value as unknown as Record<string, unknown>
  }
  const committed = async (type: 'paper' | 'doc' | 'snippet' | 'glossary', saved: Record<string, unknown>): Promise<ToolResult> => {
    const ref = academicRef(type, saved)
    const actual = await read(ref, false, typeof saved.projectId === 'string' ? saved.projectId : undefined)
    if (academicFingerprint(stableContent(actual)) !== academicFingerprint(stableContent(saved))) throw new Error('领域保存回读与返回内容不匹配，未登记产物')
    return ok('领域服务已提交并回读确认', { refs: [ref], value: actual })
  }
  const readTool = (name: string, description: string, parameters: any, work: (args: any, signal?: AbortSignal) => Promise<ToolResult>): AgentTool<any> & { readOnly: true } => ({
    name, label: description, description, parameters, readOnly: true, replay: 'safe', executionMode: 'parallel',
    execute: async (_id, args, signal) => {
      try { signal?.throwIfAborted(); return nativeResult(await work(snapshot(args), signal)) }
      catch (error) { return fail(error instanceof Error ? error.message : String(error)) }
    }
  })
  const writeTool = (name: string, description: string, parameters: any, work: (args: any, signal?: AbortSignal, context?: AcademicExecutionContext) => Promise<ToolResult>): AgentTool<any> => ({
    name, label: description, description, parameters, replay: 'never', executionMode: 'sequential',
    execute: async (id, raw, signal) => {
      // Freeze the caller's snapshot before awaiting approval; mutation of raw cannot change the approved request.
      const args = snapshot(raw) as Record<string, unknown>
      const context = executionContext(id)
      const requestKey = args.requestKey
      if (typeof requestKey !== 'string' || !requestKey.trim() || requestKey.length > 300) return fail('写操作必须携带 1～300 字符幂等键')
      return serialize(`${deps.store.namespace}:academic-writes`, async () => {
        const fingerprint = academicFingerprint({ name, args })
        try {
          signal?.throwIfAborted()
          const receipt = await deps.store.getReceipt(requestKey)
          if (receipt) {
            if (receipt.fingerprint !== fingerprint) return fail('幂等键已用于不同工具或参数')
            if (receipt.status === 'done' && receipt.result) return nativeResult(snapshot(receipt.result))
            return fail(receipt.error || '上次操作未确认提交；请人工核验，不自动重放写操作')
          }
          if (deps.approveWrite && !await deps.approveWrite({ tool: name, args: snapshot(args) }, signal)) return fail('领域写操作未获批准')
          signal?.throwIfAborted()
          const provenance = context ? { executionContext: context } : {}
          await deps.store.saveReceipt(requestKey, { fingerprint, status: 'pending', ...provenance })
          const result = nativeResult(await work(args, signal, context))
          if (result.isError) throw new Error(result.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n'))
          await deps.store.saveReceipt(requestKey, { fingerprint, status: 'done', result: snapshot(result), ...provenance })
          return result
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          // A pending marker intentionally survives uncertain commits / receipt-write errors.
          return fail(message, { error: message, requestKey, refs: [] })
        }
      })
    }
  })
  const tools: AgentTool<any>[] = [
    readTool('academic_list', '列出真实学术领域资源及类型化修订引用', obj({ type: enumParam(resourceTypes), projectId: opt(str()) }), async (args) => {
      const values = await records(args.type, args.projectId)
      return ok('已读取领域资源', { items: values.map((value) => ({ ref: academicRef(args.type, value), title: value.title ?? value.name ?? value.text, projectId: value.projectId })) })
    }),
    readTool('academic_read', '按类型、ID和修订回读学术资源', obj({ ref: refSchema, projectId: opt(str()), chunkIndex: opt(int({ minimum: 0 })) }), async (args, signal) => {
      const value = await read(args.ref, false, args.projectId)
      if (args.ref.type === 'book') {
        signal?.throwIfAborted()
        const chunk = await services.readBookChunk(args.ref.id, args.chunkIndex ?? 0, 8)
        if (!chunk.ok) throw new Error(chunk.error || '馆藏内容读取失败')
        return ok(chunk.text, { ref: args.ref, value, chunk })
      }
      return ok(JSON.stringify(value), { ref: args.ref, value })
    }),
    readTool('academic_library_search', '调用馆藏检索领域服务查找证据', obj({ query: str({ minLength: 1 }), bookId: opt(str()), limit: opt(int({ minimum: 1, maximum: 50 })) }), async (args) =>
      ok('馆藏检索完成', { hits: await services.searchBooks(args.query, args.bookId ?? '', Math.min(args.limit ?? 20, 50)) })),
    readTool('academic_verify_artifact', '回读文档正文或表格并与期望核对（非版式或科学事实审查）', obj({ path: str({ minLength: 1 }), expected: expectedSchema }), async (args, signal) => {
      const verification = await verifyArtifact({ path: args.path, expected: args.expected, workingDirectory: deps.workingDirectory, signal })
      return verification.ok ? ok('产物正文回读核验通过', { verification, refs: [{ type: 'artifact', id: verification.path, rev: verification.sha256 }] }) : fail(verification.error || '核验失败', { verification, refs: [] })
    }),
    writeTool('academic_save_document', '经领域服务新建或保存论文/译文，rev=0仅可新建；提交后回读', obj({ requestKey: requestKeySchema, ref: refSchema, value: unsafe(unknown()) }), async (args, signal) => {
      if (args.ref.type !== 'paper' && args.ref.type !== 'doc') throw new Error('仅支持论文或译文保存')
      const current = await read(args.ref, true)
      if (!args.value || typeof args.value !== 'object' || Array.isArray(args.value)) throw new Error('文稿必须是对象')
      if (args.value.id !== undefined && args.value.id !== args.ref.id) throw new Error('文稿ID与引用不一致')
      signal?.throwIfAborted()
      const input = { ...args.value, id: args.ref.id, rev: typeof current?.rev === 'number' ? current.rev : 0 }
      const options = { createOnly: args.ref.rev === 0 }
      const saved = args.ref.type === 'paper' ? await services.savePaper(input as PaperDoc, options) : await services.saveDoc(input, options)
      return committed(args.ref.type, saved as unknown as Record<string, unknown>)
    }),
    writeTool('academic_write_section', '调用原生论文写作服务并仅在完整成功后提交目标章节', obj({ requestKey: requestKeySchema, ref: refSchema, sectionId: str({ minLength: 1 }), instruction: str({ minLength: 1 }), words: int({ minimum: 50, maximum: 20000 }), mode: opt(enumParam(['resume', 'replace'])) }), async (args, signal) => {
      if (args.ref.type !== 'paper') throw new Error('章节写作只接受 paper 引用')
      const doc = await read(args.ref) as unknown as PaperDoc
      if (!doc.sections.some((section) => section.id === args.sectionId)) throw new Error('目标章节不存在')
      const activeSignal = signal ?? new AbortController().signal
      const result = await services.writeSection(await cfg('paper'), { doc, sectionId: args.sectionId, instruction: args.instruction, words: args.words, ...(args.mode === 'resume' ? { mode: 'resume' as const } : {}) }, activeSignal, () => undefined)
      const outcome = paperOutcome(result)
      if (outcome.status !== 'done') throw new Error(outcome.detail)
      activeSignal.throwIfAborted()
      await read(args.ref)
      const updated = { ...doc, sections: doc.sections.map((section) => section.id !== args.sectionId ? section :
        { ...section, status: 'draft' as const, content: args.mode === 'resume' ? joinResume(section.content, result.text!, doc.lang) : result.text! }) }
      const saved = await services.savePaper(updated)
      return committed('paper', saved as unknown as Record<string, unknown>)
    }),
    writeTool('academic_translate', '调用原生翻译服务，逐段完整性检查后保存，不把部分失败当整篇成功', obj({ requestKey: requestKeySchema, ref: refSchema, target: str({ minLength: 1 }), style: opt(enumParam(['academic', 'literal', 'plain'])) }), async (args, signal) => {
      if (args.ref.type !== 'doc') throw new Error('翻译只接受 doc 引用')
      const doc = await read(args.ref) as unknown as TranslateDoc
      const segments = splitSegments(doc.text)
      if (!segments.length) throw new Error('原文为空')
      const glossary = flatten(pickLibs(await services.listLibs(doc.projectId), doc.glossaryUse))
      const activeSignal = signal ?? new AbortController().signal
      const out = await services.translateSegments(await cfg('translate'), { segments, target: args.target, style: args.style ?? 'academic', glossary, bypassCache: true }, activeSignal, {}, 3)
      const outcome = translationOutcome(out, segments.length)
      if (outcome.status !== 'done') throw new Error(outcome.detail)
      activeSignal.throwIfAborted()
      await read(args.ref)
      const saved = await services.saveDoc({ ...doc, out, target: args.target, style: args.style ?? 'academic' })
      return committed('doc', saved as unknown as Record<string, unknown>)
    }),
    writeTool('academic_save_snippet', '调用素材服务保存证据，使用内容哈希修订核对', obj({ requestKey: requestKeySchema, ref: refSchema, value: unsafe(unknown()) }), async (args, signal) => {
      if (args.ref.type !== 'snippet') throw new Error('只接受 snippet 引用')
      await read(args.ref, true, args.value?.projectId)
      if (!args.value || typeof args.value.text !== 'string' || !args.value.text.trim()) throw new Error('素材正文为空')
      signal?.throwIfAborted()
      const saved = await services.saveSnippet({ ...args.value, id: args.ref.id })
      return committed('snippet', saved as unknown as Record<string, unknown>)
    }),
    writeTool('academic_save_glossary', '调用术语库服务保存导入库；全局/项目历史库仅支持读取', obj({ requestKey: requestKeySchema, ref: refSchema, value: unsafe(unknown()) }), async (args, signal) => {
      if (args.ref.type !== 'glossary' || args.ref.id === 'global' || args.ref.id.startsWith('project:')) throw new Error('只写独立导入术语库，避免隐式修改旧全局/项目库')
      await read(args.ref, true)
      if (!args.value || !Array.isArray(args.value.entries) || !args.value.entries.length || args.value.entries.some((entry: any) => !entry?.src?.trim() || !entry?.dst?.trim())) throw new Error('术语条目需要非空原词和译法')
      signal?.throwIfAborted()
      const all = await services.saveLib({ ...args.value, id: args.ref.id, source: 'imported', updatedAt: Date.now() } as GlossaryLib)
      const saved = all.find((lib) => lib.id === args.ref.id)
      if (!saved) throw new Error('术语库保存未返回目标')
      return committed('glossary', saved as unknown as Record<string, unknown>)
    }),
    writeTool('academic_export', '主线程选路后调用领域导出，并回读内容核验；仅通过核验才登记文件引用', obj({ requestKey: requestKeySchema, ref: refSchema, format: enumParam(['md', 'docx']), mode: opt(enumParam(['mono', 'dual'])), expected: expectedSchema }), async (args, signal) => {
      if (args.ref.type !== 'paper' && args.ref.type !== 'doc') throw new Error('仅论文/译文可导出')
      const doc = await read(args.ref)
      const selected = await deps.chooseExport({ ref: snapshot(args.ref), format: args.format, defaultPath: path.join(deps.workingDirectory, `academic-${args.ref.type}-${args.ref.id}.${args.format}`) }, signal)
      if (!selected) throw new Error('导出已取消，未登记文件产物')
      const file = path.resolve(deps.workingDirectory, selected)
      if (path.extname(file).toLowerCase() !== `.${args.format}`) throw new Error('导出选路扩展名与格式不一致')
      assertUserFileWritable(file)
      signal?.throwIfAborted()
      await read(args.ref)
      if (args.ref.type === 'paper') {
        const paper = doc as unknown as PaperDoc
        const content = args.format === 'docx' ? await services.paperToDocx(paper, 'gbt', 'full', { fontFamily: paper.style?.fontFamily, fontSizePt: paper.style?.fontSizePt ?? 12, lineHeight: paper.style?.lineHeight ?? 1.75, marginMm: paper.style?.marginMm ?? 22 }) : services.paperToMarkdown(paper, 'gbt')
        signal?.throwIfAborted()
        await asUserFileOperation(async () => { await fs.mkdir(path.dirname(file), { recursive: true }); if (typeof content === 'string') await writeTextAtomic(file, content); else await writeBytesAtomic(file, content) })
      } else {
        const translation = doc as unknown as TranslateDoc
        const segments = splitSegments(translation.text)
        if (translationOutcome(translation.out, segments.length).status !== 'done') throw new Error('译文不完整，不导出为完整产物')
        const mode = args.mode ?? 'mono'
        const payload = args.format === 'docx' ? { format: 'docx' as const, mode, segments, out: translation.out, name: translation.name } :
          { markdown: (mode === 'dual' ? segments.flatMap((source, i) => [source, translation.out[i]]) : translation.out).join('\n\n'), name: `${translation.name}.md` }
        const result = await services.exportTranslation(payload, { documentsDir: deps.workingDirectory, chooseFile: async () => ({ canceled: false, filePath: file }),
          writeFile: async (target, content) => asUserFileOperation(async () => { await fs.mkdir(path.dirname(target), { recursive: true }); if (typeof content === 'string') await writeTextAtomic(target, content); else await writeBytesAtomic(target, content) }) })
        if (!result.ok) throw new Error(result.error || '导出失败')
      }
      const verification = await verifyArtifact({ path: file, expected: args.expected as ArtifactExpectation, workingDirectory: deps.workingDirectory, authorizedExportPath: file, signal })
      if (!verification.ok) return fail(verification.error || '导出内容回读不匹配', { verification, refs: [] })
      return ok('领域导出已保存且正文核验通过', { verification, refs: [{ type: 'artifact', id: file, rev: verification.sha256 }], sourceRef: args.ref })
    })
  ]
  const allowedTools = new Set(tools.map((tool) => tool.name))
  const validateStep = (name: string, args: Record<string, unknown>, deferredRef: boolean): void => {
    const tool = tools.find((entry) => entry.name === name)
    if (!tool) throw new Error('工作流步骤工具不存在')
    const parameters = snapshot(tool.parameters) as { properties: Record<string, unknown>; required?: string[] }
    if (deferredRef) {
      // The runner replaces ref with a committed reference; validate every other argument now.
      parameters.properties.ref = {}
      parameters.required = parameters.required?.filter((key) => key !== 'ref')
    }
    validateDirectArguments({ ...tool, parameters }, { type: 'toolCall', id: 'workflow-plan', name, arguments: args as ToolCall['arguments'] })
  }
  tools.push(
    readTool('academic_workflow_read', '读取持久化学术工作流及已提交产物', obj({ id: str({ minLength: 1 }) }), async (args) => {
      const run = await deps.store.getWorkflow(args.id)
      if (!run) throw new Error('工作流不存在')
      return ok('已读取工作流', { workflow: run })
    }),
    writeTool('academic_workflow_create', '创建持久化学术工作流计划，不立即执行领域写入', obj({ requestKey: requestKeySchema, title: str({ minLength: 1 }), steps: arr(obj({ id: str({ minLength: 1 }), tool: str({ minLength: 1 }), args: unsafe(unknown()), refFrom: opt(str()) })) }), async (args, _signal, context) => {
      const workflow = await createAcademicWorkflow(args as unknown as AcademicWorkflowPlan, { store: deps.store, allowedTools, validateStep }, context)
      return ok('工作流已保存，可按修订继续', { workflow })
    })
  )
  // Do not hold the global write lock here: each approved child write acquires it independently.
  tools.push({
    name: 'academic_workflow_resume', label: '继续学术工作流', description: '每一步重新进入 ChatSession 审批/hooks；遇失败停止，检查点可恢复，不自动重放中断写入', replay: 'never', executionMode: 'sequential',
    parameters: obj({ id: str({ minLength: 1 }), revision: int({ minimum: 1 }), maxSteps: opt(int({ minimum: 1, maximum: 50 })) }),
    execute: async (id, args, signal) => {
      try {
        if (!deps.executeApproved) return fail('未装配 ChatSession.executeApprovedTool，拒绝绕过审批执行工作流')
        const workflow = await runAcademicWorkflow({ ...args, signal, executionContext: executionContext(id) }, { store: deps.store, allowedTools, executeApproved: deps.executeApproved })
        return workflow.status === 'failed' || workflow.status === 'cancelled' || workflow.error ? fail(workflow.error || '工作流已取消', { workflow }) : ok(workflow.status === 'done' ? '工作流全部步骤已提交' : '工作流已暂停，尚未全部完成', { workflow })
      } catch (error) { return fail(error instanceof Error ? error.message : String(error)) }
    }
  })
  return tools
}
