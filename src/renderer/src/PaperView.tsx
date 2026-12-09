import { Select } from './ui'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import MarkupView from './MarkupView'
import StreamText from './StreamText'
import ModuleModelPick from './ModuleModelPick'
import PaperAi from './PaperAi'
import PaperSettings from './PaperSettings'
import GlossaryManager from './GlossaryManager'
import RichEditor from './RichEditor'
import LangSelect from './LangSelect'
import PaperToolbar, { paperSelectionRange, PaperSelectionActions, toolbarAction } from './PaperToolbar'
import PaperMaterials, { type MaterialSource } from './PaperMaterials'
import PaperMetadataPanel from './PaperMetadataPanel'
import PaperReferencesPanel from './PaperReferencesPanel'
import PaperCheckPanel from './PaperCheckPanel'
import { usePaperLibrary } from './usePaperLibrary'
import { observeDocumentJobs, type DocumentJobApi } from './documentJobSubscription'
import RewriteCompare from './RewriteCompare'
import { countPlainChars } from '../../shared/markup'
import { joinResume, linkNumbersToSources, resumeDisplay } from '../../shared/paperText'
import { compileSectionBudget, normalizeSectionContract, validateSectionOutput } from '../../shared/sectionContract'
import type {
  AppConfig,
  CheckResult,
  ExportFormat,
  ExportScope,
  ExportStyle,
  ModelRef,
  GlossaryLib,
  PaperDoc,
  PaperMeta,
  PaperRef,
  PaperSection,
  PaperTemplate,
  Snippet,
  BookHit
} from './types'

const FORMATS: { key: ExportFormat; label: string; desc: string }[] = [
  { key: 'docx', label: 'Word', desc: '宋体正文、标题层级与悬挂缩进都已经排好，可直接交稿' },
  { key: 'pdf', label: 'PDF', desc: 'A4 版式，中文用系统字体，适合打印与送审' },
  { key: 'md', label: 'Markdown', desc: '纯文本，便于继续在别处编辑' },
  { key: 'tex', label: 'LaTeX', desc: '生成 .tex 与同名 .bib，ctexart 模板' },
  { key: 'bib', label: 'BibTeX', desc: '只导出文献表，回填 Zotero 用' }
]

const REF_STYLES: { key: ExportStyle; label: string }[] = [
  { key: 'gbt', label: 'GB/T 7714' },
  { key: 'apa', label: 'APA 7' },
  { key: 'mla', label: 'MLA 9' },
  { key: 'chicago', label: 'Chicago' },
  { key: 'ieee', label: 'IEEE' }
]

const SCOPES: { key: ExportScope; label: string; desc: string }[] = [
  { key: 'full', label: '全文', desc: '正文 + 参考文献' },
  { key: 'body', label: '仅正文', desc: '不带文献表' },
  { key: 'refs', label: '仅参考文献', desc: '单独交文献表' }
]

const LEVEL_LABEL: Record<number, string> = { 1: '一级', 2: '二级', 3: '三级' }
const STATUS_LABEL: Record<PaperSection['status'], string> = { todo: '未写', draft: '草稿', done: '完成' }
/** 五阶段（v9 §4.1）：界面只显示当前位置，不给五个并列按钮 */
const STAGE_LABEL: Record<string, string> = {
  draft: '① 起稿',
  outline: '② 大纲',
  write: '③ 写作',
  assemble: '④ 拼装',
  polish: '⑤ 润色'
}

// ---------- 引用编号（与主进程同一套规则） ----------
function citedKeys(text: string): string[] {
  const out: string[] = []
  const push = (raw: string): void => {
    for (const part of raw.split(/[;,]/)) {
      const key = part
        .replace(/@/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .split(' ')[0]
      if (key && !out.includes(key)) out.push(key)
    }
  }
  for (const m of String(text).matchAll(/\[@([^\]]+)\]/g)) push(m[1])
  for (const m of String(text).matchAll(/\\cite[a-zA-Z]*\{([^}]+)\}/g)) push(m[1])
  return out
}

function numberCitations(doc: PaperDoc): Map<string, number> {
  const map = new Map<string, number>()
  const all = [...doc.sections.map((s) => s.content), doc.abstract].join('\n')
  for (const key of citedKeys(all)) if (!map.has(key)) map.set(key, map.size + 1)
  return map
}

/** 字数口径与主进程一致：去标记、去空白 */
function chars(text: string): number {
  return countPlainChars(text)
}

function splitList(value: string): string[] {
  return String(value ?? '')
    .split(/[，,、\n]/)
    .map((x) => x.trim())
    .filter(Boolean)
    .slice(0, 20)
}

function budgetTargetText(doc: PaperDoc): string {
  const target = Number(doc.wordBudget?.target ?? 0)
  return target ? `${target} 字（参考）` : '未设目标'
}

function uid(prefix = 's'): string {
  return `${prefix}${Math.random().toString(36).slice(2, 7)}${Date.now().toString(36).slice(-3)}`
}

export interface PaperProps {
  cfg: AppConfig | null
  /** 侧栏点过来的论文 id；空串表示沿用上一篇 */
  openId: string
  /** 项目素材：插入论文（出口 1）+ 选中存素材（入口 1） */
  snippets: Snippet[]
  onSaveSnippet: (input: Partial<Snippet>) => Promise<Snippet | null>
  /** 对话框里新增自定义模型后，把最新配置回写给 App，避免下拉仍显示旧列表 */
  onCfg?: (cfg: AppConfig) => void
  onChanged: () => void
  /** 点证据里的译文段：跳到翻译页对应段落核对 */
  onOpenTranslate?: (docId: string, segIndex: number) => void
}

export default function PaperView({ cfg, openId, snippets, onSaveSnippet, onCfg, onChanged, onOpenTranslate }: PaperProps): React.JSX.Element {
  const [doc, setDoc] = useState<PaperDoc | null>(null)
  const [papers, setPapers] = useState<PaperMeta[]>([])
  const [sel, setSel] = useState('meta')
  const [tab, setTab] = useState<'materials' | 'refs' | 'check' | 'ai'>('refs')
  const library = usePaperLibrary(openId)
  /** 本模块临时指定的模型；空 = 跟随设置里的「论文写作」默认 */
  const [ppModel, setPpModel] = useState<ModelRef | null>(null)
  /** 仅原生章节生成/续写使用；大纲、取材卡、润色等沿用各自流程。 */
  const [sectionWorkflow, setSectionWorkflow] = useState<'fixed' | 'autonomous'>('fixed')
  /** AI 侧栏独立模型：写作用一个、提问改稿可以用另一个 */
  const [paperAiModel, setPaperAiModel] = useState<ModelRef | null>(null)
  /** 术语库列表：本论文可以按库勾选 */
  const [libs, setLibs] = useState<GlossaryLib[]>([])
  const [mode, setMode] = useState<'rich' | 'edit' | 'preview' | 'split'>('rich')
  const [genId, setGenId] = useState<string | null>(null)
  const [paperStatus, setPaperStatus] = useState<{ text: string; jobId?: string }>({ text: '' })
  /**
   * 流式增量缓冲：50ms 合并一次；text 是「这一回已收到的全部新增字符」，只追加不替换。
   * base 是这一回开始时本节的原正文（续写时才有）：显示永远是 base + text，原文不会被增量替掉（v11 A-03）
   */
  const paperAcc = useRef<{ id: string; text: string; base: string }>({ id: '', text: '', base: '' })
  /** 这一回开始时记下的原正文快照：delta 到达时据此重建缓冲，seq 变了也不会把它丢掉 */
  const paperBaseRef = useRef<{ id: string; base: string }>({ id: '', base: '' })
  /** 「更多 ▾」次级菜单（v11 B-06：工具栏只留一个主操作，其余都收进来） */
  const [moreOpen, setMoreOpen] = useState(false)
  /** 「重写本节」留下的原稿（v11 B-06）：写完可对照、可恢复 */
  const [rewritePrevs, setRewritePrevs] = useState<Record<string, PaperSection>>({})
  /** 当前这一节的资料（v11 B-05）：由主进程逐条取出，资料面板与数字溯源用 */
  const [sourceViews, setSourceViews] = useState<MaterialSource[]>([])
  const [sourceOpen, setSourceOpen] = useState<(MaterialSource & { matchQuote?: string }) | null>(null)
  const [directoryOpen, setDirectoryOpen] = useState(false)
  const [auxiliaryOpen, setAuxiliaryOpen] = useState(false)
  /** 待定位：点了核验问题或待核实条目后，把正文里的那个片段选中 */
  const locateRef = useRef<{ sectionId: string; quote: string; index?: number } | null>(null)
  /** 当前这一节生成任务的序号：比它小的增量是上一轮残留 */
  const paperSeqRef = useRef(0)
  /** 把流式缓冲先落进文档：导出前/落盘前/切走前/停止时统一走它（定义在后面） */
  const drainRef = useRef<() => void>(() => {})
  const paperTimer = useRef(0)
  /** 生成已经等了多少秒：端点慢时给个活着的反馈，不至于以为卡死 */
  const [genSecs, setGenSecs] = useState(0)
  const [instr, setInstr] = useState('')
  const [instrOpen, setInstrOpen] = useState(false)
  const [briefOpen, setBriefOpen] = useState(false)
  const [words, setWords] = useState(cfg?.paper.words ?? 600)
  const [check, setCheck] = useState<CheckResult | null>(null)
  const [toast, setToast] = useState('')
  /** 上次生成中断留下的草稿：只在比正式稿更长时才提示恢复 */
  const [draftOffer, setDraftOffer] = useState<PaperDoc | null>(null)
  const [error, setError] = useState('')
  const [savedAt, setSavedAt] = useState(0)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  /** 全局+项目术语条数：写作时会被注入 prompt，这里只是让用户看到它确实生效 */
  const [terms, setTerms] = useState(0)
  const [menu, setMenu] = useState<'papers' | 'export' | 'templates' | null>(null)
  /** 导出：格式 × 引用样式 × 范围，默认沿用设置里的引用样式 */
  const [format, setFormat] = useState<ExportFormat>('docx')
  const [refStyle, setRefStyle] = useState<ExportStyle>(() => {
    const s = cfg?.paper.exportStyle
    return s === 'apa' || s === 'mla' || s === 'chicago' || s === 'ieee' ? s : 'gbt'
  })
  const [scope, setScope] = useState<ExportScope>('full')
  const [exporting, setExporting] = useState(false)
  const [pending, setPending] = useState<string>('')
  /** 大纲先生成计划，勾选后再应用，避免「点了没反应」或误删正文 */
  const [plan, setPlan] = useState<{ items: { title: string; level: number }[]; picked: boolean[] } | null>(null)
  /** 编辑区里的选区：选中浮条靠它判断该不该出现 */
  const [selRange, setSelRange] = useState<{ start: number; end: number }>({ start: 0, end: 0 })
  const [selectionText, setSelectionText] = useState('')
  const [selectionError, setSelectionError] = useState('')
  const richEditorRef = useRef<HTMLDivElement | null>(null)
  /** 选中即译的临时结果 */
  const [tr, setTr] = useState<{
    requestId: number; paperId: string; sectionId: string; original: string
    src: string; dst: string; loading: boolean; error?: string; range: [number, number]; mode: 'translate' | 'polish'
  } | null>(null)
  const selectionRequestRef = useRef(0)
  useEffect(() => {
    setTr(null)
    setSourceOpen(null)
  }, [openId, sel])
  useEffect(() => { setRewritePrevs({}) }, [openId])
  /** 整节/全文翻译：目标语言、正在译的节（all=全文）、上一节原文用于撤销 */
  const [trTarget, setTrTarget] = useState('English')
  /** 翻译入口合并：一个「翻译」按钮展开语言与范围，不再满屏放三个按钮 */
  const [trMenu, setTrMenu] = useState(false)
  const [trSec, setTrSec] = useState('')
  const [trUndo, setTrUndo] = useState<{ id: string; content: string; title: string } | null>(null)

  /** 模板 / 摘要 / A4 预览 */
  const [templates, setTemplates] = useState<PaperTemplate[]>([])
  const [tplName, setTplName] = useState('')
  const [tplStyle, setTplStyle] = useState({ fontSizePt: 12, lineHeight: 1.75, marginMm: 22 })
  /** 封面单独编辑；术语库独立居中弹窗，不再塞进文档设置 */
  const [coverOpen, setCoverOpen] = useState(false)
  const [glossaryOpen, setGlossaryOpen] = useState(false)
  const [absOpen, setAbsOpen] = useState(false)
  const [absLoading, setAbsLoading] = useState(false)
  const [absErr, setAbsErr] = useState('')
  const [absRes, setAbsRes] = useState<{
    elements: { question: string; method: string; result: string; contribution: string }
    versions: { abstract: string; keywords: string[] }[]
  } | null>(null)
  const [preview, setPreview] = useState(false)
  const [previewScope, setPreviewScope] = useState<ExportScope>('full')
  const [previewHtml, setPreviewHtml] = useState('')
  const iframeRef = useRef<HTMLIFrameElement | null>(null)

  const genRef = useRef<string | null>(null)
  const taRef = useRef<HTMLTextAreaElement | null>(null)
  const docRef = useRef<PaperDoc | null>(null)
  /** 磁盘版本号：保存时带回去，迟到的旧稿写不进来 */
  const paperRevRef = useRef<number | undefined>(undefined)
  /** 写全篇：进度与「用户按了停止」 */
  const [allRun, setAllRun] = useState<{ done: number; total: number } | null>(null)
  const allStopRef = useRef(false)
  const [polishing, setPolishing] = useState(false)
  const [polishPrev, setPolishPrev] = useState<{ id: string; content: string } | null>(null)

  useEffect(() => {
    docRef.current = doc
  }, [doc])

  // 打开另一篇时，翻译目标默认取正文的反向语言
  useEffect(() => {
    if (doc) setTrTarget(doc.lang === 'en' ? '中文' : 'English')
  }, [doc?.id])

  useEffect(() => {
    void (async () => {
      if (openId && docRef.current?.id !== openId) {
        const next = await window.api.openPaper(openId)
        paperRevRef.current = next?.rev
        setDoc(next)
        setSel('meta')
        setCheck(null)
        // 上次写到一半崩溃/被杀：草稿比正式稿长就提示恢复
        if (next) {
          const draft = await window.api.paperDraft(next.id).catch(() => null)
          if (draft && chars(draft.sections.map((s) => s.content).join('')) > chars(next.sections.map((s) => s.content).join(''))) {
            setDraftOffer(draft)
          } else if (draft) {
            void window.api.clearPaperDraft(next.id)
          }
        }
      } else if (!openId && !docRef.current) {
        const fresh = await window.api.openPaper()
        paperRevRef.current = fresh?.rev
        setDoc(fresh)
      }
      setPapers(await window.api.listPapers())
      // 术语条数：全局 + 当前项目，写作时会一起塞进 prompt
      const [g, pj] = await Promise.all([
        window.api.getGlossary().catch(() => []),
        docRef.current?.projectId ? window.api.getProjectGlossary(docRef.current.projectId).catch(() => []) : Promise.resolve([])
      ])
      const keys = new Set<string>()
      for (const t of [...(Array.isArray(g) ? g : []), ...(Array.isArray(pj) ? pj : [])]) {
        if (t?.src?.trim() && t?.dst?.trim()) keys.add(t.src.trim())
      }
      setTerms(keys.size)
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openId])

  const backgroundJobRef = useRef('')
  const backgroundTextRef = useRef(new Map<string, string>())
  const viewEpoch = useRef(0)
  useEffect(() => {
    const api = window.api as typeof window.api & Partial<DocumentJobApi>
    if (!doc?.id || !api.documentJobs || !api.onDocumentJob) return
    return observeDocumentJobs(api as DocumentJobApi, { type: 'paper', id: doc.id }, (job, replay) => {
      if (docRef.current?.id !== job.id) return
      backgroundJobRef.current = job.jobId
      const active = job.status === 'running'
      genRef.current = active ? job.sectionId ?? null : null
      setGenId(active ? job.sectionId ?? null : null)
      setPaperStatus({ text: active ? '后台写作中（文稿总并发上限 2）' : job.status === 'interrupted' ? '已恢复中断快照；未自动重跑' : '', jobId: job.jobId })
      if (job.error) setError(job.error)
      if (job.savedRev !== undefined) paperRevRef.current = Math.max(paperRevRef.current ?? 0, job.savedRev)
      // A newer edited revision wins over a historical completed snapshot.
      if (replay && job.status === 'done' && job.savedRev !== undefined && (docRef.current.rev ?? 0) > job.savedRev) return
      if (job.sectionId && job.text !== undefined) {
        const current = docRef.current
        const target = current.sections.find((section) => section.id === job.sectionId)
        const previous = backgroundTextRef.current.get(job.jobId)
        const ownsDisplayed = target && (target.content === job.baselineText || target.content === previous || target.content === job.text)
        if (!active && (job.status !== 'done' || job.error)) {
          if (job.text && job.text !== job.baselineText) setDraftOffer({ ...current, sections: current.sections.map((section) => section.id === job.sectionId ? { ...section, content: job.text!, status: 'draft' } : section) })
          if (ownsDisplayed && previous !== undefined && job.baselineText !== undefined) setDoc((value) => value?.id === job.id ? { ...value, sections: value.sections.map((section) => section.id === job.sectionId ? { ...section, content: job.baselineText! } : section) } : value)
          return
        }
        if (!ownsDisplayed && job.baselineText !== undefined) {
          setError('本节已有手动修改；后台结果保留在任务快照，未覆盖当前编辑。')
          return
        }
        backgroundTextRef.current.set(job.jobId, job.text)
        setDoc((value) => value?.id === job.id ? { ...value, sections: value.sections.map((section) => section.id === job.sectionId ? { ...section, content: job.text!, status: 'draft' } : section) } : value)
      }
    }, (error) => setError(`后台任务恢复失败：${String(error)}`))
  }, [doc?.id])

  useEffect(() => {
    // Detach the view only. Main owns generation, durable snapshots and final saving.
    return () => {
      viewEpoch.current += 1
      // 自动保存是 900ms 防抖：切走前把缓冲和最后一笔都补上，正文不丢
      drainRef.current()
      const d = docRef.current
      if (d) {
        // 写作中切走也算一次中断：留断点，回来给「继续」
        const next = genRef.current
          ? {
              ...d,
              resume: {
                sectionId: genRef.current,
                chars: (d.sections.find((s) => s.id === genRef.current)?.content ?? '').replace(/\s/g, '').length,
                at: Date.now()
              }
            }
          : d
        if (genRef.current && backgroundJobRef.current) void window.api.savePaperDraft(next).catch(() => undefined)
        else void window.api.savePaper({ ...next, rev: paperRevRef.current }).catch(() => undefined)
      }
      setPolishPrev(null)
      setAllRun(null)
      allStopRef.current = true
    }
  }, [openId])

  useEffect(() => {
    const off = window.api.onPaperDelta((payload) => {
      if ((window.api as typeof window.api & Partial<DocumentJobApi>).documentJobs) return
      if (!payload || genRef.current !== payload.sectionId) return
      const seq = Number(payload.seq ?? 0)
      // 新缓冲的原正文取自这一回开始时的快照：续写时是原文，平时是空串
      const baseOf = (): string => (paperBaseRef.current.id === payload.sectionId ? paperBaseRef.current.base : '')
      if (seq > 0) {
        const cur = paperSeqRef.current
        if (seq < cur) return
        if (seq > cur) {
          // 同一节进入新的一次生成：上一轮没走完的增量作废
          paperSeqRef.current = seq
          paperAcc.current = { id: payload.sectionId, text: '', base: baseOf() }
        }
      }
      setPaperStatus({ text: '' })
      // append-only：主进程只发新增字符，这里累加。
      // 之前是「整段替换 + 60ms 合批」，会把增量当成全文，视觉上一块一块跳。
      if (paperAcc.current.id !== payload.sectionId) paperAcc.current = { id: payload.sectionId, text: '', base: baseOf() }
      paperAcc.current.text += payload.text ?? ''
      if (paperTimer.current) return
      paperTimer.current = window.setTimeout(() => {
        paperTimer.current = 0
        const acc = paperAcc.current
        if (!acc.text) return
        if (genRef.current !== acc.id) return
        setDoc((prev) =>
          prev
            ? {
                ...prev,
                // 显示的永远是「原文 + 新增」：流式期间采样的长度不会低于原长度（v11 A-03）
                sections: prev.sections.map((s) =>
                  s.id === acc.id ? { ...s, content: resumeDisplay({ base: acc.base, text: acc.text }), status: 'draft' } : s
                )
              }
            : prev
        )
      }, 50)
    })
    const offStatus = window.api.onPaperStatus((payload) => {
      if ((window.api as typeof window.api & Partial<DocumentJobApi>).documentJobs) return
      if (!payload || genRef.current !== payload.sectionId) return
      setPaperStatus({ text: payload.status, jobId: payload.jobId })
    })
    return () => {
      off()
      offStatus()
      if (paperTimer.current) {
        clearTimeout(paperTimer.current)
        paperTimer.current = 0
      }
    }
  }, [])

  useEffect(() => {
    void window.api.listTemplates().then(setTemplates)
  }, [])

  // 套用/切换模板后，版式输入框跟着当前模板走
  useEffect(() => {
    const t = templates.find((x) => x.id === doc?.templateId)
    if (t) setTplStyle({ ...t.style })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc?.templateId, templates])

  useEffect(() => {
    void window.api.glossaryLibs(doc?.projectId).then((list) => {
      const all = Array.isArray(list) ? list : []
      setLibs(all)
      const keys = new Set<string>()
      for (const lib of all) {
        if (!lib.enabled) continue
        for (const e of lib.entries) if (e.src.trim() && e.dst.trim()) keys.add(e.src.trim())
      }
      if (keys.size) setTerms(keys.size)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc?.projectId, openId])

  /** 重新生成预览 HTML：换范围、换论文、手动刷新都走这里 */
  const loadPreview = useCallback(
    async (next: ExportScope = previewScope): Promise<void> => {
      const d = docRef.current
      if (!d) return
      const html = await window.api.previewPaper({
        doc: d,
        style: refStyle === 'latex' || refStyle === 'bib' ? 'gbt' : refStyle,
        scope: next
      })
      setPreviewHtml(html || '')
    },
    [previewScope, refStyle]
  )

  // 打开预览、换论文、换范围时重排；打字过程中不跟着刷新，避免每次击键都重排
  useEffect(() => {
    if (!preview) return
    void loadPreview(previewScope)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preview, previewScope, doc?.id, doc?.templateId, refStyle])

  // 自动落盘，写作流式过程中会被不断重置，收笔后落一次
  useEffect(() => {
    if (!doc) return
    // Running output is already durably checkpointed by main. Do not write a
    // partial stream into the authoritative document and race its final revision.
    if (genId && (window.api as typeof window.api & Partial<DocumentJobApi>).documentJobs) return
    const timer = setTimeout(() => {
      setSaving(true)
      drainRef.current()
      const snapshot = { ...(docRef.current ?? doc), rev: paperRevRef.current }
      void window.api.savePaper(snapshot).then(async (saved) => {
        if (docRef.current?.id !== snapshot.id) return
        if (saved && typeof saved.rev === 'number') paperRevRef.current = saved.rev
        setSaving(false)
        setSaveError('')
        setSavedAt(Date.now())
        void window.api.clearPaperDraft(snapshot.id)
        setPapers(await window.api.listPapers())
        onChanged()
      }).catch((err) => {
        if (docRef.current?.id !== snapshot.id) return
        setSaving(false)
        setSaveError(`保存失败，当前编辑仍保留：${err instanceof Error ? err.message : String(err)}`)
        void window.api.savePaperDraft(docRef.current ?? snapshot).catch(() => undefined)
      })
    }, 900)
    return () => clearTimeout(timer)
  }, [doc, genId])

  // 生成期间单独每 5 秒落一次草稿：防抖保存会被流式更新不断重置，等于不保存
  useEffect(() => {
    if (!genId) return
    const timer = setInterval(() => {
      const d = docRef.current
      if (d) void window.api.savePaperDraft(d)
    }, 5000)
    return () => clearInterval(timer)
  }, [genId])

  // 核验面板打开时跟着正文走
  useEffect(() => {
    if (!doc || tab !== 'check') return
    const timer = setTimeout(() => {
      void window.api.checkPaper(doc).then(setCheck)
    }, 500)
    return () => clearTimeout(timer)
  }, [doc, tab])

  // 生成计时：让「正在写」看起来是活的
  useEffect(() => {
    if (!genId) {
      setGenSecs(0)
      return
    }
    const started = Date.now()
    setGenSecs(0)
    const t = setInterval(() => setGenSecs(Math.round((Date.now() - started) / 1000)), 1000)
    return () => clearInterval(t)
  }, [genId])

  // Esc 退出 A4 预览：浮层遮满整块区域，键盘也得是一条出路
  useEffect(() => {
    if (!preview) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setPreview(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [preview])

  const say = useCallback((msg: string) => {
    setToast(msg)
    setTimeout(() => setToast(''), 3200)
  }, [])

  const current = doc?.sections.find((s) => s.id === sel) ?? null
  const rewritePrev = current ? rewritePrevs[current.id] : undefined
  const sectionContract = normalizeSectionContract(current?.contract ?? { targetChars: words })
  const sectionBudget = compileSectionBudget(sectionContract.targetChars, doc?.lang === 'en' ? 'en' : 'zh')
  useEffect(() => {
    if (current?.contract?.targetChars) setWords(current.contract.targetChars)
  }, [doc?.id, current?.id])

  /** 契约是唯一事实源：改目标/改 brief 都写回这一节，而不是只改本地数字 */
  const updateContract = useCallback(
    (patch: Partial<ReturnType<typeof normalizeSectionContract>>): void => {
      if (!current) return
      const next = normalizeSectionContract({ ...sectionContract, ...patch })
      patchSection(current.id, { contract: next })
      if (patch.targetChars) setWords(next.targetChars)
    },
    [current, sectionContract]
  )
  const updateBrief = useCallback(
    (patch: Partial<NonNullable<ReturnType<typeof normalizeSectionContract>['brief']>>): void => {
      if (!current) return
      const brief = { ...(sectionContract.brief ?? {}), ...patch }
      const next = normalizeSectionContract({
        ...sectionContract,
        brief,
        requiredRefs: patch.requiredRefs ?? sectionContract.requiredRefs
      })
      patchSection(current.id, { contract: next })
    },
    [current, sectionContract]
  )

  /**
   * 长文（十万字级）不让排版挡住输入：
   * 正文先落地，引用编号与预览排到低优先级，击键只做最小更新。
   */
  /** 编号只用「停手 300ms 后」的稿子算：连续打字时引用编号不会变，没必要每键扫全文 */
  const [numDoc, setNumDoc] = useState(doc)
  useEffect(() => {
    if (numDoc === doc) return
    const t = window.setTimeout(() => setNumDoc(doc), 300)
    return () => window.clearTimeout(t)
  }, [doc, numDoc])
  const numbers = useMemo(() => (numDoc ? numberCitations(numDoc) : new Map<string, number>()), [numDoc])
  // 序号不再自动生成：要编号就写进标题文本，编辑区、预览、导出一致
  const secLabel = (s: PaperSection): string => s.title
  const content = current?.content ?? ''
  /**
   * 预览文本滞后 180ms 落地：连续击键时十多万字的重排只跑最后一帧，
   * 换节立刻切到新节，不留上一节的影子。
   */
  const [pv, setPv] = useState<{ id: string; text: string }>({ id: sel ?? '', text: content })
  useEffect(() => {
    if (pv.id !== (sel ?? '')) {
      setPv({ id: sel ?? '', text: content })
      return
    }
    if (pv.text === content) return
    const t = window.setTimeout(() => setPv({ id: sel ?? '', text: content }), 180)
    return () => window.clearTimeout(t)
  }, [content, sel, pv])
  const deferredText = pv.id === (sel ?? '') ? pv.text : content
  const typingBehind = deferredText !== content

  const patch = useCallback((fn: (d: PaperDoc) => PaperDoc) => {
    setDoc((prev) => {
      const next = prev ? fn(prev) : prev
      // 同步更新 ref：连续写作时下一节要看到上一节刚写进去的正文
      docRef.current = next
      return next
    })
  }, [])

  const patchSection = useCallback(
    (id: string, next: Partial<PaperSection>) => {
      patch((d) => ({ ...d, sections: d.sections.map((s) => (s.id === id ? { ...s, ...next } : s)) }))
    },
    [patch]
  )

  /**
   * flush 的唯一入口：把 50ms 合并缓冲里的增量先写进文档。
   * 四处都要先调它：落盘前（自动保存）、导出前、切走前、停止时。
   */
  const drainPaperAcc = useCallback((): void => {
    const acc = paperAcc.current
    if (!acc.id || !acc.text) return
    if (paperTimer.current) {
      clearTimeout(paperTimer.current)
      paperTimer.current = 0
    }
    patch((d) => ({
      ...d,
      // 同样是「原文 + 新增」：停止、切走、落盘前的这一次 flush 也不会把原文替掉（v11 A-03）
      sections: d.sections.map((s) =>
        s.id === acc.id ? { ...s, content: resumeDisplay({ base: acc.base, text: acc.text }), status: 'draft' } : s
      )
    }))
  }, [patch])
  drainRef.current = drainPaperAcc

  /** AI 侧栏的回答直接贴回当前编辑对象：选中节就追加到该节，标题页就追加到摘要 */
  const insertAiText = useCallback(
    (text: string) => {
      if (!doc || !text.trim()) return
      if (sel === 'meta') {
        patch((d) => ({ ...d, abstract: d.abstract.trim() ? `${d.abstract.trim()}\n\n${text.trim()}` : text.trim() }))
        say('已追加到摘要')
        return
      }
      const sec = doc.sections.find((s) => s.id === sel)
      if (!sec) return
      patchSection(sec.id, {
        content: sec.content.trim() ? `${sec.content.trim()}\n\n${text.trim()}` : text.trim(),
        status: 'draft'
      })
      say(`已追加到「${sec.title}」`)
    },
    [doc, patch, patchSection, sel, say]
  )

  const markDraft = (status: PaperSection['status']): PaperSection['status'] => (status === 'todo' ? 'draft' : status)

  const syncSel = useCallback(() => {
    const el = taRef.current
    if (!el) return
    const start = el.selectionStart ?? 0
    const end = el.selectionEnd ?? 0
    setSelRange({ start, end })
    setSelectionText(current?.content.slice(start, end) ?? '')
    setSelectionError('')
  }, [current])

  /** Use the DOM Range's actual visible-text offset to disambiguate repeated rich-editor text. */
  const syncRichSel = useCallback(() => {
    const editor = richEditorRef.current?.querySelector('.rt-body')
    const selection = window.getSelection()
    if (!editor || !selection || selection.isCollapsed || !selection.rangeCount || !editor.contains(selection.anchorNode) || !editor.contains(selection.focusNode)) {
      setSelRange({ start: 0, end: 0 })
      setSelectionText('')
      setSelectionError('')
      return
    }
    const selectionRange = selection.getRangeAt(0)
    const prefix = document.createRange()
    prefix.selectNodeContents(editor)
    prefix.setEnd(selectionRange.startContainer, selectionRange.startOffset)
    const visibleStart = prefix.toString().replace(/[\r\n]/g, '').length
    const text = selection.toString()
    const range = paperSelectionRange(current?.content ?? '', text, visibleStart, editor.textContent ?? '')
    if (!range) {
      setSelRange({ start: 0, end: 0 })
      setSelectionText('')
      setSelectionError('选区无法唯一、安全地对应正文；请调整选区后再操作')
      return
    }
    setSelRange({ start: range[0], end: range[1] })
    setSelectionText(text)
    setSelectionError('')
  }, [current])

  useEffect(() => {
    setSelRange({ start: 0, end: 0 })
    setSelectionText('')
    setSelectionError('')
  }, [doc?.id, sel, mode, current?.content])

  // 「资料」面板（v11 B-05）：当前这一节挂的证据逐条取出来。译文段的文字在主进程里，所以要走 IPC
  const sourcesKey = current ? JSON.stringify(current.sources ?? []) : ''
  useEffect(() => {
    if (!current || sourcesKey === '' || sourcesKey === '[]') {
      setSourceViews([])
      return
    }
    setSourceViews([])
    let alive = true
    void window.api
      .paperSources({ projectId: doc?.projectId, sources: current.sources })
      .then((list) => {
        if (alive) setSourceViews(Array.isArray(list) ? list : [])
      })
      .catch(() => {
        if (alive) setSourceViews([])
      })
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourcesKey, doc?.id, current?.id, doc?.projectId])

  /** 定位请求的序号：已经停在那一节时也要触发一次重渲染，选区才落得下去 */
  const [locateTick, setLocateTick] = useState(0)
  /** 选中某一节，并把正文里的这个片段选中。核验问题、待核实的数字都靠它回到正文那一句（v11 B-05） */
  const locateIn = useCallback((sectionId: string, quote?: string, index?: number): void => {
    locateRef.current = quote ? { sectionId, quote, index } : null
    setLocateTick((n) => n + 1)
    setSel(sectionId)
    setMode('edit')
    setAuxiliaryOpen(false)
    setDirectoryOpen(false)
  }, [])

  // textarea 挂上来的那一帧才能 setSelectionRange：等选中节与编辑模式都到位后再找片段
  useEffect(() => {
    const want = locateRef.current
    if (!want || want.sectionId !== sel) return
    const el = taRef.current
    const text = docRef.current?.sections.find((s) => s.id === want.sectionId)?.content ?? ''
    if (!el || !text) return
    locateRef.current = null
    const at = want.index ?? text.indexOf(want.quote)
    if (at < 0 || text.slice(at, at + want.quote.length) !== want.quote ||
      (want.index === undefined && text.indexOf(want.quote, at + 1) >= 0)) {
      say('正文已变化或片段有多处匹配，请重新核验后定位')
      return
    }
    el.focus()
    el.setSelectionRange(at, at + want.quote.length)
    // 把选中的那一句滚到视野中间；选中浮条会随之出现
    el.scrollTop = Math.max(0, (at / Math.max(1, text.length)) * el.scrollHeight - el.clientHeight / 2)
    syncSel()
  }, [locateTick, sel, mode, syncSel])

  /** 选中区包一对标记；没选中就插入占位并选中占位，接着就能打 */
  const wrap = useCallback(
    (before: string, after: string, placeholder: string) => {
      const el = taRef.current
      if (!el || !current) return
      const text = current.content
      const start = el.selectionStart ?? text.length
      const end = el.selectionEnd ?? start
      const picked = text.slice(start, end) || placeholder
      const next = `${text.slice(0, start)}${before}${picked}${after}${text.slice(end)}`
      patchSection(current.id, { content: next, status: markDraft(current.status) })
      const from = start + before.length
      requestAnimationFrame(() => {
        el.focus()
        el.setSelectionRange(from, from + picked.length)
        syncSel()
      })
    },
    [current, patchSection, syncSel]
  )

  const insertAtCursor = useCallback(
    (snippet: string) => {
      const el = taRef.current
      if (!el || !current) return
      const text = current.content
      const start = el.selectionStart ?? text.length
      const end = el.selectionEnd ?? start
      const next = text.slice(0, start) + snippet + text.slice(end)
      patchSection(current.id, { content: next, status: markDraft(current.status) })
      requestAnimationFrame(() => {
        el.focus()
        el.setSelectionRange(start + snippet.length, start + snippet.length)
        syncSel()
      })
    },
    [current, patchSection, syncSel]
  )

  /** 给选中的每一行加前缀（列表、引用块） */
  const prefixLines = useCallback(
    (tpl: (i: number) => string) => {
      const el = taRef.current
      if (!el || !current) return
      const text = current.content
      const start = el.selectionStart ?? 0
      const end = el.selectionEnd ?? start
      const lineStart = text.lastIndexOf('\n', Math.max(0, start - 1)) + 1
      const lineEndRaw = text.indexOf('\n', end)
      const lineEnd = lineEndRaw < 0 ? text.length : lineEndRaw
      const lines = text.slice(lineStart, lineEnd).split('\n')
      const out = lines.map((l, i) => (l.trim() ? tpl(i) + l : l)).join('\n')
      const next = text.slice(0, lineStart) + out + text.slice(lineEnd)
      patchSection(current.id, { content: next, status: markDraft(current.status) })
      requestAnimationFrame(() => {
        el.focus()
        el.setSelectionRange(lineStart, lineStart + out.length)
        syncSel()
      })
    },
    [current, patchSection, syncSel]
  )

  const applyCmd = useCallback(
    (
      kind:
        | 'bold'
        | 'italic'
        | 'sup'
        | 'sub'
        | 'cite'
        | 'math'
        | 'ul'
        | 'ol'
        | 'quote'
        | 'table'
        | 'figref'
        | 'tblref'
    ) => {
      if (!current) return
      if (mode === 'preview') setMode('split')
      if (kind === 'bold') wrap('**', '**', '加粗文字')
      else if (kind === 'italic') wrap('*', '*', '斜体文字')
      else if (kind === 'sup') wrap('^', '^', '上标')
      else if (kind === 'sub') wrap('~', '~', '下标')
      else if (kind === 'cite') wrap('[@', ']', 'key')
      else if (kind === 'math') wrap('$', '$', 'E=mc^2')
      else if (kind === 'figref') wrap('[[fig:', ']]', '1')
      else if (kind === 'tblref') wrap('[[tbl:', ']]', '1')
      else if (kind === 'ul') prefixLines(() => '- ')
      else if (kind === 'ol') prefixLines((i) => `${i + 1}. `)
      else if (kind === 'quote') prefixLines(() => '> ')
      else insertAtCursor('\n表：表题 {#tbl-1}\n| 指标 | 数值 |\n| --- | --- |\n|  |  |\n')
    },
    [current, insertAtCursor, mode, prefixLines, wrap]
  )

  /** 插入插图：文件拷进数据目录，正文只存路径，导出时自动编号 */
  const insertFigure = async (): Promise<void> => {
    const r = await window.api.pickPaperImage()
    if (!r.ok) {
      if (!r.canceled) say(r.error || '插入图片失败')
      return
    }
    insertAtCursor(`\n![图注](${r.path})\n`)
    say('图片已插入，把「图注」改成说明即可；Word/PDF 会按出现顺序编号')
  }

  /** 选区处理绑定文稿、章节及原文快照；关闭、切节或较新的请求会使旧结果失效。 */
  const processSelection = useCallback(async (mode: 'translate' | 'polish') => {
    if (!current || !doc) return
    const el = taRef.current
    const from = el?.selectionStart ?? selRange.start
    const to = el?.selectionEnd ?? selRange.end
    const raw = current.content.slice(from, to)
    const src = raw.trim()
    if (!src) {
      say(mode === 'polish' ? '先选中要润色的段落' : '先选中要翻译的句子')
      return
    }
    const start = from + raw.length - raw.trimStart().length
    const end = to - (raw.length - raw.trimEnd().length)
    const request = {
      requestId: ++selectionRequestRef.current, paperId: doc.id, sectionId: current.id,
      original: current.content, src, dst: '', loading: true, range: [start, end] as [number, number], mode
    }
    setTr(request)
    let result: { dst: string; error?: string }
    try {
      const res = mode === 'polish'
        ? await window.api.paperAsk({
          doc, sectionId: current.id,
          question: `请润色下面这段论文正文。要求：保持原意与引用标记 [@key]、公式、数字及 Markdown 格式不变；提升学术表达的准确与连贯；只输出润色后的段落，不要解释、不要加引号。\n\n${src}`
        })
        : await window.api.translateOne({ text: src, target: doc.lang === 'en' ? '中文' : 'English' })
      result = { dst: res.ok ? String(res.text ?? '').trim() : '', error: res.ok ? undefined : res.error }
    } catch (err) {
      result = { dst: '', error: err instanceof Error ? err.message : String(err) }
    }
    setTr((latest) => latest?.requestId === request.requestId ? { ...request, ...result, loading: false } : latest)
  }, [current, doc, say, selRange])

  const translateSelection = useCallback(() => processSelection('translate'), [processSelection])
  const polishSelection = useCallback(() => processSelection('polish'), [processSelection])

  const replaceWithTranslation = useCallback(() => {
    if (!tr?.dst || !current) return
    const latest = docRef.current
    const section = latest?.sections.find((s) => s.id === tr.sectionId)
    if (latest?.id !== tr.paperId || current.id !== tr.sectionId || section?.content !== tr.original) {
      say('原文已变化，请重新选中后处理；本次结果仍可复制')
      return
    }
    const [start, end] = tr.range
    patchSection(tr.sectionId, {
      content: section.content.slice(0, start) + tr.dst + section.content.slice(end),
      status: markDraft(section.status)
    })
    setTr(null)
    setSelRange({ start: 0, end: 0 })
    setSelectionText('')
    say(tr.mode === 'polish' ? '已用润色稿替换选中内容' : '已用译文替换选中内容')
  }, [current, patchSection, say, tr])

  /** 整节翻译：保留公式/引用/Markdown，替换本节正文，可撤销 */
  const translateSection = useCallback(
    async (id: string): Promise<void> => {
      if (!doc || trSec) return
      const sec = doc.sections.find((s) => s.id === id)
      if (!sec?.content.trim()) {
        say('这一节还没有正文，先写或粘一段再翻译')
        return
      }
      setTrSec(id)
      setError('')
      try {
        const res = await window.api.translatePaper({ doc, text: sec.content, target: trTarget, model: ppModel })
        if (!res.ok) {
          setError(res.error || '翻译失败')
          return
        }
        setTrUndo({ id, content: sec.content, title: sec.title })
        patchSection(id, { content: res.text, status: 'draft' })
        setMode('rich')
        say(`「${sec.title}」已译为${trTarget}，公式/引用已保留`)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setTrSec('')
      }
    },
    [doc, patchSection, ppModel, say, trSec, trTarget]
  )

  /** 全文翻译：逐节串行，译完一节立即落盘，失败即停并保留已完成部分 */
  const translateWhole = useCallback(async (): Promise<void> => {
    if (!doc || trSec) return
    const todo = doc.sections.filter((s) => s.content.trim())
    if (!todo.length) {
      say('全文还没有正文')
      return
    }
    setTrSec('all')
    setError('')
    let next = doc
    let done = 0
    for (const sec of todo) {
      say(`正在翻译全文：${done + 1}/${todo.length}「${sec.title}」`)
      try {
        const res = await window.api.translatePaper({ doc: next, text: sec.content, target: trTarget, model: ppModel })
        if (!res.ok) {
          setError(`${sec.title}：${res.error || '翻译失败'}（已完成 ${done} 节）`)
          break
        }
        next = {
          ...next,
          sections: next.sections.map((s) => (s.id === sec.id ? { ...s, content: res.text, status: 'draft' as const } : s))
        }
        setDoc(next)
        setTrUndo({ id: sec.id, content: sec.content, title: sec.title })
        done += 1
      } catch (err) {
        setError(`${sec.title}：${err instanceof Error ? err.message : String(err)}（已完成 ${done} 节）`)
        break
      }
    }
    if (next.abstract.trim()) {
      say('正在翻译摘要…')
      try {
        const res = await window.api.translatePaper({ doc: next, text: next.abstract, target: trTarget, model: ppModel })
        if (res.ok) {
          next = { ...next, abstract: res.text }
          setDoc(next)
        }
      } catch {
        /* 摘要失败不影响已完成的正文章节 */
      }
    }
    setTrSec('')
    if (done) say(`全文已译 ${done}/${todo.length} 节为${trTarget}`)
  }, [doc, ppModel, say, trSec, trTarget])
  /** 摘要翻译：只译摘要，题目/关键词保留原样，便于对照 */
  const translateAbstract = useCallback(async (): Promise<void> => {
    if (!doc || trSec || !doc.abstract.trim()) return
    setTrSec('abstract')
    setError('')
    try {
      const res = await window.api.translatePaper({ doc, text: doc.abstract, target: trTarget, model: ppModel })
      if (!res.ok) {
        setError(res.error || '翻译失败')
        return
      }
      patch((d) => ({ ...d, abstract: res.text }))
      say(`摘要已译为${trTarget}，题目与关键词未动`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setTrSec('')
    }
  }, [doc, patch, ppModel, say, trSec, trTarget])

  const undoTranslate = (): void => {    if (!trUndo) return
    patchSection(trUndo.id, { content: trUndo.content })
    say(`已还原「${trUndo.title}」的翻译前正文`)
    setTrUndo(null)
  }

  const openPaper = async (id: string): Promise<void> => {    setMenu(null)
    const next = await window.api.openPaper(id)
    paperRevRef.current = next?.rev
    setDoc(next)
    setSel('meta')
    setCheck(null)
    say(`已打开《${next.title}》`)
  }

  const createPaper = async (projectId = ''): Promise<void> => {
    setMenu(null)
    const next = await window.api.newPaper()
    paperRevRef.current = next.rev
    if (projectId) {
      const patched = await window.api.patchPaper({ id: next.id, projectId })
      if (patched) setDoc(patched)
      else setDoc(next)
    } else {
      setDoc(next)
    }
    setSel('meta')
    setPapers(await window.api.listPapers())
    say('已新建论文，先写题目与摘要')
  }

  const removePaper = async (id: string): Promise<void> => {
    if (pending !== `paper-${id}`) {
      setPending(`paper-${id}`)
      say('再点一次删除这篇论文（不可恢复）')
      return
    }
    await window.api.deletePaper(id)
    // 删掉后别再让「切走前补一次保存」把它写回来
    docRef.current = null
    setPending('')
    const rest = papers.filter((p) => p.id !== id)
    setPapers(rest)
    if (doc?.id === id) {
      const next = await window.api.openPaper()
      paperRevRef.current = next?.rev
      setDoc(next)
      setSel('meta')
    }
    say('论文已删除')
  }

  const addSection = (level: number, afterId?: string): void => {
    const sec: PaperSection = { id: uid(), title: level === 1 ? '新章节' : '新小节', level, content: '', status: 'todo' }
    patch((d) => {
      const idx = afterId ? d.sections.findIndex((s) => s.id === afterId) : -1
      const sections = d.sections.slice()
      sections.splice(idx >= 0 ? idx + 1 : sections.length, 0, sec)
      return { ...d, sections }
    })
    setSel(sec.id)
    setMode('rich')
  }

  const moveSection = (id: string, dir: -1 | 1): void => {
    patch((d) => {
      const i = d.sections.findIndex((s) => s.id === id)
      const j = i + dir
      if (i < 0 || j < 0 || j >= d.sections.length) return d
      const sections = d.sections.slice()
      ;[sections[i], sections[j]] = [sections[j], sections[i]]
      return { ...d, sections }
    })
  }

  const removeSection = async (id: string): Promise<void> => {
    if (pending !== `section-${id}`) {
      setPending(`section-${id}`)
      say('再点一次删除这一节')
      return
    }
    setPending('')
    patch((d) => ({ ...d, sections: d.sections.filter((s) => s.id !== id) }))
    if (sel === id) setSel('meta')
    say('已删除这一节')
  }

  /**
   * 写这一节。opts.rewrite = 「更多 ▾ → 重写本节」：原稿先留一份，写完可对照、可恢复（v11 B-06）。
   * 写全篇只写空节，走的是不带 rewrite 的这一条。
   */
  const generate = async (id: string, opts: { rewrite?: boolean } = {}): Promise<void> => {
    if (genId) return
    const epoch = viewEpoch.current
    const base = docRef.current ?? doc
    if (!base) return
    const sec = base.sections.find((s) => s.id === id)
    if (!sec) return
    setError('')
    setMoreOpen(false)
    // 同一节反复重写、或去另一节重写，都不能丢弃尚未确认的最初原稿。
    if (opts.rewrite && sec.content.trim()) setRewritePrevs((prev) => prev[id] ? prev : { ...prev, [id]: { ...sec } })
    setGenId(id)
    genRef.current = id
    paperBaseRef.current = { id, base: '' }
    paperAcc.current = { id, text: '', base: '' }
    setMode('rich')
    // 固定流程在渲染端预取事实卡；自主章节由主进程自行取材与写作。
    setPaperStatus({ text: sectionWorkflow === 'autonomous' ? '自主取材写作中…' : '取材中…' })
    let withFacts = base
    let res: { ok: boolean; text?: string; error?: string; accept?: { target: number; actual: number; ok: boolean; ratio: number; issues?: string[] } }
    try {
      // 资料可能在翻译页或素材库里更新过；有挂载来源时不能复用上轮的旧事实卡。
      if (sectionWorkflow === 'fixed' && (!sec.facts?.length || sec.sources?.length)) {
        const f = await window.api.gatherFacts({ doc: base, sectionId: id, model: ppModel })
        if (!f.ok) throw new Error(f.error || '取材失败，请核对本节资料后重试')
        const facts = f.cards ?? []
        withFacts = { ...base, sections: base.sections.map((s) => (s.id === id ? { ...s, facts } : s)) }
        if (facts.length || sec.facts?.length) patchSection(id, { facts })
      }
      if (viewEpoch.current !== epoch || docRef.current?.id !== base.id) return
      setPaperStatus({ text: '写作中…' })
      res = await Promise.race([
        window.api.writeSection({ doc: withFacts, sectionId: id, instruction: instr, words, model: ppModel, workflow: sectionWorkflow }),
        new Promise<{ ok: boolean; text?: string; error?: string }>((resolve) =>
          setTimeout(() => resolve({ ok: false, text: '', error: '等了 15 分钟还没收到结果，已停下。端点可能不可用，稍后再试。' }), 900000)
        )
      ])
    } catch (err) {
      res = { ok: false, text: '', error: err instanceof Error ? err.message : String(err) }
    } finally {
      if (viewEpoch.current !== epoch || docRef.current?.id !== base.id) return
      genRef.current = null
      if (paperTimer.current) {
        clearTimeout(paperTimer.current)
        paperTimer.current = 0
      }
      paperAcc.current = { id: '', text: '', base: '' }
      setGenId(null)
    }
    if (!res.ok) {
      setError(res.error || '写作失败')
      return
    }
    const okText = res.text ?? ''
    const now = docRef.current ?? base
    const prevText = now.sections.find((x) => x.id === id)?.content ?? ''
    // 只护住「比现有稿明显更短」的新稿：覆盖会把作者已有的长文直接换掉，
    // 这也是「正文突然变短」的一个来源。短稿默认不落地，作者要换就清空本节再生成。
    // 明确点了「重写本节」时不拦：原稿已经留底，对照条上一键就能恢复。
    if (!opts.rewrite && prevText.trim() && chars(prevText) > 300 && chars(okText) < chars(prevText) * 0.7) {
      say(
        `新稿 ${chars(okText)} 字，比本节现有的 ${chars(prevText)} 字短了三成以上，已保留原稿。` +
          `确实要换：先清空本节再生成，或手动粘贴。`
      )
      return
    }
    const target = Number(now.wordBudget?.target ?? 0)
    const totalAfter = chars(now.sections.filter((x) => x.id !== id).map((x) => x.content).join('')) + chars(okText)
    if (target > 0 && totalAfter > target * 1.1) {
      // 全文目标只是参考：不拦、不压缩、不截断，只把差距说清楚。
      say(`本节约 ${chars(okText)} 字，全文 ${totalAfter} 字（参考目标 ${target} 字）。内容完整保留，删减由你决定。`)
    }
    patchSection(id, {
      content: okText,
      status: 'draft',
      contract: normalizeSectionContract({
        ...(now.sections.find((x) => x.id === id)?.contract ?? sectionContract),
        targetChars: Number(words) || sectionContract.targetChars,
        ...(res.accept
          ? {
              acceptance: {
                target: res.accept.target,
                actual: res.accept.actual,
                ok: res.accept.ok,
                ratio: res.accept.ratio,
                checkedAt: Date.now(),
                issues: res.accept.issues ?? []
              }
            }
          : {})
      })
    })
    patch((d) => ({
      ...d,
      stage: 'write',
      // 这一节写成功了，断点没有意义了
      resume: d.resume?.sectionId === id ? undefined : d.resume
    }))
    const acc = res.accept
    // 重写留下的原稿一直在对照条上，直到作者点了「保留新稿」或「恢复原稿」
    const kept = opts.rewrite && prevText.trim() ? '；原稿已保留，可对照，不满意点「恢复原稿」' : ''
    if (acc) {
      // 单节验收（v9 §4.2）：只报结果，不改字；超了不压缩，欠了不凑字。
      // 到顶收尾（调用次数 / 超时）主进程会如实写进 issues，这里照原样报出来（v11 B-01）
      const issueText = acc.issues?.length ? `；${acc.issues.slice(0, 3).join('；')}` : ''
      say(
        `「${sec.title}」已写入 ${acc.actual} 字（目标 ${acc.target} 字，允许 ${Math.round(acc.target * 0.9)}–${Math.round(acc.target * 1.1)}）${
          acc.ok ? '，验收通过' : `，${issueText || `差 ${Math.abs(acc.actual - acc.target)} 字`}`
        }${kept}`
      )
    } else {
      say(`「${sec.title}」已写入，约 ${chars(okText)} 字，记得核对引用${kept}`)
    }
  }

  /** 一键把没写过的小节顺序写完：每节仍是同一套「取材 → 分块写 → 校正」 */
  const writeAll = async (): Promise<void> => {
    const base = docRef.current ?? doc
    if (!base) return
    const list = base.sections.filter((s) => !s.content.trim())
    if (!list.length) {
      say('各节已有正文，无需写全篇；需要重写请在本节操作')
      return
    }
    allStopRef.current = false
    setAllRun({ done: 0, total: list.length })
    for (let i = 0; i < list.length; i++) {
      if (allStopRef.current) break
      setAllRun({ done: i, total: list.length })
      await generate(list[i].id)
    }
    setAllRun(null)
    if (!allStopRef.current) say('全篇写完，接着可以拼装导出或逐节润色')
  }

  /**
   * 续写（v9 §4.5 / v11 A-03、B-02）：接着现有正文往下写，只追加新内容，走 mode:'resume'。
   * - 开始那一刻固定原正文快照；流式显示与最终提交都是「原文 + 新增」，只合并一次；
   * - left 是还差多少字：断点继续按「目标 − 已有」，没到下限的续写按「下限 − 已有」，主进程照这个数规划。
   */
  const resumeSection = async (explicit?: { left: number; sectionId?: string }): Promise<void> => {
    const epoch = viewEpoch.current
    const base = docRef.current ?? doc
    if (!base || genId) return
    const bp = base.resume
    const sec = explicit?.sectionId
      ? base.sections.find((s) => s.id === explicit.sectionId)
      : bp
        ? base.sections.find((s) => s.id === bp.sectionId)
        : base.sections.find((s) => s.id === sel)
    if (!sec) return
    const contract = normalizeSectionContract(sec.contract ?? { targetChars: Number(words) || 600 })
    const have = chars(sec.content)
    const left = Math.max(100, Math.round(explicit?.left ?? (bp ? contract.targetChars - have : contract.minChars - have)))
    const snapshot = sec.content
    setMoreOpen(false)
    setGenId(sec.id)
    genRef.current = sec.id
    paperBaseRef.current = { id: sec.id, base: snapshot }
    paperAcc.current = { id: sec.id, text: '', base: snapshot }
    setPaperStatus({ text: '从断点继续…' })
    let res: Awaited<ReturnType<typeof window.api.writeSection>>
    try {
      res = await window.api.writeSection({
        doc: base,
        sectionId: sec.id,
        instruction: '从断点继续写，不要重述已经写过的内容，不要重写全文。',
        words: left,
        mode: 'resume',
        model: ppModel,
        workflow: sectionWorkflow
      })
    } catch (err) {
      res = { ok: false, text: '', error: err instanceof Error ? err.message : String(err) }
    } finally {
      if (viewEpoch.current !== epoch || docRef.current?.id !== base.id) return
      genRef.current = null
      if (paperTimer.current) {
        clearTimeout(paperTimer.current)
        paperTimer.current = 0
      }
      paperAcc.current = { id: '', text: '', base: '' }
      setGenId(null)
    }
    if (!res.ok || !res.text?.trim()) {
      // 没产出新内容（包括中途停止）：正文就是流式期间落到文档里的「原文 + 已写的半截」，不再动它
      say(res.error || '续写没有产出新内容')
      return
    }
    // 只合并一次：原文（开始续写那一刻的快照）+ 新增。接缝处重述的那一句主进程已经去掉。
    const merged = joinResume(snapshot, res.text.trim())
    const now = docRef.current ?? base
    const contractNow = normalizeSectionContract(now.sections.find((x) => x.id === sec.id)?.contract ?? contract)
    const whole = validateSectionOutput(merged, contractNow, { lang: base.lang })
    patchSection(sec.id, {
      content: merged,
      status: 'draft',
      contract: normalizeSectionContract({
        ...contractNow,
        acceptance: { target: whole.target, actual: whole.actual, ok: whole.ok, ratio: whole.ratio, checkedAt: Date.now(), issues: whole.issues }
      })
    })
    patch((d) => ({ ...d, resume: d.resume?.sectionId === sec.id ? undefined : d.resume, stage: 'write' }))
    const a = res.accept
    if (a) {
      // 新增部分的验收照实报：到顶收尾、字数偏离都写在 issues 里（v11 B-01）
      const issueText = a.issues?.length ? `；${a.issues.slice(0, 3).join('；')}` : ''
      say(`「${sec.title}」续写了 ${a.actual} 字（还差约 ${a.target} 字）${a.ok ? '，新增部分验收通过' : issueText}`)
    } else {
      say(`「${sec.title}」从断点续写了约 ${chars(res.text)} 字`)
    }
  }

  /** 「更多 ▾ → 重写本节」（v11 B-06）：原稿留底后整节重写，写完弹出对照条 */
  const rewriteSection = async (): Promise<void> => {
    const base = docRef.current ?? doc
    const sec = base?.sections.find((s) => s.id === sel)
    if (!base || !sec) return
    if (!sec.content.trim()) {
      say('这一节还没有正文，点「生成本节」即可')
      return
    }
    if (genId) return
    await generate(sec.id, { rewrite: true })
  }

  const polishSection = async (): Promise<void> => {
    const base = docRef.current ?? doc
    if (!base) return
    const sec = base.sections.find((s) => s.id === sel)
    if (!sec || !sec.content.trim()) {
      say('先选中一节有正文的内容再润色')
      return
    }
    setPolishing(true)
    let content = sec.content
    let dedupe = 0
    let stitch = 0
    let note = ''
    const lang = base.lang === 'en' ? 'en' : 'zh'
    // 重复段：最多改 3 处；每次模型只看到那一段
    for (let i = 0; i < 3; i += 1) {
      const res = await window.api.polishPaper({ text: content, lang, op: 'dedupe' })
      if (!res.ok) {
        setPolishing(false)
        say(res.error || '润色失败')
        return
      }
      if (!res.from || !res.to) {
        note = res.note || note
        break
      }
      content = content.replace(res.from, res.to)
      dedupe += 1
    }
    // 交界缝合：最多改 2 处
    for (let i = 0; i < 2; i += 1) {
      const res = await window.api.polishPaper({ text: content, lang, op: 'stitch' })
      if (!res.ok) break
      if (!res.from || !res.to) {
        note = res.note || note
        break
      }
      content = content.replace(res.from, res.to)
      stitch += 1
    }
    setPolishing(false)
    if (dedupe + stitch === 0) {
      say(note || '没找到需要改的局部，正文保持原样')
      return
    }
    setPolishPrev({ id: sec.id, content: sec.content })
    patchSection(sec.id, { content, status: 'draft' })
    patch((d) => ({ ...d, stage: 'polish' }))
    say(
      `「${sec.title}」改了 ${dedupe + stitch} 处局部（重复段 ${dedupe}、交界 ${stitch}），其余正文未动；不满意点「撤销润色」`
    )
  }

  const outline = async (): Promise<void> => {
    if (!doc) return
    say('正在生成大纲…')
    const res = await window.api.suggestOutline({ doc, model: ppModel })
    if (!res.ok || !res.items?.length) {
      say(res.error || '大纲生成失败')
      return
    }
    // 不直接改文档：先给一份带勾选的计划，确认后再一次性应用
    setPlan({ items: res.items, picked: res.items.map(() => true) })
    say(`大纲已生成 ${res.items.length} 节，确认后应用`)
  }

  /** 应用大纲计划：保留被勾选章节的既有正文；没被勾选的旧章节原样留着，不误删 */
  const applyPlan = (): void => {
    if (!doc || !plan) return
    const old = new Map(doc.sections.map((s) => [s.title.trim(), s]))
    const used = new Set<string>()
    const next: PaperSection[] = []
    plan.items.forEach((it, i) => {
      if (!plan.picked[i]) return
      const keep = old.get(it.title.trim())
      if (keep) {
        used.add(keep.id)
        next.push({ ...keep, level: it.level })
      } else {
        next.push({ id: uid(), title: it.title, level: it.level, content: '', status: 'todo' })
      }
    })
    for (const s of doc.sections) if (!used.has(s.id)) next.push(s)
    patch((d) => ({ ...d, sections: next }))
    setPlan(null)
    say(`大纲已应用，共 ${next.length} 节`)
  }

  /** 套用模板：按标题合并，模板里没有的旧章节留在文末，正文一句不丢 */
  const applyTemplate = (tpl: PaperTemplate): void => {
    patch((d) => {
      const old = new Map(d.sections.map((s) => [s.title.trim().toLowerCase(), s]))
      const used = new Set<string>()
      const next: PaperSection[] = []
      for (const it of tpl.sections) {
        const keep = old.get(it.title.trim().toLowerCase())
        if (keep) {
          used.add(keep.id)
          next.push({ ...keep, level: it.level })
        } else {
          next.push({ id: uid(), title: it.title, level: it.level, content: '', status: 'todo' })
        }
      }
      for (const s of d.sections) if (!used.has(s.id)) next.push(s)
      return { ...d, sections: next, templateId: tpl.id }
    })
    setRefStyle(tpl.refStyle)
    setMenu(null)
    say(`已套用「${tpl.name}」，原有正文按标题保留`)
  }

  const saveAsTemplate = async (): Promise<void> => {
    if (!doc) return
    const name = tplName.trim() || `${doc.title || '未命名'}模板`
    const base = templates.find((t) => t.id === doc.templateId)
    const saved = await window.api.saveTemplate({
      id: `t-${Date.now().toString(36)}`,
      name,
      desc: `基于《${doc.title || '未命名'}》另存`,
      lang: doc.lang,
      sections: doc.sections.map((s) => ({ title: s.title, level: s.level })),
      style: tplStyle,
      rules: base?.rules ?? { abstractRange: [150, 300], minRefs: 10, required: [] },
      refStyle: refStyle === 'latex' || refStyle === 'bib' ? 'gbt' : refStyle,
      createdAt: Date.now()
    })
    if (!saved) {
      say('模板保存失败')
      return
    }
    setTemplates(await window.api.listTemplates())
    setTplName('')
    say(`已保存模板「${saved.name}」`)
  }

  /** 只改版式：另存成我的模板并立刻套到当前论文，导出/预览都按新参数走 */
  const saveStyleTemplate = async (): Promise<void> => {
    if (!doc) return
    const base = templates.find((t) => t.id === doc.templateId)
    const saved = await window.api.saveTemplate({
      id: `t-${Date.now().toString(36)}`,
      name: `${doc.title || '未命名'} · 版式`,
      desc: `${tplStyle.fontSizePt}pt / 行距 ${tplStyle.lineHeight} / 页边距 ${tplStyle.marginMm}mm`,
      lang: doc.lang,
      sections: doc.sections.map((s) => ({ title: s.title, level: s.level })),
      style: tplStyle,
      rules: base?.rules ?? { abstractRange: [150, 300], minRefs: 10, required: [] },
      refStyle: refStyle === 'latex' || refStyle === 'bib' ? 'gbt' : refStyle,
      createdAt: Date.now()
    })
    if (!saved) {
      say('版式保存失败')
      return
    }
    setTemplates(await window.api.listTemplates())
    patch((d) => ({ ...d, templateId: saved.id }))
    say(`已套用版式 ${saved.style.fontSizePt}pt · 行距 ${saved.style.lineHeight} · 页边距 ${saved.style.marginMm}mm`)
  }

  const importStructure = async (): Promise<void> => {
    const res = await window.api.importOutline()
    if (res.canceled) return
    if (!res.ok || !res.items.length) {
      say(res.error || '没读到章节标题')
      return
    }
    setPlan({ items: res.items, picked: res.items.map(() => true) })
    setMenu(null)
    say(`从 ${res.name ?? '文档'} 读到 ${res.items.length} 个标题，确认后按标题合并`)
  }

  const openAbstract = async (): Promise<void> => {
    if (!doc || absLoading) return
    setAbsOpen(true)
    setAbsLoading(true)
    setAbsErr('')
    setAbsRes(null)
    const res = await window.api.suggestAbstract(doc)
    setAbsLoading(false)
    if (!res.ok || !res.versions?.length) {
      setAbsErr(res.error || '提炼失败')
      return
    }
    setAbsRes({
      elements: res.elements ?? { question: '', method: '', result: '', contribution: '' },
      versions: res.versions
    })
  }

  const applyAbstract = (v: { abstract: string; keywords: string[] }): void => {
    patch((d) => ({ ...d, abstract: v.abstract, keywords: v.keywords }))
    setAbsOpen(false)
    say('已写入摘要与关键词，记得按自己的口吻再改一遍')
  }

  const openPreview = (scope: ExportScope = 'full'): void => {
    setPreviewScope(scope)
    setPreviewHtml('')
    setPreview(true)
    setMenu(null)
    // 「组装全文」并进了这里（v11 B-06）：全文预览本身就是按章节顺序的拼装（不调用模型），阶段跟着往前走
    const stage = docRef.current?.stage ?? 'draft'
    if (scope === 'full' && stage !== 'assemble' && stage !== 'polish') patch((d) => ({ ...d, stage: 'assemble' }))
  }

  const importBib = async (): Promise<void> => {
    if (!doc) return
    const res = await window.api.importBib()
    if (res.canceled) return
    if (!res.ok) {
      say(`导入失败：${res.error}`)
      return
    }
    const have = new Set(doc.refs.map((r) => r.key))
    const added = res.refs.filter((r) => !have.has(r.key))
    patch((d) => ({ ...d, refs: [...d.refs, ...added] }))
    say(`导入 ${res.refs.length} 条，新增 ${added.length} 条${res.refs.length - added.length ? `，跳过重复 ${res.refs.length - added.length} 条` : ''}`)
    setTab('refs')
  }

  const removeRef = async (key: string): Promise<void> => {
    if (pending !== `ref-${key}`) {
      setPending(`ref-${key}`)
      say('再点一次移除这条文献')
      return
    }
    setPending('')
    patch((d) => ({ ...d, refs: d.refs.filter((r) => r.key !== key) }))
    say(`已移除 ${key}`)
  }

  /** 素材 → 论文（出口 1）：插一段带出处的引用块，并把出处登记进文献表 */
  const insertSnippet = (sn: Snippet): void => {
    if (!doc || !current) return
    const key = `sn${sn.id.replace(/^sn-/, '').replace(/[^a-z0-9]/gi, '').slice(0, 10)}`
    const ref: PaperRef = {
      key,
      type: 'misc',
      title: sn.source.docName || sn.source.paperTitle || sn.text.replace(/\s+/g, ' ').slice(0, 40),
      authors: [sn.source.author || '佚名'],
      year: sn.source.year || 'n.d.',
      container: '',
      volume: '',
      issue: '',
      pages: sn.source.page || '',
      publisher: '',
      doi: '',
      url: sn.source.url || ''
    }
    if (!doc.refs.some((r) => r.key === key)) patch((d) => ({ ...d, refs: [...d.refs, ref] }))
    const src = [sn.source.docName, sn.source.author, sn.source.year, sn.source.page ? `第 ${sn.source.page} 页` : '']
      .filter(Boolean)
      .join('，')
    const body = sn.text.trim().replace(/\n{3,}/g, '\n\n')
    const block = `> ${body.replace(/\n/g, '\n> ')}\n\n（出处：${src || '待补'}）[@${key}]`
    insertAtCursor(`${current.content.trim() ? '\n\n' : ''}${block}`)
    say(`已插入素材，并在文献表登记「${ref.authors[0]} ${ref.year}」`)
  }

  /** 选中文字 → 素材（入口 1），出处自动带上当前论文与节 */
  const saveSelection = async (): Promise<void> => {
    if (!doc || !current) return
    const picked = (selectionText || current.content.slice(selRange.start, selRange.end)).trim()
    if (picked.length < 8) {
      say('先选中一段文字再存素材')
      return
    }
    await onSaveSnippet({
      kind: 'quote',
      text: picked,
      projectId: doc.projectId,
      source: { paperId: doc.id, paperTitle: doc.title, sectionTitle: current.title, author: doc.author || undefined },
      tags: []
    })
  }

  const insertCite = (key: string): void => {
    if (!current) return
    const token = `[@${key}]`
    const el = taRef.current
    const content = current.content
    if (!el) {
      patchSection(current.id, { content: `${content}${token}`, status: 'draft' })
      return
    }
    const start = el.selectionStart ?? content.length
    const end = el.selectionEnd ?? start
    const next = `${content.slice(0, start)}${token}${content.slice(end)}`
    patchSection(current.id, { content: next, status: 'draft' })
    requestAnimationFrame(() => {
      el.focus()
      el.selectionStart = el.selectionEnd = start + token.length
    })
  }

  /** 从本地书架摘一段：正文插入引文块 + [@key]，文献表自动补条目 */
  const quoteBookHit = async (hit: BookHit): Promise<void> => {
    if (!doc || !current) {
      say('先选一个正文小节，再引用')
      return
    }
    const info = await window.api.libraryRef(hit.bookId)
    const key = info?.key ?? `book-${hit.bookId}`
    if (!doc.refs.some((r) => r.key === key)) {
      patch((d) => ({
        ...d,
        refs: [
          ...d.refs,
          {
            key,
            type: 'book',
            title: info?.title ?? hit.title,
            authors: [],
            year: info?.year ?? '',
            container: '',
            volume: '',
            issue: '',
            pages: `第 ${hit.index + 1} 段`,
            publisher: info?.publisher ?? '',
            doi: '',
            url: ''
          }
        ]
      }))
    }
    const quote = `> ${hit.text.replace(/\s+/g, ' ').trim()}\n\n[@${key}]`
    const el = taRef.current
    const content = current.content
    if (!el) {
      patchSection(current.id, { content: `${content}${content.trim() ? '\n\n' : ''}${quote}`, status: 'draft' })
    } else {
      const start = el.selectionStart ?? content.length
      const end = el.selectionEnd ?? start
      patchSection(current.id, {
        content: `${content.slice(0, start)}${quote}${content.slice(end)}`,
        status: 'draft'
      })
      requestAnimationFrame(() => {
        el.focus()
        el.selectionStart = el.selectionEnd = start + quote.length
      })
    }
    setTab('refs')
    say(`已引用「${hit.title}」第 ${hit.index + 1} 段，并在文献表生成条目 ${key}`)
  }

  const doExport = async (): Promise<void> => {
    if (!doc) return
    setMenu(null)
    // 导出前先 flush：缓冲里没合并的增量、900ms 防抖没落的那一版，都要先进文档
    drainPaperAcc()
    const snapshot = docRef.current ?? doc
    try {
      const saved = await window.api.savePaper({ ...snapshot, rev: paperRevRef.current })
      if (saved && typeof saved.rev === 'number') paperRevRef.current = saved.rev
    } catch {
      /* 落盘失败不拦导出：屏幕上是什么就导出什么 */
    }
    // 导出不按字数拦：全文目标只是参考（v9 §4.2），超了照样导出，
    // 只在完成后提示一句，删减由作者决定。
    const total = chars(snapshot.sections.map((s) => s.content).join('')) + chars(snapshot.abstract)
    const target = Number(snapshot.wordBudget?.target ?? 0)
    if (target > 0 && total > target * 1.1) {
      say(`全文 ${total} 字，比参考目标 ${target} 字多 ${total - target} 字；已照常导出。`)
    }
    setExporting(true)
    const res = await window.api.exportPaper({ doc: snapshot, style: refStyle, format, scope })
    setExporting(false)
    if (res.canceled) return
    if (!res.ok) {
      say(`导出失败：${res.error}`)
      return
    }
    say(`已导出 ${res.path}${res.extra ? '（含 .bib）' : ''}`)
  }

  if (!doc) {
    return (
      <section className="main pp-main">
        <div className="pp-loading">正在打开论文…</div>
      </section>
    )
  }

  const metaTotal = chars(doc.sections.map((s) => s.content).join(''))
  const currentChars = current ? chars(current.content) : 0
  /** 工具栏此刻唯一的主操作（v11 B-06）：正在写→停止；有断点→继续；空节→生成本节；没到下限→续写；够了→润色 */
  const toolbar = toolbarAction({
    running: Boolean(genId) && genId === current?.id,
    hasResume: doc.resume?.sectionId === current?.id,
    empty: !current?.content.trim(),
    underTarget: currentChars < sectionContract.minChars
  })
  /** 引用了但文献表里没有的 key，预览与核验共用（普通计算，不能放在提前 return 之后用 hook） */
  const unresolved = doc
    ? citedKeys([...doc.sections.map((s) => s.content), doc.abstract].join('\n')).filter(
        (k) => !doc.refs.some((r) => r.key === k)
      )
    : []

  const metaPanel = (
    <PaperMetadataPanel
      doc={doc}
      totalChars={metaTotal}
      sectionTarget={sectionContract.targetChars}
      terms={terms}
      saving={saving}
      savedAt={savedAt}
      onPatch={patch}
      onStart={() => {
        if (doc.sections.length) setSel(doc.sections[0].id)
        else addSection(1)
        setDirectoryOpen(false)
      }}
      onOutline={() => void outline()}
      onAbstract={() => void openAbstract()}
      onCover={() => setCoverOpen(true)}
      onGlossary={() => setGlossaryOpen(true)}
    />
  )

  const editor = current && (
    <div className="pp-editor">
      <div className="pp-editor-head pp-title-row">
        <Select
          className="pp-level"
          value={current.level}
          onChange={(e) => patchSection(current.id, { level: Number(e.target.value) })}
          title="层级"
        >
          {[1, 2, 3].map((l) => (
            <option key={l} value={l}>
              {LEVEL_LABEL[l]}
            </option>
          ))}
        </Select>
        <input
          className="pp-sec-title"
          value={current.title}
          onChange={(e) => patchSection(current.id, { title: e.target.value })}
        />
        <Select
          className="pp-status"
          value={current.status}
          onChange={(e) => patchSection(current.id, { status: e.target.value as PaperSection['status'] })}
        >
          {(Object.keys(STATUS_LABEL) as PaperSection['status'][]).map((s) => (
            <option key={s} value={s}>
              {STATUS_LABEL[s]}
            </option>
          ))}
        </Select>
        {paperStatus.text && (
          <span className="pp-live-lag">
            {paperStatus.text}            {paperStatus.jobId && (
              <button
                className="btn ghost"
                style={{ marginLeft: 8, padding: '2px 8px' }}
                onClick={async () => {
                  const res = await window.api.cancelJob(paperStatus.jobId!)
                  setPaperStatus({ text: res.ok ? '延迟任务已取消' : res.error ?? '取消失败' })
                }}
              >
                取消
              </button>
            )}
          </span>
        )}
      </div>

      <PaperToolbar
        action={toolbar}
        stage={STAGE_LABEL[doc?.stage ?? 'draft']}
        locked={Boolean(genId) || Boolean(allRun)}
        moreOpen={moreOpen}
        onToggleMore={() => setMoreOpen((v) => !v)}
        onPrimary={() => {
          if (toolbar === 'resume') void resumeSection()
          else if (toolbar === 'continue') void resumeSection({ left: sectionContract.minChars - currentChars, sectionId: current.id })
          else if (toolbar === 'generate') void generate(current.id)
          else if (toolbar === 'polish') void polishSection()
        }}
        onStop={() => {
          allStopRef.current = true
          // 停止前先落一次：已写的字不能因为停止按钮丢掉；同时标下断点，
          // 工具栏据此把主操作换成「继续」（v9 §4.5）。
          drainRef.current()
          const d = docRef.current
          if (d) {
            const sec = d.sections.find((s) => s.id === current.id)
            const next = {
              ...d,
              resume: { sectionId: current.id, chars: chars(sec?.content ?? ''), at: Date.now() }
            }
            docRef.current = next
            setDoc(next)
            void window.api.savePaper({ ...next, rev: paperRevRef.current }).catch(() => undefined)
          }
          if (backgroundJobRef.current && (window.api as typeof window.api & Partial<DocumentJobApi>).cancelDocumentJob) void (window.api as typeof window.api & DocumentJobApi).cancelDocumentJob(backgroundJobRef.current)
          else void window.api.abortPaper(`sec:${docRef.current?.id}:${current.id}`)
        }}
        canRewrite={Boolean(current.content.trim())}
        onRewrite={() => {
          setMoreOpen(false)
          void rewriteSection()
        }}
        onWriteAll={() => {
          setMoreOpen(false)
          void writeAll()
        }}
        allProgress={allRun}
        translateLocked={Boolean(trSec) || Boolean(genId)}
        onTranslate={() => {
          setMoreOpen(false)
          setTrMenu(true)
        }}
        onUndoPolish={
          polishPrev
            ? () => {
                patchSection(polishPrev.id, { content: polishPrev.content })
                setPolishPrev(null)
                say('已撤销润色')
              }
            : undefined
        }
        briefOn={briefOpen || Boolean(sectionContract.brief)}
        onToggleBrief={() => setBriefOpen((v) => !v)}
        instrOn={instrOpen || Boolean(instr.trim())}
        onToggleInstr={() => setInstrOpen((v) => !v)}
        tools={
          <>
            <label className="pp-section-workflow" title="仅用于章节生成、重写和续写；大纲、摘要、分块操作与润色不使用此选择">
              章节写作
              <Select
                aria-label="章节写作流程"
                value={sectionWorkflow}
                disabled={Boolean(genId) || Boolean(allRun)}
                onChange={(event) => setSectionWorkflow(event.target.value === 'autonomous' ? 'autonomous' : 'fixed')}
              >
                <option value="fixed">固定流程</option>
                <option value="autonomous">自主取材写作</option>
              </Select>
            </label>
            {cfg && (
              <ModuleModelPick
                cfg={cfg}
                value={ppModel}
                fallback={cfg.defaults.paper}
                label="模型"
                onChange={setPpModel}
                onCfg={onCfg}
              />
            )}
            <details className="pp-insert">
              <summary className="pp-btn">插入 ▾</summary>
              <div className="pp-insert-menu">
                <div className="pp-insert-label">引用文献</div>
                <Select
                  className="pp-cite"
                  value=""
                  onChange={(e) => {
                    if (e.target.value) insertCite(e.target.value)
                  }}
                  onMouseDown={() => {
                    if (doc.refs.length === 0) say('还没有文献：先在右侧「导入 BibTeX」，再回来插入引用')
                  }}
                  title={doc.refs.length ? '在光标处插入引用' : '先导入 BibTeX'}
                >
                  <option value="">{doc.refs.length ? '选择文献…' : '还没有文献'}</option>
                  {doc.refs.map((r) => (
                    <option key={r.key} value={r.key}>
                      {r.key} · {(r.authors[0] ?? '').slice(0, 12)} {r.year}
                    </option>
                  ))}
                </Select>
                <div className="pp-insert-label">项目素材</div>
                <Select
                  className="pp-cite"
                  value=""
                  onChange={(e) => {
                    const found = snippets.find((s) => s.id === e.target.value)
                    if (found) insertSnippet(found)
                  }}
                  onMouseDown={() => {
                    if (snippets.length === 0) say('还没有素材：在翻译页或对话里点「存素材」，这里就能插入')
                  }}
                  title={snippets.length ? '把素材作为带出处的引用块插入光标处' : '还没有素材'}
                >
                  <option value="">{snippets.length ? '选择素材…' : '还没有素材'}</option>
                  {snippets.slice(0, 30).map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.kind === 'translation' ? '译' : s.kind === 'quote' ? '引' : s.kind === 'data' ? '数' : '记'} ·{' '}
                      {s.text.replace(/\s+/g, ' ').slice(0, 22)}
                    </option>
                  ))}
                </Select>
              </div>
            </details>
          </>
        }
      >
        <span
          className={`pp-word-now ${currentChars > sectionContract.maxChars ? 'over' : currentChars >= sectionContract.minChars ? 'ok' : ''}`}
          title="本节当前字数 / 契约区间"
        >
          {currentChars} / {sectionContract.targetChars} 字
        </span>
        <label className="pp-word-target" title={`本节契约：${sectionContract.minChars}–${sectionContract.maxChars} 字；生成前固定，不靠事后压缩`}>
          <input
            type="text"
            inputMode="numeric"
            value={sectionContract.targetChars}
            onChange={(e) => {
              const n = Math.max(100, Math.min(20000, Number(e.target.value.replace(/[^\d]/g, '')) || 100))
              updateContract({ targetChars: n })
            }}
          />
          <span>字/节</span>
        </label>
        <span className="pp-word-range" title="允许区间（±10%）">
          {sectionContract.minChars}–{sectionContract.maxChars}
        </span>
      </PaperToolbar>

      {/* 翻译的语言与范围：从「更多 ▾ → 翻译」展开，落在工具栏下方 */}
      <div className="pp-tr-drop">
        {trMenu && (
          <>
            <div className="pp-tr-mask" onClick={() => setTrMenu(false)} />
            <div className="pp-tr-menu">
              <LangSelect value={trTarget} onChange={setTrTarget} label="译成" />
              <button
                className="pp-tr-act"
                disabled={Boolean(trSec) || !current.content.trim()}
                onClick={() => {
                  setTrMenu(false)
                  void translateSection(current.id)
                }}
              >
                翻译本节
                <span>保留公式、引用与加粗</span>
              </button>
              <button
                className="pp-tr-act"
                disabled={Boolean(trSec) || !doc?.abstract.trim()}
                onClick={() => {
                  setTrMenu(false)
                  void translateAbstract()
                }}
              >
                翻译摘要
                <span>题目与关键词保留原样</span>
              </button>
              <button
                className="pp-tr-act"
                disabled={Boolean(trSec)}
                onClick={() => {
                  setTrMenu(false)
                  void translateWhole()
                }}
              >
                翻译全文
                <span>逐节翻译并自动保存</span>
              </button>
              {trUndo?.id === current.id && (
                <button
                  className="pp-tr-act ghost"
                  onClick={() => {
                    setTrMenu(false)
                    undoTranslate()
                  }}
                >
                  撤销上次翻译
                </button>
              )}
            </div>
          </>
        )}
      </div>

      {/* 「重写本节」留下的原稿：对照条一直挂着，直到保留新稿或恢复原稿（v11 B-06） */}
      {rewritePrev?.id === current.id && rewritePrev.content !== current.content && (
        <RewriteCompare
          title={rewritePrev.title}
          before={rewritePrev.content}
          after={current.content}
          busy={genId === current.id}
          onRestore={() => {
            if (genRef.current === current.id) return
            patchSection(current.id, { content: rewritePrev.content, status: rewritePrev.status, contract: rewritePrev.contract })
            setRewritePrevs(({ [current.id]: _resolved, ...rest }) => rest)
            say('已恢复重写前的原稿')
          }}
          onKeep={() => {
            if (genRef.current === current.id) return
            setRewritePrevs(({ [current.id]: _resolved, ...rest }) => rest)
            say('已保留新稿')
          }}
        />
      )}

      {instrOpen && (
        <div className="pp-instr-row">
          <input
            className="pp-instr"
            autoFocus
            value={instr}
            onChange={(e) => setInstr(e.target.value)}
            placeholder="补充要求（可选）：如 与第 2 节呼应、突出样本量不足的局限"
          />
          <button className="pp-btn" onClick={() => setInstrOpen(false)}>
            收起
          </button>
        </div>
      )}

      {briefOpen && (
        <div className="pp-brief">
          <div className="pp-brief-head">
            <span>本节写作契约</span>
            <span className="pp-brief-range">
              目标 {sectionContract.targetChars} 字 · 允许 {sectionContract.minChars}–{sectionContract.maxChars} 字
            </span>
            <button
              className="pp-btn ghost"
              onClick={() => {
                if (!current) return
                patchSection(current.id, { contract: normalizeSectionContract({ targetChars: sectionContract.targetChars }) })
              }}
            >
              清空 brief
            </button>
            <button className="pp-btn ghost" onClick={() => setBriefOpen(false)}>
              收起
            </button>
          </div>
          <div className="pp-brief-grid">
            <label className="pp-brief-field wide">
              <span>本节中心论点</span>
              <input
                value={sectionContract.brief?.thesis ?? ''}
                placeholder="一句话写清这一节要证明/说明什么"
                onChange={(e) => updateBrief({ thesis: e.target.value })}
              />
            </label>
            <label className="pp-brief-field">
              <span>必须覆盖（逗号分隔）</span>
              <input
                value={(sectionContract.brief?.mustCover ?? []).join('，')}
                placeholder="样本、方法、对照组、局限"
                onChange={(e) => updateBrief({ mustCover: splitList(e.target.value) })}
              />
            </label>
            <label className="pp-brief-field">
              <span>禁止写（逗号分隔）</span>
              <input
                value={(sectionContract.brief?.avoid ?? []).join('，')}
                placeholder="空话、科普腔、重复上一节"
                onChange={(e) => updateBrief({ avoid: splitList(e.target.value) })}
              />
            </label>
            <label className="pp-brief-field">
              <span>必引 key（逗号分隔）</span>
              <input
                value={(sectionContract.brief?.requiredRefs ?? []).join('，')}
                placeholder="lewis2020rag，li2022"
                onChange={(e) => updateBrief({ requiredRefs: splitList(e.target.value) })}
              />
            </label>
            <label className="pp-brief-field">
              <span>目标读者</span>
              <input
                value={sectionContract.brief?.reader ?? ''}
                placeholder="同行评审 / 答辩委员会 / 政策读者"
                onChange={(e) => updateBrief({ reader: e.target.value })}
              />
            </label>
            <label className="pp-brief-field">
              <span>语气</span>
              <input
                value={sectionContract.brief?.tone ?? ''}
                placeholder="克制、实证、避免断言过头"
                onChange={(e) => updateBrief({ tone: e.target.value })}
              />
            </label>
          </div>
          <div className="pp-brief-plan">
            生成预算：{sectionBudget.blocks.map((b) => `第 ${b.index} 段 ${b.target} 字（≤${b.max}）`).join('；')}
          </div>
        </div>
      )}

      {genId === current.id && (
        <div className="pp-streaming">
          模型正在写「{current.title}」，可以边看边停。
          {genSecs > 5 && <span className="pp-stream-secs">已等 {genSecs} 秒{genSecs > 40 ? '，端点较慢，首字常要 1 分多钟' : ''}</span>}
        </div>
      )}

      {/* 证据：这一节写作时注入的译文段 / 素材 */}
      <div className="pp-evidence">
        <span className="pp-evidence-label">
          证据 {(current.sources ?? []).length}
        </span>
        {(current.sources ?? []).map((s, i) => {
          const sn = s.snippetId ? snippets.find((x) => x.id === s.snippetId) : null
          const text = s.label || sn?.text || (s.docId ? `译文段 #${(s.segIndex ?? 0) + 1}` : '证据')
          return (
            <span key={`${s.docId ?? s.snippetId}-${i}`} className="pp-evidence-chip" title={sn?.text ?? text}>
              <button
                className="pp-evidence-jump"
                title={s.docId ? '回译文核对这一段' : '素材内容'}
                onClick={() => {
                  if (s.docId && typeof s.segIndex === 'number') onOpenTranslate?.(s.docId, s.segIndex)
                }}
              >
                {text.replace(/\s+/g, ' ').slice(0, 26)}
              </button>
              <button
                title="移除这条证据"
                onClick={() =>
                  patchSection(current.id, { sources: (current.sources ?? []).filter((_, k) => k !== i), facts: undefined })
                }
              >
                ×
              </button>
            </span>
          )
        })}
        <Select
          className="pp-evidence-add"
          value=""
          disabled={snippets.length === 0}
          title={snippets.length ? '把素材挂到本节，写作时会作为证据注入' : '还没有素材：翻译页点「存素材」'}
          onChange={(e) => {
            const sn = snippets.find((x) => x.id === e.target.value)
            if (!sn) return
            const next = [...(current.sources ?? []), { snippetId: sn.id, label: sn.text.slice(0, 40) }]
            patchSection(current.id, { sources: next, facts: undefined })
          }}
        >
          <option value="">＋ 挂素材…</option>
          {snippets.slice(0, 40).map((s) => (
            <option key={s.id} value={s.id}>
              {s.kind === 'translation' ? '译' : s.kind === 'quote' ? '引' : s.kind === 'data' ? '数' : '记'} ·{' '}
              {s.text.replace(/\s+/g, ' ').slice(0, 24)}
            </option>
          ))}
        </Select>
      </div>
      {error && <div className="pp-error">{error}</div>}

      {mode !== 'rich' && (
        <div className="pp-format">
        {(
          [
            ['bold', 'B', '加粗（Ctrl+B）'],
            ['italic', 'I', '斜体（Ctrl+I）'],
            ['sup', 'X²', '上标'],
            ['sub', 'X₂', '下标'],
            ['cite', '[n]', '插入引用（Ctrl+Shift+C）'],
            ['math', '∑', '行内公式'],
            ['ul', '•', '无序列表'],
            ['ol', '1.', '有序列表'],
            ['quote', '❝', '引用块'],
            ['table', '▦', '插入带表题的表格'],
            ['figref', '图↗', '插入图交叉引用，如 [[fig:1]]'],
            ['tblref', '表↗', '插入表交叉引用，如 [[tbl:1]]']
          ] as const
        ).map(([k, face, tip]) => (
          <button
            key={k}
            className="pp-fmt-btn"
            title={tip}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => applyCmd(k)}
          >
            {face}
          </button>
        ))}
        <button
          className="pp-fmt-btn"
          title="插入图片，Word/PDF 自动编号「图 1、图 2」"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void insertFigure()}
        >
          图
        </button>
        <span className="pp-fmt-tip" title="标记随正文保存，预览与导出同源">ⓘ</span>
      </div>
      )}

      <div className={`pp-canvas ${mode}`}>
        {mode !== 'preview' && (
          <div
            className="pp-text-wrap"
            ref={mode === 'rich' ? richEditorRef : undefined}
            onMouseUp={mode === 'rich' ? syncRichSel : undefined}
            onKeyUp={mode === 'rich' ? syncRichSel : undefined}
          >
            {mode === 'rich' ? (
              <>
              {selectionError && <div className="pp-live-lag" role="status">{selectionError}</div>}
              {selRange.end > selRange.start && (
                <PaperSelectionActions
                  onTranslate={() => void translateSelection()}
                  onPolish={() => void polishSelection()}
                  onSave={() => void saveSelection()}
                />
              )}
              <RichEditor
                value={current.content}
                resetKey={`${doc.id}:${current.id}`}
                onChange={(md) => patchSection(current.id, { content: md, status: markDraft(current.status) })}
                placeholder="直接写正文。引用 [@key]、公式与常见 Markdown 标记可以照常输入。"
              />

              {(() => {
                const keys = Array.from(new Set([...String(current.content ?? '').matchAll(/\[@([^\]]+)\]/g)].map((m) => m[1].trim())))
                if (keys.length === 0) return null
                return (
                  <div className="pp-refchips" aria-label="本节引用">
                    <span className="pp-refchips-lbl">引用</span>
                    {keys.map((key) => {
                      const ref = doc.refs.find((r) => r.key === key)
                      return (
                        <button
                          key={key}
                          className={`pp-refchip ${ref ? 'ok' : 'bad'}`}
                          title={ref ? `${ref.title}（${ref.year || '年份未知'}）` : `未解析的引用 key：${key}`}
                          onClick={() => setTab('refs')}
                        >
                          <span>@{key}</span>
                          <em>{ref ? `${ref.authors?.[0] ?? ''} ${ref.year ?? ''}`.trim() || '已收录' : '未解析'}</em>
                        </button>
                      )
                    })}
                  </div>
                )
              })()}
              </>
            ) : (
            <>
            {selRange.end > selRange.start && (
              <PaperSelectionActions
                onFormat={applyCmd}
                onTranslate={() => void translateSelection()}
                onPolish={() => void polishSelection()}
                onSave={() => void saveSelection()}
              />
            )}
            <textarea
              ref={taRef}
              className="pp-text"
              spellCheck={false}
              value={current.content}
              style={{
                fontFamily: doc.style?.fontFamily ? `"${doc.style.fontFamily}", serif` : undefined,
                fontSize: `${((doc.style?.fontSizePt ?? tplStyle.fontSizePt ?? 12) * 4) / 3}px`,
                lineHeight: doc.style?.lineHeight ?? tplStyle.lineHeight ?? 1.75
              }}
              onChange={(e) =>
                patchSection(current.id, { content: e.target.value, status: markDraft(current.status) })
              }
              onSelect={syncSel}
              onKeyUp={syncSel}
              onMouseUp={syncSel}
              onBlur={() => {
                setSelRange({ start: 0, end: 0 })
                setSelectionText('')
              }}
              onKeyDown={(e) => {
                const mod = e.ctrlKey || e.metaKey
                const key = e.key.toLowerCase()
                if (mod && !e.shiftKey && key === 'b') {
                  e.preventDefault()
                  applyCmd('bold')
                  return
                }
                if (mod && !e.shiftKey && key === 'i') {
                  e.preventDefault()
                  applyCmd('italic')
                  return
                }
                if (mod && e.shiftKey && key === 'c') {
                  e.preventDefault()
                  applyCmd('cite')
                  return
                }
                if (e.key === 'Escape') {
                  // 同时把 DOM 选区收起来：否则受控 textarea 重渲染会再抛一次 select，浮条又冒出来
                  const el = taRef.current
                  if (el) {
                    const p = el.selectionEnd
                    el.setSelectionRange(p, p)
                  }
                  setSelRange({ start: 0, end: 0 })
                  setSelectionText('')
                  setTr(null)
                }
              }}
              placeholder="在这里写这一节；标记：**粗** *斜* ^上标^ ~下标~ $公式$ [@key] 引用，[[fig:1]] / [[tbl:1]] 图表交叉引用；行首 - / 1. / > / |a|b| 分别对应列表、引用块、表格；表题写「表：说明 {#tbl-key}」。"
            />
            {(() => {
              const keys = Array.from(new Set([...String(current.content ?? '').matchAll(/\[@([^\]]+)\]/g)].map((m) => m[1].trim())))
              if (keys.length === 0) return null
              return (
                <div className="pp-refchips" aria-label="本节引用">
                  <span className="pp-refchips-lbl">引用</span>
                  {keys.map((key) => {
                    const ref = doc.refs.find((r) => r.key === key)
                    return (
                      <button
                        key={key}
                        className={`pp-refchip ${ref ? 'ok' : 'bad'}`}
                        title={ref ? `${ref.title}（${ref.year || '年份未知'}）` : `未解析的引用 key：${key}`}
                        onClick={() => setTab('refs')}
                      >
                        <span>@{key}</span>
                        <em>{ref ? `${ref.authors?.[0] ?? ''} ${ref.year ?? ''}`.trim() || '已收录' : '未解析'}</em>
                      </button>
                    )
                  })}
                </div>
              )
            })()}
            </>
            )}
            <div className={`pp-wordbar ${currentChars > sectionContract.maxChars ? 'over' : ''}`}>
              <span>本节 {currentChars} / {sectionContract.targetChars} 字</span>
              <span>契约 {sectionContract.minChars}–{sectionContract.maxChars}</span>
              <span>全文 {metaTotal} 字</span>
              {currentChars > sectionContract.maxChars && <b>超出契约上限 {sectionContract.maxChars} 字，删减由你决定</b>}
            </div>
          </div>
        )}
        {(mode === 'split' || mode === 'preview') && (
          <div className="pp-live">
            <div className="pp-live-head">
              <span>
                实时预览
                {typingBehind && <span className="pp-live-lag">排版跟上中</span>}
              </span>
              <span>{currentChars} 字</span>
            </div>
            {deferredText.trim() ? (
              <StreamText
                text={deferredText}
                streaming={Boolean(genId && genId === sel)}
                numbers={numbers}
                onCite={() => setTab('refs')}
              />
            ) : (
              <div className="pp-empty">这一节还没有内容。左边打字，这里实时排版。</div>
            )}
          </div>
        )}
      </div>

      {tr && (
        <div className="pp-tr">
          <div className="pp-tr-head">
            <span>{tr.loading ? (tr.mode === 'polish' ? '润色中…' : '翻译中…') : tr.error ? '处理失败' : tr.mode === 'polish' ? '润色稿' : '译文'}</span>
            <button className="pp-x" onClick={() => setTr(null)}>
              ×
            </button>
          </div>
          {tr.error ? <div className="pp-error">{tr.error}</div> : <div className="pp-tr-body">{tr.dst || '…'}</div>}
          <div className="pp-tr-acts">
            <button
              className="pp-mini"
              disabled={!tr.dst}
              onClick={() => {
                void navigator.clipboard.writeText(tr.dst)
                say('译文已复制')
              }}
            >
              复制
            </button>
            {tr.original !== current.content && <div className="pp-note" role="status">原文已变化，请重新选中后处理；本次结果仍可复制。</div>}
            <button className="pp-mini" disabled={!tr.dst || tr.original !== current.content} onClick={replaceWithTranslation}>
              替换原文
            </button>
          </div>
        </div>
      )}
    </div>
  )

  const refsPanel = (
    <PaperReferencesPanel
      refs={doc.refs}
      numbers={numbers}
      canInsert={Boolean(current)}
      library={library}
      onImport={() => void importBib()}
      onRemove={(key) => void removeRef(key)}
      onInsert={insertCite}
      onQuote={(hit) => void quoteBookHit(hit)}
    />
  )

  const checkPanel = (
    <PaperCheckPanel
      doc={doc}
      check={check}
      onCheck={() => void window.api.checkPaper(doc).then(setCheck)}
      onLocate={locateIn}
      onReferences={() => setTab('refs')}
      onMetadata={() => setSel('meta')}
    />
  )

  return (
    <div className="mod">
      <section className="main pp-main" onMouseDown={(e) => e.target === e.currentTarget && setMenu(null)}>
      {draftOffer && (
        <div className="pp-restore">
          <span>
            上次写作中断，草稿比已保存的多 {chars(draftOffer.sections.map((s) => s.content).join(''))} 字
          </span>
          <button
            className="pp-tool"
            onClick={() => {
              setDoc(draftOffer)
              setDraftOffer(null)
              setToast('已恢复草稿，正在保存')
            }}
          >
            恢复草稿
          </button>
          <button
            className="pp-tool"
            onClick={() => {
              void window.api.clearPaperDraft(draftOffer.id)
              setDraftOffer(null)
            }}
          >
            丢弃
          </button>
        </div>
      )}
      <div className="pp-bar">
        <div className="pp-bar-left">
          <button className="pp-tool pp-directory-toggle" aria-expanded={directoryOpen} aria-controls="paper-directory" onClick={() => setDirectoryOpen(!directoryOpen)}>
            {directoryOpen ? '收起目录' : '目录'}
          </button>
          <div className="pp-paper-switch static">
            <span className="pp-doc-ico">{doc.kind === 'proposal' ? '开' : '文'}</span>
            <span className="pp-paper-title">{doc.title || (doc.kind === 'proposal' ? '未命名开题报告' : '未命名论文')}</span>
          </div>
          <span className="pp-kind">{doc.kind === 'proposal' ? '开题报告' : '论文'}</span>
          <span className="pp-lang">{doc.lang === 'zh' ? '中文' : 'English'}</span>
        </div>
        <div className="pp-bar-right">
          <span className="pp-save" data-status-kind="save" data-state={saving ? 'pending' : saveError ? 'error' : savedAt ? 'saved' : 'pending'} title={saveError}>{saving ? '保存中…' : saveError ? '保存待处理' : savedAt ? '已保存' : ''}</span>
          <button className="pp-tool layout-panel-toggle" aria-expanded={auxiliaryOpen} aria-controls="paper-auxiliary" onClick={() => setAuxiliaryOpen(!auxiliaryOpen)}>
            {auxiliaryOpen ? '收起资料' : '资料与核验'}
          </button>
          <button className="pp-tool pp-cover-btn" title="单独编辑封面" onClick={() => setCoverOpen(true)}>
            封面
          </button>
          <button className="pp-tool" title="全文预览：目录、连续排版、未解析引用、导出" onClick={() => openPreview('full')}>
            全文预览
          </button>
          <button className="pp-tool" title="管理多个术语库" onClick={() => setGlossaryOpen(true)}>
            术语库 {terms}
          </button>
          <button className={`pp-tool ${menu === 'export' ? 'open' : ''}`} onClick={() => setMenu(menu === 'export' ? null : 'export')}>
            导出 ▾
          </button>
        </div>
        {menu === 'export' && (
          <>
            <div className="menu-mask" onClick={() => setMenu(null)} />
            <div className="menu pp-export-menu">
              <div className="menu-label">导出格式</div>
              <div className="pp-fmt-grid">
                {FORMATS.map((f) => (
                  <button
                    key={f.key}
                    className={`pp-fmt ${format === f.key ? 'on' : ''}`}
                    onClick={() => setFormat(f.key)}
                    title={f.desc}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
              <div className="pp-fmt-desc">{FORMATS.find((f) => f.key === format)?.desc}</div>

              {(format === 'docx' || format === 'pdf' || format === 'md') && (
                <>
                  <div className="menu-label">参考文献样式</div>
                  <div className="pp-fmt-row">
                    {REF_STYLES.map((s) => (
                      <button
                        key={s.key}
                        className={`pp-fmt ${refStyle === s.key ? 'on' : ''}`}
                        onClick={() => setRefStyle(s.key)}
                      >
                        {s.label}
                      </button>
                    ))}
                  </div>
                </>
              )}

              {format !== 'bib' && format !== 'tex' && (
                <>
                  <div className="menu-label">导出范围</div>
                  <div className="pp-fmt-row">
                    {SCOPES.map((s) => (
                      <button
                        key={s.key}
                        className={`pp-fmt ${scope === s.key ? 'on' : ''}`}
                        onClick={() => setScope(s.key)}
                        title={s.desc}
                      >
                        {s.label}
                      </button>
                    ))}
                  </div>
                </>
              )}

              <button className="pp-export-go" disabled={exporting} onClick={() => void doExport()}>
                {exporting ? '导出中…' : `导出 ${FORMATS.find((f) => f.key === format)?.label}`}
              </button>
            </div>
          </>
        )}

        {menu === 'templates' && (
          <>
            <div className="menu-mask" onClick={() => setMenu(null)} />
            <div className="menu pp-tpl-menu">
              <div className="menu-label">套用模板 · 按标题保留正文</div>
              <button
                className="pp-tpl-num pp-tpl-num-btn"
                onClick={async () => {
                  const res = await window.api.numbersToTitles(doc.id)
                  if (res.ok && res.doc) {
                    setDoc(res.doc)
                    setToast(`已把当前序号写进 ${res.changed ?? 0} 个标题`)
                  } else {
                    setToast(res.error || '写入序号失败')
                  }
                }}
              >
                把当前序号写进标题（只做一次）
                <span>之后序号就是普通文字，插节、调序自己改</span>
              </button>
              <div className="pp-tpl-list">
                {templates.map((t) => (
                  <button
                    key={t.id}
                    className={`pp-tpl ${doc.templateId === t.id ? 'on' : ''}`}
                    onClick={() => applyTemplate(t)}
                  >
                    <span className="pp-tpl-name">
                      {t.name}
                      {t.builtin ? '' : ' · 我的'}
                    </span>
                    <span className="pp-tpl-desc">{t.desc}</span>
                    <span className="pp-tpl-rule">
                      摘要 {t.rules.abstractRange[0]}–{t.rules.abstractRange[1]} 字 · 文献 ≥{t.rules.minRefs} ·{' '}
                      {t.sections.length} 节
                    </span>
                  </button>
                ))}
                {templates.length === 0 && <div className="pp-empty">还没读到模板</div>}
              </div>
              <button
                className="btn ghost sm pp-tpl-import"
                onClick={() => {
                  setMenu(null)
                }}
              >
                版式、字数、封面 → 论文设置
              </button>
              <div className="menu-label">我的模板</div>
              <div className="pp-tpl-save">
                <input
                  value={tplName}
                  onChange={(e) => setTplName(e.target.value)}
                  placeholder="模板名，留空用论文题目"
                />
                <button className="btn ghost sm" onClick={() => void saveAsTemplate()}>
                  另存为模板
                </button>
              </div>
              <button className="btn ghost sm pp-tpl-import" onClick={() => void importStructure()}>
                从 Word / Markdown / LaTeX 导入结构
              </button>
            </div>
          </>
        )}
      </div>

      {plan && (
        <div className="pp-plan">
          <div className="pp-plan-head">
            <span>大纲计划 · {plan.picked.filter(Boolean).length}/{plan.items.length} 节</span>
            <span className="pp-plan-tip">取消勾选的章节不会写进新大纲，原有正文保留在文末</span>
          </div>
          <div className="pp-plan-list">
            {plan.items.map((it, i) => (
              <label key={`${it.title}-${i}`} className={`pp-plan-row lv${it.level}`}>
                <input
                  type="checkbox"
                  checked={plan.picked[i]}
                  onChange={(e) => {
                    const next = [...plan.picked]
                    next[i] = e.target.checked
                    setPlan({ ...plan, picked: next })
                  }}
                />
                <span className="pp-plan-title">{it.title}</span>
                <span className="pp-plan-lv">{it.level === 1 ? '一级' : '二级'}</span>
              </label>
            ))}
          </div>
          <div className="pp-plan-acts">
            <button className="btn ghost sm" onClick={() => setPlan(null)}>
              取消
            </button>
            <button className="btn primary sm" onClick={applyPlan}>
              应用大纲
            </button>
          </div>
        </div>
      )}

      <div className={`pp-body${directoryOpen ? ' directory-open' : ''}${auxiliaryOpen ? ' auxiliary-open' : ''}`}>
        <aside className="pp-tree" id="paper-directory" onClick={(e) => { if ((e.target as HTMLElement).closest('.pp-node')) setDirectoryOpen(false) }}>
          <div className="pp-tree-head">
            <span>章节</span>
            <div className="pp-tree-acts">
              <button className="pp-mini" title="加一级章节" onClick={() => addSection(1, current?.id)}>
                ＋节
              </button>
              <button className="pp-mini" title="加二级小节" onClick={() => addSection(2, current?.id)}>
                ＋小节
              </button>
            </div>
          </div>
          <div className="pp-tree-scroll">
            <button className={`pp-node meta ${sel === 'meta' ? 'on' : ''}`} onClick={() => setSel('meta')}>
              <span className="pp-node-dot" />
              <span className="pp-node-title">标题与摘要</span>
            </button>
            {doc.sections.map((s) => (
              <div
                key={s.id}
                className={`pp-node l${s.level} ${sel === s.id ? 'on' : ''} ${genId === s.id ? 'gen' : ''}`}
                style={{ paddingLeft: 10 + (s.level - 1) * 16 }}
                onClick={() => setSel(s.id)}
              >
                <span
                  className={`pp-node-dot ${s.contract?.acceptance ? (s.contract.acceptance.ok ? 'done' : 'draft') : s.status}`}
                  title={
                    s.contract?.acceptance
                      ? `验收 ${s.contract.acceptance.actual}/${s.contract.acceptance.target} 字${
                          s.contract.acceptance.issues?.length ? `：${s.contract.acceptance.issues.join('；')}` : '（通过）'
                        }`
                      : '还没验收'
                  }
                />
                <span className="pp-node-title">{secLabel(s)}</span>
                {/* 断点标记：主操作「继续」只出现在那一节的工具栏上，别的节靠这个标记知道上次停在哪（v11 B-06） */}
                {doc.resume?.sectionId === s.id && !genId && (
                  <span className="pp-node-bp" title="上次停在这里；选中这一节后点「继续」">
                    断点
                  </span>
                )}
                <span className="pp-node-n">{chars(s.content) || ''}</span>
                <span className="pp-node-acts">
                  <button title="上移" onClick={(e) => { e.stopPropagation(); moveSection(s.id, -1) }}>
                    ↑
                  </button>
                  <button title="下移" onClick={(e) => { e.stopPropagation(); moveSection(s.id, 1) }}>
                    ↓
                  </button>
                  <button title="删除" onClick={(e) => { e.stopPropagation(); void removeSection(s.id) }}>
                    ×
                  </button>
                </span>
              </div>
            ))}
          </div>
        </aside>

        {sel === 'meta' ? metaPanel : editor || metaPanel}

        <aside className="pp-side" id="paper-auxiliary">
          <div className="pp-tabs">
            <button
              className={tab === 'materials' ? 'on' : ''}
              onClick={() => setTab('materials')}
              title="本节挂的资料、正文里每个数字的出处、没有来源的统计数字（v11 B-05）"
            >
              资料
            </button>
            <button className={tab === 'refs' ? 'on' : ''} onClick={() => setTab('refs')}>
              文献 {doc.refs.length}
            </button>
            <button className={tab === 'check' ? 'on' : ''} onClick={() => setTab('check')} title="引用、字数契约、无来源数字、重复段落">
              核验{check?.unsourced?.length ? ` · 待核实 ${check.unsourced.length}` : ''}
            </button>
            <button
              className={tab === 'ai' ? 'on' : ''}
              onClick={() => setTab('ai')}
              title="论文创作时随时提问，不用切模块"
            >
              AI 对话
            </button>
          </div>
          {tab === 'ai' ? (
            <PaperAi
              doc={doc}
              sectionId={sel === 'meta' ? '' : sel}
              cfg={cfg}
              model={paperAiModel}
              onModel={setPaperAiModel}
              onCfg={onCfg}
              onInsert={insertAiText}
              onClose={() => setTab('refs')}
            />
          ) : tab === 'materials' ? (
            <PaperMaterials
              content={current?.content ?? ''}
              sources={sourceViews}
              onOpenSource={(i, quote) => {
                const s = sourceViews[i]
                if (!s) return
                if (!quote && s.docId && typeof s.segIndex === 'number' && onOpenTranslate) onOpenTranslate(s.docId, s.segIndex)
                else setSourceOpen({ ...s, matchQuote: quote })
              }}
              onLocate={(quote, index) => {
                if (current) locateIn(current.id, quote, index)
              }}
            />
          ) : tab === 'refs' ? (
            refsPanel
          ) : (
            checkPanel
          )}
        </aside>
      </div>

      <footer className="pp-document-stats" aria-label="全文统计">
        <span>{doc.sections.length} 节</span>
        <span>正文 {metaTotal} 字</span>
        <span>文献 {doc.refs.length} 条</span>
      </footer>
      {saveError && <div className="pp-note" role="alert" data-status-kind="save" data-state="error">{saveError}</div>}
      {toast && <div className="pp-toast">{toast}</div>}
      {sourceOpen && (
        <div className="pp-modal-mask" onClick={() => setSourceOpen(null)}>
          <div className="pp-modal" role="dialog" aria-modal="true" aria-label="来源片段" onClick={(e) => e.stopPropagation()}>
            <div className="pp-modal-head">
              <span>{sourceOpen.label}</span>
              <button className="pp-tool" onClick={() => setSourceOpen(null)}>关闭</button>
            </div>
            <div className="pp-mat-excerpt">{(() => {
              const quote = sourceOpen.matchQuote?.replace(/\s/g, '')
              if (!quote) return sourceOpen.text
              const matches = linkNumbersToSources(sourceOpen.text, []).filter((n) => n.quote.replace(/\s/g, '') === quote)
              let from = 0
              const parts = matches.flatMap((n) => {
                const prefix = sourceOpen.text.slice(from, n.index)
                from = n.index + n.quote.length
                return [prefix, <mark key={n.index}>{n.quote}</mark>]
              })
              return [...parts, sourceOpen.text.slice(from)]
            })()}</div>
            {sourceOpen.docId && typeof sourceOpen.segIndex === 'number' && onOpenTranslate && (
              <button className="pp-btn" onClick={() => {
                onOpenTranslate(sourceOpen.docId!, sourceOpen.segIndex!)
                setSourceOpen(null)
              }}>回到翻译页核对这一段</button>
            )}
          </div>
        </div>
      )}

      {preview && (
        <div className="pp-pv">
          <div className="pp-pv-bar">
            <span className="pp-pv-title">A4 预览 · 与导出的 PDF 同源</span>
            <div className="pp-pv-scopes">
              {SCOPES.map((s) => (
                <button
                  key={s.key}
                  className={previewScope === s.key ? 'on' : ''}
                  title={s.desc}
                  onClick={() => setPreviewScope(s.key)}
                >
                  {s.label}
                </button>
              ))}
            </div>
            <div className="pp-pv-stats">
              <span>{metaTotal} 字</span>
              <span>
                {doc.sections.filter((s) => s.content.trim()).length}/{doc.sections.length} 节已写
              </span>
              <span className={unresolved.length ? 'bad' : ''}>未解析引用 {unresolved.length}</span>
              <span>{doc.refs.length} 条文献</span>
            </div>
            <button className="pp-pv-refresh" title="按当前正文重新排版" onClick={() => void loadPreview(previewScope)}>
              刷新
            </button>
            <button
              className="pp-pv-refresh"
              title="按当前预览范围导出"
              onClick={() => {
                setScope(previewScope)
                void doExport()
              }}
            >
              导出
            </button>
            <button className="pp-pv-exit" title="退出预览（Esc）" onClick={() => setPreview(false)}>
              退出预览
              <kbd>Esc</kbd>
            </button>
          </div>
          <div className="pp-pv-body">
            <div className="pp-pv-toc">
              <div className="pp-pv-toc-head">目录</div>
              {doc.sections.map((s, i) => (
                <button
                  key={s.id}
                  className={`l${s.level} ${s.content.trim() ? '' : 'empty'}`}
                  onClick={() => {
                    const el = iframeRef.current?.contentWindow?.document.getElementById(`sec-${i}`)
                    el?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                  }}
                >
                  {secLabel(s)}
                </button>
              ))}
            </div>
            <iframe
              ref={iframeRef}
              className="pp-pv-frame"
              title="A4 预览"
              srcDoc={previewHtml || '<body style="background:#0a0a0c"></body>'}
            />
          </div>
        </div>
      )}

      {absOpen && (
        <div className="pp-modal-mask" onClick={() => !absLoading && setAbsOpen(false)}>
          <div className="pp-modal" onClick={(e) => e.stopPropagation()}>
            <div className="pp-modal-head">
              <span>摘要提炼 · 3 版可选</span>
              <button className="pp-x" onClick={() => setAbsOpen(false)}>
                ×
              </button>
            </div>
            {absLoading && <div className="pp-empty">正在读正文，提炼四要素…</div>}
            {absErr && <div className="pp-error">{absErr}</div>}
            {absRes && (
              <>
                <div className="pp-abs-elements">
                  {(
                    [
                      ['question', '研究问题'],
                      ['method', '方法'],
                      ['result', '结果'],
                      ['contribution', '贡献']
                    ] as const
                  ).map(([k, label]) => (
                    <div key={k}>
                      <b>{label}</b>
                      <span>{absRes.elements[k] || '—'}</span>
                    </div>
                  ))}
                </div>
                <div className="pp-abs-grid">
                  {absRes.versions.map((v, i) => (
                    <div className="pp-abs-card" key={i}>
                      <div className="pp-abs-card-head">
                        <span>版本 {i + 1}</span>
                        <span>{chars(v.abstract)} 字</span>
                      </div>
                      <div className="pp-abs-text">{v.abstract}</div>
                      <div className="pp-abs-kw">{v.keywords.join(' · ')}</div>
                      <button className="btn primary sm" onClick={() => applyAbstract(v)}>
                        用这一版
                      </button>
                    </div>
                  ))}
                </div>
              </>
            )}
            <div className="pp-note">摘要只从已写正文提炼，不会补编数据；套用后仍建议按自己的口吻改一遍。</div>
          </div>
        </div>
      )}
      {coverOpen && <PaperSettings doc={doc} onPatch={patch} onClose={() => setCoverOpen(false)} />}
      {glossaryOpen && (
        <GlossaryManager
          libs={libs}
          projectId={doc.projectId}
          title="论文术语库"
          onLibs={(next) => {
            setLibs(next)
            setTerms(next.filter((l) => l.enabled).reduce((n, l) => n + l.entries.length, 0))
          }}
          onClose={() => setGlossaryOpen(false)}
        />
      )}
      </section>
    </div>
  )
}




