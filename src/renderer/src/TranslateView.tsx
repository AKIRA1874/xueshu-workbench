import { Select } from './ui'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AppConfig, GlossaryLib, GlossaryUse, ModelRef, Snippet, TranslateDocMeta, TranslateDocRecord } from './types'
import GlossaryManager from './GlossaryManager'
import GlossaryPanel, { type GlossaryItem, type GlossaryLayer as Layer } from './GlossaryPanel'
import ModuleModelPick from './ModuleModelPick'
import LangSelect from './LangSelect'
import { observeDocumentJobs, type DocumentJobApi } from './documentJobSubscription'
import { normalizeLang } from '../../shared/languages'
import { splitSegments } from '../../shared/segments'
import { mergeSubset, pendingSegmentIndexes } from '../../shared/translationDocument'
import type { TranslationFactIssue, TranslationReview, TranslationReviewState } from '../../shared/types'

/** 只比较可客观核对的标记；提示差异，不替用户判断语义或做单位换算。 */
export function checkTranslationFacts(source: string, translation: string): TranslationFactIssue[] {
  if (!translation.trim()) return []
  const normalize = (s: string): string => s.normalize('NFKC').replace(/−/g, '-').replace(/μ/g, 'µ')
  const citations = /\\cite\w*\*?\{[^}]+\}|\[(?:\s*\d+(?:\s*[-–,;，]\s*\d+)*\s*|@[^\]]+)\]/g
  const numbers = /(?<![\p{L}\p{N}_])[-+]?\d+(?:,\d{3})*(?:\.\d+)?(?:[eE][+-]?\d+)?/gu
  const num = (s: string): string => String(Number(s.replace(/,/g, '')))
  const units: Record<string, string[]> = {
    '%': ['%', 'percent', '百分比'], kg: ['kg', '千克', '公斤'], g: ['g', '克'], mg: ['mg', '毫克'],
    'µg': ['µg', '微克'], km: ['km', '千米', '公里'], cm: ['cm', '厘米'], mm: ['mm', '毫米'],
    m: ['m', '米'], ms: ['ms', '毫秒'], s: ['s', 'seconds', 'second', '秒'],
    min: ['min', 'minutes', 'minute', '分钟'], h: ['h', 'hours', 'hour', '小时'],
    ml: ['mL', 'ml', '毫升'], l: ['L', 'l', '升'], '°C': ['°C', '摄氏度'],
    Hz: ['Hz', '赫兹'], kHz: ['kHz', '千赫兹'], MHz: ['MHz', '兆赫兹'],
    Pa: ['Pa', '帕'], kPa: ['kPa', '千帕'], MPa: ['MPa', '兆帕'],
    V: ['V', '伏'], W: ['W', '瓦'], kW: ['kW', '千瓦'], J: ['J', '焦耳']
  }
  const aliases = Object.entries(units).flatMap(([unit, names]) => names.map((name) => [name, unit]))
  const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = aliases.map(([name]) => name).sort((a, b) => b.length - a.length).map(escape).join('|')
  const quantities = new RegExp(`(${numbers.source})\\s*(${pattern})(?![A-Za-zµ])`, 'gu')
  const tokens = (s: string): { number: string[]; unit: string[]; citation: string[] } => {
    const clean = normalize(s)
    const citation = (clean.match(citations) ?? []).map((v) => v.replace(/\s/g, ''))
    const body = clean.replace(citations, '')
    return {
      number: [...body.matchAll(numbers)].map((m) => num(m[0])),
      unit: [...body.matchAll(quantities)].map((m) => `${num(m[1])} ${aliases.find(([name]) => name === m[2])?.[1]}`),
      citation
    }
  }
  const a = tokens(source)
  const b = tokens(translation)
  const labels = { number: '数字', unit: '数字与单位', citation: '引用标记' }
  return (Object.keys(labels) as TranslationFactIssue['kind'][])
    .filter((kind) => JSON.stringify([...a[kind]].sort()) !== JSON.stringify([...b[kind]].sort()))
    .map((kind) => ({ kind, message: `${labels[kind]}与原文不一致，请核实` }))
}

type Style = 'academic' | 'literal' | 'plain'
/** 只保留两种状态：有译文 = 已译，无 = 未译；术语冲突是派生标记，不落盘 */
type SegState = 'todo' | 'done' | 'conflict'
const STYLE_LABEL: Record<Style, string> = {
  academic: '学术书面',
  literal: '逐句直译',
  plain: '通俗平实'
}

export interface TranslateProps {
  cfg: AppConfig | null
  /** 侧栏点过来的译文 id；空串表示新建 */
  openId: string
  /** 项目素材：出口 2 复用已有译文，入口 2 把段落存成素材 */
  snippets: Snippet[]
  onSaveSnippet: (input: Partial<Snippet>) => Promise<Snippet | null>
  /** 对话框里新增自定义模型后回写最新配置 */
  onCfg?: (cfg: AppConfig) => void
  /** 文档增删改后让侧栏重新取索引 */
  onChanged: () => void
  /** 从论文页「回译文核对」跳过来时要定位的段号 */
  focusSeg?: number
}

function translationReviews(source: string[], out: string[], reviews: TranslationReview[], issues = source.map((text, i) => checkTranslationFacts(text, out[i] ?? ''))): TranslationReview[] {
  return source.map((text, i) => {
    const translation = out[i] ?? ''
    const old = reviews[i]
    const matches = old?.source === text && old?.translation === translation
    return {
      source: text,
      translation,
      state: !translation.trim() ? 'unreviewed' : matches ? old.state : issues[i]?.length ? 'needs-verification' : 'unreviewed'
    }
  })
}

/** Compare the editable view, including derived review flags, rather than treating a render as an edit. */
function documentSnapshot(doc: Partial<TranslateDocRecord>) {
  const text = doc.text ?? '', out = doc.out ?? []
  return {
    name: doc.name ?? '未命名翻译', text, out,
    reviews: translationReviews(splitSegments(text), out, doc.reviews ?? []),
    target: normalizeLang(doc.target ?? '中文'), style: doc.style ?? 'academic',
    glossary: doc.glossary ?? [], glossaryUse: doc.glossaryUse ?? { mode: 'all' as const }, projectId: doc.projectId ?? ''
  }
}

export default function TranslateView({ cfg, openId, snippets, onSaveSnippet, onCfg, onChanged, focusSeg }: TranslateProps): React.JSX.Element {
  const [text, setText] = useState('')
  /**
   * 长文虚拟化：只渲染视口附近 ±600px 的卡片。
   * 段数少时（≤220）直接全量渲染，避免小文档也走计算。
   */
  const outRef = useRef<HTMLDivElement | null>(null)
  /** 流式增量按帧合并，避免多路并发时整页卡片逐 token 重渲染 */
  const outQ = useRef<Map<number, string>>(new Map())
  const outRaf = useRef(0)
  const heightsRef = useRef<number[]>([])
  /** 磁盘上这份稿的版本号：自动保存带回去，迟到的旧请求写不进来 */
  const revRef = useRef<number | undefined>(undefined)
  const persistedSnapshot = useRef<{ id: string; value: ReturnType<typeof documentSnapshot>; document?: TranslateDocRecord } | null>(null)
  const pendingSaves = useRef(new Map<string, Promise<TranslateDocRecord>>())
  const [scrollTop, setScrollTop] = useState(0)
  const [viewH, setViewH] = useState(720)
  const [hVer, setHVer] = useState(0)
  const rafRef = useRef(0)
  const [target, setTarget] = useState(normalizeLang(cfg?.translate.target ?? '中文'))
  const [style, setStyle] = useState<Style>((cfg?.translate.style as Style) ?? 'academic')
  const [glossary, setGlossary] = useState<GlossaryItem[]>([])
  const [showGloss, setShowGloss] = useState(false)
  const [glossMgr, setGlossMgr] = useState(false)
  /** 术语库：库列表 + 本文的启用方式（全部/指定/不用） */
  const [libs, setLibs] = useState<GlossaryLib[]>([])
  const [docUse, setDocUse] = useState<GlossaryUse>({ mode: 'all' })
  const [segs, setSegs] = useState<string[]>([])
  const [out, setOut] = useState<string[]>([])
  const [reviews, setReviews] = useState<TranslationReview[]>([])
  const sourceSegments = useMemo(() => splitSegments(text), [text])
  const factIssues = useMemo(() => sourceSegments.map((src, i) => checkTranslationFacts(src, out[i] ?? '')), [sourceSegments, out])
  const currentReviews = useMemo(() => translationReviews(sourceSegments, out, reviews, factIssues), [sourceSegments, out, reviews, factIssues])
  const markReview = (i: number, state: TranslationReviewState): void => {
    setReviews(currentReviews.map((review, index) => index === i ? { ...review, state } : review))
  }
  /** 段数超过 220 才开虚拟滚动：小文档全量渲染最省事 */
  const virtual = segs.length > 220
  const [sel, setSel] = useState<Record<number, boolean>>({})
  /** 悬停高亮：原文与译文在同一张卡里联动，取代原来的段号 */
  const [hoverSeg, setHoverSeg] = useState(-1)
  /** 段级过滤：只看未译 / 只看术语冲突（v9 §5 第 6 条），默认不过滤 */
  const [segFilter, setSegFilter] = useState<'all' | 'todo' | 'conflict' | 'needs-verification'>('all')
  /** 「下一条」游标：-1 = 还没开始跳 */
  const [jumpAt, setJumpAt] = useState(-1)
  const [trView, setTrView] = useState<'read' | 'compare' | 'proof'>('read')
  const readMode = trView === 'read'
  const setReadMode = useCallback((v: boolean) => setTrView(v ? 'read' : 'proof'), [])
  /** 本模块临时指定的模型；空 = 跟随设置里的「翻译」默认 */
  const [trModel, setTrModel] = useState<ModelRef | null>(null)

  // 阅读模式按 Esc 退出：之前进去只能刷新才能出来
  useEffect(() => {
    if (!readMode) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setReadMode(false)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [readMode])
  /** 参考素材：把已定稿译文塞进 prompt，少翻一遍、口径也对齐 */
  const [showRefs, setShowRefs] = useState(false)
  const [refIds, setRefIds] = useState<Record<string, boolean>>({})
  /** 项目术语：三层里的最高层，存在 data/glossary-projects.json */
  const [projGloss, setProjGloss] = useState<GlossaryItem[]>([])
  const [glossTab, setGlossTab] = useState<Layer>('doc')

  /** 全局术语库：长期用词习惯，跟文档无关，不再往文档里塞 */
  const [globalGloss, setGlobalGloss] = useState<GlossaryItem[]>([])
  const [running, setRunning] = useState(false)
  const [polishing, setPolishing] = useState(false)
  const [polishProgress, setPolishProgress] = useState({ done: 0, total: 0 })
  /** 停止/撤销：全量翻译与润色各留一份上一版，取消后能恢复 */
  const [undoSnap, setUndoSnap] = useState<{ out: string[]; label: string } | null>(null)
  const polishStopRef = useRef(false)
  const [progress, setProgress] = useState({ done: 0, total: 0 })
  /** 重试两次仍没译出来的段：标红提示，不往译文里写占位句 */
  const [failed, setFailed] = useState<Record<number, boolean>>({})
  const [error, setError] = useState('')
  const [lastRun, setLastRun] = useState<{ count: number; ms: number } | null>(null)
  const [srcName, setSrcName] = useState('')
  const [conc, setConc] = useState(4)
  const [ocrTask, setOcrTask] = useState<{ path: string; name: string; kind: 'pdf' | 'image'; pages?: number } | null>(null)
  const [ocrRunning, setOcrRunning] = useState(false)
  const [ocrProgress, setOcrProgress] = useState({ page: 0, total: 0 })
  const [dropping, setDropping] = useState(false)
  const [pop, setPop] = useState<{ x: number; y: number; text: string; result: string; loading: boolean } | null>(
    null
  )
  const [docs, setDocs] = useState<TranslateDocMeta[]>([])
  const [docId, setDocId] = useState('')
  const [docName, setDocName] = useState('未命名翻译')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [auxiliaryOpen, setAuxiliaryOpen] = useState(false)
  const [inputStarted, setInputStarted] = useState(false)
  const isEmpty = !text.trim() && !out.some((value) => value.trim()) && !ocrTask && !inputStarted
  const [search, setSearch] = useState('')
  const [projectId, setProjectId] = useState('')
  const [exportOpen, setExportOpen] = useState(false)
  const [editing, setEditing] = useState(-1)
  const [copied, setCopied] = useState('')
  const taRef = useRef<HTMLTextAreaElement>(null)
  const loadedRef = useRef(false)
  /** 切走/关掉前落盘要用的最新值：state 在清理函数里是旧的，必须走 ref */
  const docIdRef = useRef('')
  const flushRef = useRef<{
    name: string
    text: string
    out: string[]
    reviews: TranslationReview[]
    target: string
    style: 'academic' | 'literal' | 'plain'
    glossary: { src: string; dst: string }[]
    use: { mode: 'off' | 'all' | 'selected'; libIds?: string[] }
    projectId: string
  } | null>(null)
  docIdRef.current = docId
  flushRef.current = { name: docName, text, out, reviews: currentReviews, target, style, glossary, use: docUse, projectId }

  /**
   * 把 outQ 里还没合并进 state 的流式尾巴并进译文数组，并同步进 state。
   * 导出/停止/落盘前先调一次，否则最后几十毫秒的字会漏在导出文件外。
   */
  const commitOut = useCallback((): string[] => {
    const merged = [...out]
    if (!outQ.current.size) return merged
    for (const [i, add] of outQ.current) merged[i] = (merged[i] ?? '') + add
    outQ.current.clear()
    setOut(merged)
    return merged
  }, [out])

  const saveDocument = (input: Parameters<typeof window.api.saveDoc>[0]): ReturnType<typeof window.api.saveDoc> => {
    const value = documentSnapshot(input)
    const baseline = persistedSnapshot.current
    if (input.id && baseline?.id === input.id && baseline.document && JSON.stringify(baseline.value) === JSON.stringify(value)) {
      return Promise.resolve(baseline.document)
    }
    // Unmount may flush while the debounce IPC is still pending. Share that
    // exact write instead of sending it twice with the same expected revision.
    const key = JSON.stringify([input.id, input.rev, value])
    const pending = pendingSaves.current.get(key)
    if (pending) return pending
    const epoch = viewEpoch.current
    const promise = (async () => {
      try {
        const saved = await window.api.saveDoc(input)
        if (viewEpoch.current === epoch) {
          persistedSnapshot.current = { id: saved.id, value, document: saved }
        }
        return saved
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        setError(/REV_CONFLICT|版本冲突/.test(message)
          ? '保存冲突：磁盘上已有更新的译稿，本次未覆盖。请保留当前内容并重新打开核对。'
          : `保存失败：${message}`)
        throw err
      } finally {
        pendingSaves.current.delete(key)
      }
    })()
    pendingSaves.current.set(key, promise)
    return promise
  }

  /** 立即落盘一版（页码以 merged 为准），返回是否写成功 */
  const flushSave = async (merged: string[]): Promise<boolean> => {
    const f = flushRef.current
    const id = docIdRef.current
    if (!f || !id) return false
    const saved = await saveDocument({
      id,
      name: f.name,
      text: f.text,
      out: merged,
      reviews: f.reviews,
      target: f.target,
      style: f.style,
      glossary: f.glossary,
      glossaryUse: f.use,
      projectId: f.projectId,
      rev: revRef.current
    })
    revRef.current = saved.rev
    return true
  }

  const refreshDocs = async (): Promise<void> => {
    setDocs(await window.api.listDocs())
  }

  /** 直接执行翻译前先落一个明确的目标文稿 ID，避免把无归属 Job 按名称猜回去。 */
  const ensureDocumentId = async (outSnapshot: string[] = out): Promise<string> => {
    const currentId = docIdRef.current
    if (currentId) {
      try { await flushSave(outSnapshot); return currentId } catch { return '' }
    }
    const f = flushRef.current
    if (!f) return ''
    try {
      const saved = await saveDocument({
        name: f.name,
        text: f.text,
        out: outSnapshot,
        reviews: f.reviews,
        target: f.target,
        style: f.style,
        glossary: f.glossary,
        glossaryUse: f.use,
        projectId: f.projectId
      })
      revRef.current = saved.rev
      docIdRef.current = saved.id
      setDocId(saved.id)
      void refreshDocs().catch(() => undefined)
      onChanged()
      return saved.id
    } catch (error) {
      setError(`无法保存翻译目标文稿：${error instanceof Error ? error.message : String(error)}`)
      return ''
    }
  }

  useEffect(() => {
    void window.api.getGlossary().then((list) => setGlobalGloss(Array.isArray(list) ? list : []))
    void window.api.glossaryLibs(projectId).then((list) => setLibs(Array.isArray(list) ? list : []))
    void window.api.getTranslateConcurrency().then((n) => setConc(typeof n === 'number' ? n : 4))
  }, [projectId])


  // 侧栏点哪条就打开哪条；openId 为空表示新建
  useEffect(() => {
    void (async () => {
      heightsRef.current = []
      if (outRef.current) outRef.current.scrollTop = 0
      if (openId) await openDoc(openId)
      else newDoc()
      loadedRef.current = true
    })()
    // Navigation detaches subscriptions; main persists and finishes the task.
    return () => {
      viewEpoch.current += 1
      // 最后 800ms 内的改动还没到自动保存时间：这里补一次，切模块不丢字
      // 还要把 outQ 里没合并的尾巴并进来（最多一帧的增量，不能靠防抖等）
      const f = flushRef.current
      const id = docIdRef.current
      const merged = f ? [...f.out] : []
      for (const [i, add] of outQ.current) merged[i] = (merged[i] ?? '') + add
      outQ.current.clear()
      if (!backgroundActive.current && loadedRef.current && id && f && (f.text.trim() || merged.some((t) => t && t.trim()))) {
        void saveDocument({
          id,
          name: f.name,
          text: f.text,
          out: merged,
          reviews: f.reviews,
          target: f.target,
          style: f.style,
          glossary: f.glossary,
          glossaryUse: f.use,
          projectId: f.projectId,
          rev: revRef.current
        }).catch(() => undefined)
      }
      jobRef.current = ''
      backgroundActive.current = false
      backgroundOutput.current = null
      outQ.current.clear()
      doneSegRef.current.clear()
      if (outRaf.current) cancelAnimationFrame(outRaf.current)
      outRaf.current = 0
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openId])

  // 文档改了就自动落盘：切模块、切文档都不再丢内容
  useEffect(() => {
    if (!loadedRef.current) return
    if (!text.trim() && !out.length) return
    const timer = setTimeout(() => {
      if (backgroundActive.current) return
      const f = flushRef.current
      if (!f) return
      const id = docIdRef.current
      void (async () => {
        const saved = await saveDocument({
          id,
          name: f.name,
          text: f.text,
          out: f.out,
          reviews: f.reviews,
          target: f.target,
          style: f.style,
          glossary: f.glossary,
          glossaryUse: f.use,
          projectId: f.projectId,
          rev: revRef.current
        })
        revRef.current = saved.rev
        if (!id) { docIdRef.current = saved.id; setDocId(saved.id) }
        await refreshDocs()
        onChanged()
      })().catch(() => undefined)
    }, 800)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, out, target, style, glossary, docUse, projectId, docName, currentReviews, running])

  const openDoc = async (id: string): Promise<void> => {
    const doc = await window.api.openDoc(id)
    if (!doc) return
    revRef.current = doc.rev
    persistedSnapshot.current = { id: doc.id, value: documentSnapshot(doc), document: doc }
    setRunning(false)
    setDocId(doc.id)
    setInputStarted(false)
    setAuxiliaryOpen(false)
    setDocName(doc.name)
    setText(doc.text)
    setOut(doc.out)
    setReviews(doc.reviews ?? [])
    setSel({})
    // 分段规则与导入时共用一份，保证「导入切 22 段、打开还是 22 段」
    setSegs(doc.out.length ? splitSegments(doc.text) : [])
    setTarget(normalizeLang(doc.target))
    setStyle(doc.style)
    setGlossary(doc.glossary)
    setDocUse(doc.glossaryUse ?? { mode: 'all' })
    setProjectId(doc.projectId)
    setSrcName('')
    setError('')
    setTrView('read')
    loadedRef.current = true
  }

  const newDoc = (pid = ''): void => {
    revRef.current = undefined
    persistedSnapshot.current = null
    setRunning(false)
    setDocId('')
    setInputStarted(false)
    setAuxiliaryOpen(false)
    setDocName('未命名翻译')
    setText('')
    setOut([])
    setReviews([])
    setSel({})
    setSegs([])
    setSrcName('')
    setError('')
    setLastRun(null)
    setProjectId(pid)
    setOcrTask(null)
    setDocUse({ mode: 'all' })
    setTrView('read')
    loadedRef.current = true
  }

  useEffect(() => {
    let alive = true
    void window.api.getProjectGlossary(projectId).then((list) => {
      if (alive) setProjGloss(Array.isArray(list) ? list : [])
    })
    return () => {
      alive = false
    }
  }, [projectId])

  /** 当前翻译任务 id：别的任务（或上一轮）的事件不要混进来 */
  const jobRef = useRef('')
  const backgroundActive = useRef(false)
  const backgroundOutput = useRef<{ jobId: string; segments: string[] } | null>(null)
  const viewEpoch = useRef(0)
  useEffect(() => {
    const api = window.api as typeof window.api & Partial<DocumentJobApi>
    if (!docId || !api.documentJobs || !api.onDocumentJob) return
    return observeDocumentJobs(api as DocumentJobApi, { type: 'doc', id: docId }, (job, replay) => {
      if (docIdRef.current !== job.id) return
      jobRef.current = job.jobId
      backgroundActive.current = job.status === 'running'
      setRunning(backgroundActive.current)
      if (job.error) setError(job.error)
      if (replay && job.status === 'done' && job.savedRev !== undefined && (revRef.current ?? 0) > job.savedRev) return
      if (job.status === 'done' && job.savedRev !== undefined) {
        revRef.current = Math.max(revRef.current ?? 0, job.savedRev)
        const baseline = persistedSnapshot.current
        if (baseline?.id === job.id && job.segments) {
          // Main already committed these segments. Advance only their baseline;
          // local name/source/settings/review edits must remain dirty.
          const value = { ...baseline.value, out: job.segments,
            reviews: translationReviews(splitSegments(baseline.value.text), job.segments, baseline.value.reviews) }
          persistedSnapshot.current = { id: job.id, value,
            document: baseline.document ? { ...baseline.document, out: job.segments, rev: job.savedRev } : undefined }
        }
      }
      if (job.sourceText && job.sourceText.trim() !== flushRef.current?.text.trim()) return
      if (job.segments) {
        const previous = backgroundOutput.current?.jobId === job.jobId ? backgroundOutput.current.segments : job.baselineSegments
        const current = flushRef.current?.out ?? []
        const matches = (segments: string[] | undefined): boolean => Boolean(segments) && JSON.stringify(current) === JSON.stringify(segments)
        if (!matches(previous) && !matches(job.segments)) {
          setError('译文已有编辑，后台结果保留在任务快照，未覆盖当前内容。')
          return
        }
        // Failed/cancelled recovery is visible in the snapshot, not an implicit document save.
        const segments = job.status === 'running' || job.status === 'done' ? job.segments : job.baselineSegments ?? current
        backgroundOutput.current = { jobId: job.jobId, segments }
        if (job.savedRev !== undefined) revRef.current = Math.max(revRef.current ?? 0, job.savedRev)
        outQ.current.clear()
        if (flushRef.current) flushRef.current.out = segments
        setOut(segments)
        const source = splitSegments(job.sourceText ?? flushRef.current?.text ?? '')
        setSegs(source)
        setProgress({ done: segments.filter((segment) => segment?.trim()).length, total: source.length })
      }
    }, (error) => setError(`后台任务恢复失败：${String(error)}`))
  }, [docId])
  /** 已经定稿的段：迟到的增量必须丢掉，否则会把定稿文本又追加一遍 */
  const doneSegRef = useRef<Set<number>>(new Set())
  /** 每一段当前尝试的 seq：比它小的增量是上一轮/上一次尝试的残留，直接丢 */
  const segSeqRef = useRef<Map<number, number>>(new Map())

  useEffect(() => {
    const mine = (payload: { jobId?: string }): boolean =>
      !(window.api as typeof window.api & Partial<DocumentJobApi>).documentJobs && Boolean(jobRef.current) && payload.jobId === jobRef.current
    const offDelta = window.api.onTranslateDelta(
      (payload: { index: number; text: string; seq?: number; jobId?: string }) => {
        if (!mine(payload)) return
        if (doneSegRef.current.has(payload.index)) return
        const seq = Number(payload.seq ?? 0)
        const cur = segSeqRef.current.get(payload.index) ?? 0
        if (seq > 0) {
          if (seq < cur) return
          if (seq > cur) {
            // 这一段进入了新的一次尝试：上一次没走完的增量作废，别拼到新译文后面
            segSeqRef.current.set(payload.index, seq)
            outQ.current.delete(payload.index)
          }
        }
        // 每帧合并一次：并发 3 路时每秒上百个 delta，逐个 setState 会让整页卡片发抖
        outQ.current.set(payload.index, (outQ.current.get(payload.index) ?? '') + payload.text)
        if (outRaf.current) return
        outRaf.current = requestAnimationFrame(() => {
          outRaf.current = 0
          const batch = outQ.current
          outQ.current = new Map()
          if (!batch.size) return
          setOut((prev) => {
            const next = [...prev]
            for (const [i, add] of batch) {
              // 定稿后到达的旧增量不再拼接
              if (i < next.length && !doneSegRef.current.has(i)) next[i] = (next[i] ?? '') + add
            }
            return next
          })
        })
      }
    )
    const offSeg = window.api.onTranslateSegment(
      (payload: { index: number; text: string; seq?: number; jobId?: string }) => {
        if (!mine(payload)) return
        const seq = Number(payload.seq ?? 0)
        if (seq > 0) {
          const cur = segSeqRef.current.get(payload.index) ?? 0
          if (seq < cur) return
          segSeqRef.current.set(payload.index, seq)
        }
        // 定稿 = 唯一事实：清掉这段的待合并增量，并把它标记为已定稿
        doneSegRef.current.add(payload.index)
        outQ.current.delete(payload.index)
        setFailed((prev) => (prev[payload.index] ? { ...prev, [payload.index]: false } : prev))
        setOut((prev) => {
          const next = [...prev]
          next[payload.index] = payload.text
          return next
        })
      }
    )
    const offPrg = window.api.onTranslateProgress((payload: { done: number; total: number; jobId?: string }) => {
      if (!mine(payload)) return
      setProgress(payload)
    })
    const offFail = window.api.onTranslateFail((payload: { index: number; jobId?: string }) => {
      if (!mine(payload)) return
      doneSegRef.current.add(payload.index)
      outQ.current.delete(payload.index)
      setFailed((prev) => ({ ...prev, [payload.index]: true }))
    })
    return () => {
      offDelta()
      offSeg()
      offPrg()
      offFail()
      if (outRaf.current) {
        cancelAnimationFrame(outRaf.current)
        outRaf.current = 0
      }
      outQ.current.clear()
    }
  }, [])

  /** 从论文页跳过来：滚到对应段落并闪一下 */
  useEffect(() => {
    if (focusSeg === undefined || !segs.length) return
    const el = document.querySelector(`[data-seg="${focusSeg}"]`)
    if (!el) return
    el.scrollIntoView({ block: 'center', behavior: 'smooth' })
    el.classList.add('focus-flash')
    const t = window.setTimeout(() => el.classList.remove('focus-flash'), 2200)
    return () => window.clearTimeout(t)
  }, [focusSeg, segs.length, openId])

  const stats = useMemo(() => {
    const chars = text.replace(/\s/g, '').length
    return { chars, paras: splitSegments(text).length }
  }, [text])

  // ---------- 虚拟滚动的窗口计算 ----------
  useEffect(() => {
    const el = outRef.current
    if (!el) return
    setViewH(el.clientHeight || 720)
    const ro = new ResizeObserver(() => setViewH(el.clientHeight || 720))
    ro.observe(el)
    return () => ro.disconnect()
  }, [segs.length])

  const onScrollOut = useCallback((): void => {
    if (rafRef.current) return
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0
      setScrollTop(outRef.current?.scrollTop ?? 0)
    })
  }, [])

  const measure = useCallback(
    (i: number) =>
      (el: HTMLDivElement | null): void => {
        if (!el) return
        const h = el.offsetHeight
        if (h <= 0) return
        if (Math.abs((heightsRef.current[i] ?? 0) - h) > 2) {
          heightsRef.current[i] = h
          if (!rafRef.current) {
            rafRef.current = requestAnimationFrame(() => {
              rafRef.current = 0
              setHVer((v) => v + 1)
            })
          }
        }
      },
    []
  )

  const offsets = useMemo(() => {
    const arr = new Array<number>(segs.length + 1)
    arr[0] = 0
    for (let i = 0; i < segs.length; i++) arr[i + 1] = arr[i] + (heightsRef.current[i] ?? 140)
    return arr
    // hVer 变化说明有卡片量到了新高度，需要重算偏移
  }, [segs.length, hVer])

  const totalH = offsets[segs.length] ?? 0
  const range = useMemo(() => {
    if (!virtual) return [0, segs.length] as const
    const top = Math.max(0, scrollTop - 600)
    const bottom = scrollTop + viewH + 600
    let start = 0
    while (start < segs.length && offsets[start + 1] < top) start++
    let end = start
    while (end < segs.length && offsets[end] < bottom) end++
    return [start, Math.min(segs.length, end + 1)] as const
  }, [virtual, scrollTop, viewH, offsets, segs.length])
  const rangeStart = range[0]
  const rangeEnd = range[1]
  const topPad = virtual ? offsets[rangeStart] ?? 0 : 0
  const bottomPad = virtual ? Math.max(0, totalH - (offsets[rangeEnd] ?? 0)) : 0

  const translate = async (): Promise<void> => {
    const epoch = viewEpoch.current
    const body = text.trim()
    if (!body) return
    const parts = splitSegments(body)
    const beforeOut = [...out]
    setSegs(parts)
    heightsRef.current = []
    // 重跑翻译时保留已有译文：只清空「原文变了」的那些段，避免手一抖把整篇译稿抹掉
    const kept = parts.map((p, i) => (out[i] && segs[i] === p ? out[i] : ''))
    setOut(kept)
    setUndoSnap({ out: beforeOut, label: '翻译' })
    setSel({})
    setError('')
    doneSegRef.current.clear()
    outQ.current.clear()
    // C-07：只补缺，已完成段绝不重译
    const missing = pendingSegmentIndexes(parts, out, segs)
    if (!missing.length) {
      setProgress({ done: parts.length, total: parts.length })
      setTrView('read')
      setError('每一段都已有译文；要改某一段就切到校对模式单独重译。')
      return
    }
    const targetDocId = await ensureDocumentId(kept)
    if (viewEpoch.current !== epoch) return
    if (!targetDocId) {
      setError('无法保存翻译目标文稿，未启动任务。')
      return
    }
    setProgress({ done: parts.length - missing.length, total: parts.length })
    setRunning(true)
    setLastRun(null)
    const started = Date.now()
    const jobId = `tr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
    jobRef.current = jobId
    // C-07：有已完成段就只补缺，已完成段绝不重译；首次全译才走流式 translateRun
    const res =
      missing.length < parts.length
        ? await window.api.translateSubset({
            texts: missing.map((i) => parts[i]),
            sourceText: body,
            outputIndexes: missing,
            docId: targetDocId,
            target,
            style,
            glossary: effTerms.terms,
            refs: refTexts,
            jobId,
            model: trModel
          })
        : await window.api.translateRun({ text: body, target, style, glossary: effTerms.terms, refs: refTexts, jobId, docId: targetDocId, model: trModel })
    if (viewEpoch.current !== epoch || docIdRef.current !== targetDocId || jobRef.current !== jobId) return
    setRunning(false)
    if (res.ok) setLastRun({ count: missing.length, ms: Date.now() - started })
    if (res.ok && docName === '未命名翻译') {
      const raw = (srcName || body).replace(/[\\/:*?"<>|\n\r]/g, ' ').replace(/\s+/g, ' ').trim()
      const seed = raw.length > 22 ? raw.slice(0, 22).replace(/\s+\S*$/, '') : raw
      if (seed) setDocName(seed)
    }
    if (!res.ok) {
      setError(res.error || '翻译失败')
      return
    }
    if (Array.isArray(res.segments) && res.segments.length && !(window.api as typeof window.api & Partial<DocumentJobApi>).documentJobs) {
      let doneCount = 0
      if (missing.length < parts.length) {
        const merged = mergeSubset(parts, kept, missing, res.segments)
        setOut(merged)
        doneCount = merged.filter((t) => t.trim()).length
      } else {
        setOut(res.segments)
        doneCount = res.segments.filter((t) => t.trim()).length
      }
      setProgress({ done: doneCount, total: parts.length })
      setTrView('read')
    }
  }

  /** 二次润色：并发 2 段，逐段替换；失败保留原译并计数 */
  const polishAll = async (): Promise<void> => {
    if (polishing || running) return
    const idxs = out.map((t, i) => (t.trim() ? i : -1)).filter((i) => i >= 0)
    if (!idxs.length) {
      setError('还没有译文可以润色，先翻一遍')
      return
    }
    setPolishing(true)
    polishStopRef.current = false
    setError('')
    setPolishProgress({ done: 0, total: idxs.length })
    const next = [...out]
    const before = [...out]
    setUndoSnap({ out: before, label: '润色' })
    const started = Date.now()
    let cursor = 0
    let done = 0
    let failed = 0
    const worker = async (): Promise<void> => {
      while (cursor < idxs.length && !polishStopRef.current) {
        const i = idxs[cursor++]
        try {
          const r = await window.api.polishText({ text: next[i], target, style, glossary: effTerms.terms })
          if (r.ok && r.text.trim()) {
            next[i] = r.text.trim()
            setOut([...next])
          } else failed += 1
        } catch {
          failed += 1
        }
        done += 1
        setPolishProgress({ done, total: idxs.length })
      }
    }
    await Promise.all(Array.from({ length: Math.min(2, idxs.length) }, () => worker()))
    setOut([...next])
    setPolishing(false)
    setLastRun({ count: done, ms: Date.now() - started })
    if (polishStopRef.current) setError(`润色已停止，已完成 ${done}/${idxs.length} 段；可点「撤销」回到润色前`)
    else if (failed) setError(`润色完成 ${idxs.length - failed}/${idxs.length} 段，${failed} 段保留原译`)
  }

  /** 撤销最近一次翻译/润色；只回退译文，不动原文 */
  const undoLast = (): void => {
    if (!undoSnap) return
    setOut(undoSnap.out)
    setUndoSnap(null)
    setError(`已撤销${undoSnap.label}，恢复到上一版`)
  }

  const applyImport = (got: {
    name: string
    text: string
    pages?: number
    warn?: string
    needsOcr?: boolean
    path?: string
    error?: string
  }): void => {
    setSegs([])
    setOut([])
    setLastRun(null)
    if (got.error) {
      setError(`导入失败：${got.error}`)
      return
    }
    if (got.needsOcr && got.path) {
      setText('')
      setSrcName(got.pages ? `${got.name} · ${got.pages} 页` : got.name)
      setError('')
      setOcrTask({
        path: got.path,
        name: got.name,
        kind: got.name.toLowerCase().endsWith('.pdf') ? 'pdf' : 'image',
        pages: got.pages
      })
      return
    }
    setOcrTask(null)
    setText(got.text)
    setSrcName(got.pages ? `${got.name} · ${got.pages} 页` : got.name)
    setError(got.warn || '')
  }

  const importFile = async (): Promise<void> => {
    const got = await window.api.importText()
    if (!got) return
    applyImport(got)
  }

  const importByPath = async (path: string): Promise<void> => {
    if (!path) return
    const got = await window.api.importTextPath(path)
    if (got) applyImport(got)
  }

  const onDrop = (e: React.DragEvent<HTMLDivElement>): void => {
    e.preventDefault()
    setDropping(false)
    const file = e.dataTransfer?.files?.[0]
    if (!file) return
    const path = window.api.pathForFile(file)
    if (!path) {
      setError('拖进来的文件读不到路径，请用「导入」按钮选择')
      return
    }
    void importByPath(path)
  }

  const runOcr = async (): Promise<void> => {
    if (!ocrTask || ocrRunning) return
    const task = ocrTask
    setOcrRunning(true)
    setError('')
    setOcrProgress({ page: 0, total: task.pages ?? 0 })
    try {
      if (task.kind === 'pdf') {
        const mod = await import('./ocrPdf')
        const res = await mod.ocrPdfByPages(task.path, (p) => setOcrProgress(p))
        if (res.ok) {
          setText(res.text)
          setSrcName(`${task.name}${res.pages ? ` · ${res.pages} 页` : ''} · OCR`)
          setError(res.error || '')
        } else {
          setError(res.error || '识别失败')
        }
      } else {
        const res = await window.api.ocrFile(task.path)
        if (res.ok) {
          setText(res.text)
          setSrcName(`${task.name} · OCR`)
        } else {
          setError(res.error || '识别失败')
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
    setOcrRunning(false)
    setOcrTask(null)
    setOcrProgress({ page: 0, total: 0 })
  }

  const exportAs = async (kind: 'mono' | 'dual' | 'txt' | 'mono-docx' | 'dual-docx'): Promise<void> => {
    if (!segs.length) return
    setExportOpen(false)
    // 导出前 flush：把 outQ 尾巴并进 state 并立刻落盘，导出用的也是合并后的译文
    const live = commitOut()
    await flushSave(live).catch(() => false)
    const base = (docName !== '未命名翻译' ? docName : srcName ? srcName.replace(/\.[^.]+$/, '') : '译文').replace(
      /[\\/:*?"<>|]/g,
      ''
    )
    if (kind === 'mono-docx' || kind === 'dual-docx') {
      const mode = kind === 'dual-docx' ? 'dual' : 'mono'
      const result = await window.api.translateExport({ format: 'docx', mode, segments: segs, out: live, name: `${base}-${mode === 'dual' ? '双语-' : ''}${target}.docx` })
      if (!result.ok) setError('DOCX 导出失败，请重试')
      return
    }
    if (kind === 'txt') {
      const body = live.map((t) => t || '').join('\n\n')
      await window.api.translateExport({ markdown: body, name: `${base}-${target}.txt` })
      return
    }
    if (kind === 'mono') {
      const head = `# ${base}\n\n> 目标语言：${target} · 风格：${STYLE_LABEL[style]}\n`
      const body = live.map((t) => `\n${t || ''}\n`).join('')
      await window.api.translateExport({ markdown: head + body, name: `${base}-${target}.md` })
      return
    }
    const head = `# 双语对照\n\n> 目标语言：${target} · 风格：${STYLE_LABEL[style]}${
      srcName ? ` · 原文：${srcName}` : ''
    }\n`
    const body = segs
      .map((src, i) => `\n## ${i + 1}\n\n${src}\n\n${live[i] || ''}\n`)
      .join('')
    await window.api.translateExport({
      markdown: head + body,
      name: `${base}-双语-${target}.md`
    })
  }

  const onSelect = (e: React.MouseEvent<HTMLTextAreaElement>): void => {
    const el = e.currentTarget
    const sel = (el.value ?? '').slice(el.selectionStart, el.selectionEnd).trim()
    if (sel.length < 2) {
      setPop(null)
      return
    }
    setPop({ x: e.clientX, y: e.clientY, text: sel, result: '', loading: false })
  }

  const runQuick = async (): Promise<void> => {
    if (!pop) return
    setPop({ ...pop, loading: true })
    const res = await window.api.translateOne({ text: pop.text, target, model: trModel })
    setPop({ ...pop, loading: false, result: res.ok ? res.text : `失败：${res.error}` })
  }

  /** 按层保存：全局 / 项目 / 文档各存各的，互不覆盖 */
  const saveLayer = async (layer: Layer, next: GlossaryItem[]): Promise<void> => {
    if (layer === 'global') {
      const saved = await window.api.saveGlossary(next)
      if (Array.isArray(saved)) setGlobalGloss(saved)
    } else if (layer === 'project') {
      const saved = await window.api.saveProjectGlossary({ projectId, items: next })
      if (Array.isArray(saved)) setProjGloss(saved)
    } else {
      setGlossary(next)
    }
  }

  /** 改完一段就落到文档里，800ms 后自动落盘 */
  const commitSeg = (index: number, value: string): void => {
    setOut((prev) => {
      const next = prev.slice()
      next[index] = value
      return next
    })
    setEditing(-1)
  }

  const copyText = async (text: string, tag: string): Promise<void> => {
    if (!text.trim()) return
    try {
      await navigator.clipboard.writeText(text)
      setCopied(tag)
      setTimeout(() => setCopied(''), 1400)
    } catch {
      // 打包后是 file:// 环境，剪贴板 API 可能被拒，退回临时文本框
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(ta)
      if (ok) {
        setCopied(tag)
        setTimeout(() => setCopied(''), 1400)
      } else {
        setError('剪贴板不可用，请手动选中复制')
      }
    }
  }

  /** 术语合并：文档 > 启用/勾选的术语库 > 全局 > 项目；同一 src 不同 dst 视为冲突 */
  const effTerms = useMemo(() => {
    type Row = { key: string; src: string; dst: string; hits: { layer: string; dst: string }[] }
    const map = new Map<string, Row>()
    const push = (list: GlossaryItem[], layer: string): void => {
      for (const g of list) {
        const src = String(g.src ?? '').trim()
        const dst = String(g.dst ?? '').trim()
        if (!src || !dst) continue
        const key = src.toLowerCase()
        const old = map.get(key)
        if (old) {
          old.hits.push({ layer, dst })
          // 后写入的是更高层，生效译法跟着覆盖
          old.dst = dst
        } else map.set(key, { key, src, dst, hits: [{ layer, dst }] })
      }
    }
    // 先低后高，后写入者覆盖
    push(glossary, 'doc')
    if (docUse.mode !== 'off') {
      push(globalGloss, 'global')
      const pickedIds = new Set(docUse.libIds ?? [])
      const usable = libs.filter(
        (l) => l.source === 'imported' && l.enabled && (docUse.mode !== 'selected' || pickedIds.has(l.id))
      )
      // 列表里靠前的库优先：反序 push，最后写入的才是第一个
      for (const lib of [...usable].reverse()) push(lib.entries, lib.name)
      push(projGloss, 'project')
    }
    const rows = [...map.values()]
    const conflicts = rows.filter((r) => new Set(r.hits.map((h) => h.dst)).size > 1)
    return { rows, conflicts, terms: rows.map((r) => ({ src: r.src, dst: r.dst })) }
  }, [glossary, globalGloss, projGloss, libs, docUse])

  const termIssues = useMemo(() => {
    const terms = effTerms.terms
    if (!terms.length) return []
    return segs.map((src, i) => {
      const dst = out[i] ?? ''
      if (!dst) return [] as string[]
      const lowSrc = src.toLowerCase()
      const lowDst = dst.toLowerCase()
      return terms
        .filter((t) => lowSrc.includes(t.src.toLowerCase()) && !lowDst.includes(t.dst.toLowerCase()))
        .map((t) => t.dst)
    })
  }, [effTerms, segs, out])

  const hasIssue = (i: number): boolean => (termIssues[i]?.length ?? 0) > 0
  // 状态是派生的：有译文 = 已译；术语没统一 = 冲突。不再单独存一份。
  const segState = (i: number): SegState => (hasIssue(i) ? 'conflict' : out[i]?.trim() ? 'done' : 'todo')

  /** 可当参考的素材：本项目的译文类素材，带原文或译文片段即可 */
  const refPool = useMemo(
    () => snippets.filter((s) => s.kind === 'translation' && s.text.trim()),
    [snippets]
  )
  const refTexts = useMemo(
    () =>
      refPool
        .filter((s) => refIds[s.id])
        .slice(0, 3)
        .map((s) => (s.original ? `${s.original}\n→ ${s.text}` : s.text)),
    [refPool, refIds]
  )

  const counts = useMemo(() => {
    let done = 0
    let conflict = 0
    let todo = 0
    let reviewed = 0
    let needsVerification = 0
    for (let i = 0; i < segs.length; i += 1) {
      const translated = Boolean(out[i]?.trim())
      if (translated) done += 1
      else todo += 1
      if (termIssues[i]?.length) conflict += 1
      if (currentReviews[i]?.state === 'reviewed') reviewed += 1
      if (currentReviews[i]?.state === 'needs-verification') needsVerification += 1
    }
    return { done, conflict, todo, reviewed, needsVerification, total: segs.length }
  }, [segs, out, termIssues, currentReviews])

  const selectedIdx = Object.keys(sel)
    .map(Number)
    .filter((i) => sel[i])
    .sort((a, b) => a - b)

  /** 过滤条要跳的段：顺序与正文一致，改译文/重译后会自己更新 */
  const matchIdxs = useMemo(() => {
    if (segFilter === 'all') return [] as number[]
    const list: number[] = []
    for (let i = 0; i < segs.length; i += 1) {
      const st = segState(i)
      const matches = segFilter === 'needs-verification'
        ? currentReviews[i]?.state === 'needs-verification'
        : segFilter === 'todo' ? st === 'todo' : st === 'conflict'
      if (matches) list.push(i)
    }
    return list
  }, [segFilter, segs, out, termIssues, currentReviews])

  const retranslate = async (indices: number[]): Promise<void> => {
    const epoch = viewEpoch.current
    const list = indices.filter((i) => i >= 0 && i < segs.length)
    if (!list.length || running) return
    const targetDocId = await ensureDocumentId()
    if (viewEpoch.current !== epoch) return
    if (!targetDocId) {
      setError('无法保存翻译目标文稿，未启动任务。')
      return
    }
    setRunning(true)
    setError('')
    const jobId = `ts-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
    jobRef.current = jobId
    for (const gi of list) doneSegRef.current.delete(gi)
    setFailed((prev) => {
      const next = { ...prev }
      for (const gi of list) delete next[gi]
      return next
    })
    try {
      const res = await window.api.translateSubset({
        texts: list.map((i) => segs[i]),
        sourceText: text,
        outputIndexes: list,
        docId: targetDocId,
        target,
        style,
        glossary: effTerms.terms,
        refs: refTexts,
        jobId,
        model: trModel,
        bypassCache: true
      })
      if (viewEpoch.current !== epoch || docIdRef.current !== targetDocId || jobRef.current !== jobId) return
      if (!res.ok) setError(res.error || '重译失败')
      else {
        // Background snapshots own the output; a delayed RPC must not overwrite later author edits.
        if ((window.api as typeof window.api & Partial<DocumentJobApi>).documentJobs) return
        // 即使新译文恰好相同，也是一轮新的机器产物，需要重新人工审阅。
        setReviews((prev) => prev.map((review, i) => list.includes(i) ? { ...review, source: '', translation: '', state: 'unreviewed' } : review))
        setOut((prev) => {
          const next = prev.slice()
          list.forEach((gi, k) => {
            next[gi] = res.segments[k] ?? ''
          })
          return next
        })
      }
    } catch (err) {
      if (viewEpoch.current !== epoch || docIdRef.current !== targetDocId) return
      setError(err instanceof Error ? err.message : String(err))
    }
    setRunning(false)
  }

  /** C-06 逐条处理：术语没统一的段，带术语表重译这一段 */
  const fixTermsAt = (index: number): void => {
    void retranslate([index])
  }
  /** C-06 全部应用：把冲突段一起带术语表重译，不动无冲突正文 */
  const applyAllTerms = (): void => {
    const list = segs.map((_, i) => i).filter((i) => hasIssue(i))
    if (list.length) void retranslate(list)
  }
  /** C-07 段级失败重试：只重发这一段，其他段与顺序不动 */
  const retryOne = (index: number): void => void retranslate([index])

  const scrollToSeg = (i: number): void => {
    const el = document.querySelector(`[data-seg="${i}"]`)
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' })
      return
    }
    // 虚拟滚动下目标卡片还没渲染：按累计高度直接定位
    const box = outRef.current
    if (!box) return
    let top = 0
    for (let k = 0; k < i; k++) top += heightsRef.current[k] ?? 140
    box.scrollTo({ top: Math.max(0, top - 80), behavior: 'smooth' })
    setScrollTop(Math.max(0, top - 80))
  }

  const issueCount = termIssues.reduce((n, list) => n + (list.length > 0 ? 1 : 0), 0)

  /** 过滤条「下一条」：循环跳到下一个命中的段，并把它点亮（等同鼠标悬停的联动高亮） */
  const nextMatch = (): void => {
    if (!matchIdxs.length) return
    const at = (jumpAt + 1) % matchIdxs.length
    setJumpAt(at)
    const target = matchIdxs[at]
    setHoverSeg(target)
    scrollToSeg(target)
  }
  const fullText = out.filter((t) => t?.trim()).join('\n\n')
  const searchQ = search.trim().toLowerCase()
  const searchHits = useMemo(
    () => (searchQ ? segs.map((src, i) => (src.toLowerCase().includes(searchQ) || (out[i] ?? '').toLowerCase().includes(searchQ) ? i : -1)).filter((i) => i >= 0) : []),
    [searchQ, segs, out]
  )

  return (
    <div className="mod">
      <section className={`main tr-main${readMode ? ' read' : ''}`} onMouseDown={(e) => e.target === e.currentTarget && setPop(null)}>
      {!isEmpty && <div className="tr-bar">
        <div className="tr-bar-left">
          <input
            className="tr-name"
            value={docName}
            spellCheck={false}
            onChange={(e) => setDocName(e.target.value)}
            title="译文名称，会自动保存"
          />
          <div className="tr-doc-settings">
            <button className={`tr-pill ${settingsOpen ? 'on' : ''}`} onClick={() => setSettingsOpen((v) => !v)} title="目标语言、文体、并发">文档设置 · {target}</button>
            {settingsOpen && (
              <>
                <div className="tr-set-mask" onClick={() => setSettingsOpen(false)} />
                <div className="tr-set-pop">
                  <div className="tr-set-title">翻译文档设置</div>
                  <LangSelect value={target} onChange={setTarget} label="目标语言" />
                  <label className="tr-set-row">
                    <span>文体</span>
                    <Select className="tr-select" value={style} onChange={(e) => setStyle(e.target.value as Style)}>
                      {(Object.keys(STYLE_LABEL) as Style[]).map((k) => (
                        <option key={k} value={k}>
                          {STYLE_LABEL[k]}
                        </option>
                      ))}
                    </Select>
                  </label>
                  <label className="tr-set-row">
                    <span>并发</span>
                    <Select
                      className="tr-select"
                      value={conc}
                      onChange={(e) => {
                        const n = Number(e.target.value)
                        setConc(n)
                        void window.api.setTranslateConcurrency(n)
                      }}
                    >
                      {[1, 2, 3, 4, 5, 6, 8].map((n) => (
                        <option key={n} value={n}>
                          {n} 段
                        </option>
                      ))}
                    </Select>
                  </label>
                  <div className="tr-set-foot">目标语言只影响本地这个文档，不改全局默认。</div>
                </div>
              </>
            )}
          </div>
          <button className={`tr-pill ${showGloss ? 'on' : ''}`} onClick={() => setShowGloss((v) => !v)}>
            术语库 {glossary.length ? `· ${glossary.length}` : ''}
          </button>
          {cfg && (
            <ModuleModelPick
              cfg={cfg}
              value={trModel}
              fallback={cfg.defaults.translate}
              label="翻译模型"
              onChange={setTrModel}
              onCfg={onCfg}
            />
          )}
          <div className="tr-refs">
            <button
              className={`tr-pill ${showRefs ? 'on' : ''}`}
              onClick={() => setShowRefs((v) => !v)}
              title="把已定稿的译文当参考塞进 prompt：术语与句式跟它对齐"
            >
              参考素材{refTexts.length ? ` · ${refTexts.length}` : ''}
            </button>
            {showRefs && (
              <div className="tr-ref-pop">
                <div className="tr-ref-head">
                  已有译文参考
                  <span>最多选 3 条</span>
                </div>
                {refPool.length === 0 && (
                  <div className="tr-ref-empty">还没有译文类素材：在卡片上点「存素材」就会出现在这里</div>
                )}
                {refPool.slice(0, 12).map((s) => (
                  <label key={s.id} className="tr-ref-row">
                    <input
                      type="checkbox"
                      checked={!!refIds[s.id]}
                      onChange={(e) => {
                        const next = { ...refIds, [s.id]: e.target.checked }
                        const picked = Object.keys(next).filter((k) => next[k])
                        if (e.target.checked && picked.length > 3) return
                        setRefIds(next)
                      }}
                    />
                    <span className="tr-ref-text">
                      {s.original ? <em>{s.original.replace(/\s+/g, ' ').slice(0, 28)} → </em> : null}
                      {s.text.replace(/\s+/g, ' ').slice(0, 46)}
                    </span>
                  </label>
                ))}
                <div className="tr-ref-foot">
                  已选 {refTexts.length} 条，下次翻译时生效
                  <button onClick={() => setRefIds({})}>清空</button>
                </div>
              </div>
            )}
          </div>
          {srcName && <span className="tr-file">{srcName}</span>}
        </div>
        <div className="tr-bar-right">
          <span className="tr-stat">
            {stats.paras} 段 · {stats.chars} 字
            {running && progress.total ? ` · 已完成 ${progress.done}/${progress.total}` : ''}
            {ocrRunning && ocrProgress.total ? ` · 识别 ${ocrProgress.page}/${ocrProgress.total} 页` : ''}
            {!running && !ocrRunning && lastRun ? ` · 已译 ${lastRun.count} 段 · ${(lastRun.ms / 1000).toFixed(1)}s` : ''}
          </span>
          <button className="tr-pill" onClick={() => void importFile()}>
            导入
          </button>
          {fullText && (
            <button className="tr-pill" onClick={() => void copyText(fullText, 'all')} title="把全部译文复制到剪贴板">
              {copied === 'all' ? '已复制' : '复制译文'}
            </button>
          )}
          {issueCount > 0 && (
            <span className="tr-issue" title="这些段落没有沿用术语库里的译法，点卡片可逐段改">
              {issueCount} 段术语待统一
            </span>
          )}
          <button
            className="tr-pill"
            disabled={!out.length || running || polishing}
            onClick={() => void polishAll()}
            title="对已有译文做一遍译审：只改表达，不动事实、数字、引用和术语"
          >
            {polishing ? `润色 ${polishProgress.done}/${polishProgress.total}` : '润色译文'}
          </button>
          {polishing && (
            <button
              className="tr-pill stop"
              onClick={() => {
                polishStopRef.current = true
              }}
              title="停止继续润色，已完成的段落保留"
            >
              停止润色
            </button>
          )}
          {undoSnap && !running && !polishing && (
            <button className="tr-pill" onClick={undoLast} title={`恢复到${undoSnap.label}前的译文`}>
              撤销{undoSnap.label}
            </button>
          )}
          {segs.length > 0 && <div className="tr-viewswitch" title="全文预览入口：阅读 / 对照 / 逐段校对">
            {(
              [
                ['read', '阅读'],
                ['compare', '对照'],
                ['proof', '校对']
              ] as const
            ).map(([k, label]) => (
              <button key={k} className={trView === k ? 'on' : ''} disabled={!segs.length} onClick={() => setTrView(k)}>
                {label}
              </button>
            ))}
          </div>}
          {trView === 'proof' && segs.length > 0 && (
            <button className="tr-pill layout-panel-toggle" aria-expanded={auxiliaryOpen} onClick={() => setAuxiliaryOpen((v) => !v)}>检查清单</button>
          )}
          <div className="tr-export">
            <button
              className="tr-pill"
              disabled={!segs.length}
              onClick={() => setExportOpen((v) => !v)}
              title="选择单语或双语导出"
            >
              导出 ▾
            </button>
            {exportOpen && segs.length > 0 && (
              <div className="tr-export-menu">
                <button onClick={() => void exportAs('mono-docx')}>单语 DOCX<span>每段译文独立排版</span></button>
                <button onClick={() => void exportAs('dual-docx')}>双语对照 DOCX<span>原文与译文逐段成对</span></button>
                <button
                  onClick={() => void exportAs('mono')}
                  className={cfg?.translate.exportFormat === 'mono' ? 'on' : ''}
                >
                  单语 Markdown
                  <span>只出译文</span>
                </button>
                <button
                  onClick={() => void exportAs('dual')}
                  className={cfg?.translate.exportFormat === 'dual' ? 'on' : ''}
                >
                  双语对照 Markdown
                  <span>原文与译文成对</span>
                </button>
                <button onClick={() => void exportAs('txt')}>
                  纯文本 TXT
                  <span>贴到别处用</span>
                </button>
              </div>
            )}
          </div>
          {running ? (
            <button
              className="tr-go stop"
              onClick={() => {
                const api = window.api as Partial<DocumentJobApi>
                if (api.cancelDocumentJob && api.documentJobs) {
                  void api.cancelDocumentJob(jobRef.current)
                  return
                }
                const live = commitOut()
                void flushSave(live).catch(() => false)
                void window.api.translateAbort(jobRef.current)
              }}
            >
              停止
            </button>
          ) : (
            <button className="tr-go" disabled={!text.trim()} onClick={() => void translate()}>
              翻译
            </button>
          )}
        </div>
      </div>}

      {error && <div className="tr-error" role="alert">{error}</div>}
      {segs.length > 0 && (
        <div className="tr-prog">
          <div className="tr-prog-bar" title="按段统计：绿=已译，黄=术语冲突，灰=未译">
            {counts.done > counts.conflict && <i className="ok" style={{ flex: counts.done - counts.conflict }} />}
            {counts.conflict > 0 && <i className="conf" style={{ flex: counts.conflict }} />}
            {counts.todo > 0 && <i className="todo" style={{ flex: counts.todo }} />}
          </div>
          <span className="tr-prog-num" data-status-kind="quality" data-state={counts.needsVerification ? 'needs-check' : counts.reviewed === counts.total ? 'reviewed' : 'unreviewed'}>
            已译 {counts.done}/{counts.total} · 已审阅 {counts.reviewed} · 待核实 {counts.needsVerification}
            {counts.conflict ? ` · 冲突 ${counts.conflict}` : ''}
            {counts.todo ? ` · 未译 ${counts.todo}` : ''}
          </span>
          {/* 段级过滤：只看未译 / 只看术语冲突，配合「下一条」逐条过，不用记段号 */}
          <div className="tr-filter">
            <button
              className={`tr-pill sm ${segFilter === 'todo' ? 'on' : ''}`}
              disabled={!counts.todo}
              onClick={() => {
                setSegFilter(segFilter === 'todo' ? 'all' : 'todo')
                setJumpAt(-1)
              }}
              title="只看还没译的段"
            >
              未译 {counts.todo}
            </button>
            <button
              className={`tr-pill sm ${segFilter === 'conflict' ? 'on' : ''}`}
              disabled={!counts.conflict}
              onClick={() => {
                setSegFilter(segFilter === 'conflict' ? 'all' : 'conflict')
                setJumpAt(-1)
              }}
              title="只看术语没统一的段"
            >
              术语冲突 {counts.conflict}
            </button>
            <button
              className={`tr-pill sm ${segFilter === 'needs-verification' ? 'on' : ''}`}
              disabled={!counts.needsVerification}
              onClick={() => {
                setTrView('proof')
                setSegFilter(segFilter === 'needs-verification' ? 'all' : 'needs-verification')
                setJumpAt(-1)
              }}
            >待核实 {counts.needsVerification}</button>
            {segFilter !== 'all' && (
              <button className="tr-pill sm" disabled={!matchIdxs.length} onClick={nextMatch}>
                下一条 {matchIdxs.length ? `${Math.min(jumpAt + 1, matchIdxs.length)}/${matchIdxs.length}` : '0/0'}
              </button>
            )}
          </div>
          {!readMode && (
            <div className="tr-batch">
              <button
                className="tr-pill sm"
                onClick={() => {
                  if (selectedIdx.length === segs.length) setSel({})
                  else setSel(Object.fromEntries(segs.map((_, i) => [i, true])))
                }}
              >
                {selectedIdx.length === segs.length ? '取消全选' : '全选'}
              </button>
              <button
                className="tr-pill sm"
                disabled={!selectedIdx.length || running}
                onClick={() => void retranslate(selectedIdx)}
              >
                重译选中 {selectedIdx.length ? `(${selectedIdx.length})` : ''}
              </button>
              <button className="tr-pill sm" disabled={!counts.conflict || running} onClick={() => void applyAllTerms()}>
                全部按术语重译 {counts.conflict ? `(${counts.conflict})` : ''}
              </button>
            </div>
          )}
        </div>
      )}

      {showGloss && (
        <div className="tr-gloss-mask" onMouseDown={(e) => e.target === e.currentTarget && setShowGloss(false)}>
          <GlossaryPanel
            tab={glossTab}
            onTab={setGlossTab}
            layers={{ project: projGloss, global: globalGloss, doc: glossary }}
            libs={libs}
            use={docUse}
            onUse={(next) => setDocUse(next)}
            onLibs={(next) => setLibs(next)}
            projectId={projectId}
            conflicts={effTerms.conflicts}
            onSave={(layer, next) => void saveLayer(layer, next)}
            onClose={() => setShowGloss(false)}
            onManage={() => {
              setShowGloss(false)
              setGlossMgr(true)
            }}
            text={text}
            target={target}
            getSelection={() => {
              const el = taRef.current
              if (!el) return ''
              return (el.value ?? '').slice(el.selectionStart, el.selectionEnd).trim()
            }}
          />
        </div>
      )}
      {glossMgr && (
        <GlossaryManager
          libs={libs}
          projectId={projectId}
          title="翻译术语库"
          onLibs={(next) => setLibs(next)}
          onClose={() => setGlossMgr(false)}
        />
      )}

      <div
        className={`tr-body${!segs.length ? ' source-only' : ''}${auxiliaryOpen ? ' auxiliary-open' : ''}${dropping ? ' dropping' : ''}${trView === 'proof' && segs.length ? ' with-side' : ''} mode-${segs.length ? trView : 'proof'}${readMode && segs.length ? ' reader-on' : ''}`}
        onDragOver={(e) => {
          e.preventDefault()
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
          if (!dropping) setDropping(true)
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node)) return
          setDropping(false)
        }}
        onDrop={onDrop}
      >
        {trView === 'read' && segs.length > 0 && (
          <div className="tr-reader">
            <div className="tr-reader-head">
              <span className="tr-reader-title">{docName}</span>
              <span>{counts.done}/{counts.total} 段 · {fullText.replace(/\s/g, '').length} 字</span>
              <input
                className="tr-search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索原文 / 译文，回车跳到第一处"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && searchHits.length) {
                    const el = document.querySelector(`[data-readseg="${searchHits[0]}"]`)
                    el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
                  }
                }}
              />
              {searchQ && <span className={searchHits.length ? '' : 'bad'}>{searchHits.length} 段命中</span>}
            </div>
            {!fullText.trim() && (
              <div className="tr-reader-empty">还没有译文。点右上「翻译」后，这里会排成可读的全文，不再是一张张卡片。</div>
            )}
            <article className="tr-reader-body">
              {segs.map((src, i) => {
                const hit = searchQ && searchHits.includes(i)
                return (
                  <p
                    key={i}
                    data-readseg={i}
                    className={`tr-reader-p${hit ? ' hit' : ''}`}
                    title={src.slice(0, 120)}
                    onClick={() => {
                      setTrView('proof')
                      setTimeout(() => scrollToSeg(i), 50)
                    }}
                  >
                    {out[i]?.trim() ? out[i] : <span className="tr-reader-miss">第 {i + 1} 段未译</span>}
                  </p>
                )
              })}
            </article>
          </div>
        )}

        {trView === 'compare' && segs.length > 0 && (
          <div className="tr-compare">
            <div className="tr-compare-head">
              <span>原文 / 译文对照</span>
              <span>{counts.done}/{counts.total} 段</span>
              {searchQ && <span className={searchHits.length ? '' : 'bad'}>{searchHits.length} 段命中</span>}
              <input
                className="tr-search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索原文 / 译文"
              />
            </div>
            {segs.map((src, i) => {
              const hit = searchQ && searchHits.includes(i)
              return (
                <div className={`tr-cmp-row${hit ? ' hit' : ''}`} key={i} data-readseg={i}>
                  <div className="tr-cmp-src" lang="en">
                    <span className="tr-cmp-no">{i + 1}</span>
                    {src}
                  </div>
                  <div className={`tr-cmp-dst${out[i] ? '' : ' pending'}`}>{out[i] || '未译'}</div>
                </div>
              )
            })}
          </div>
        )}

        {isEmpty && (
          <div className="tr-empty" style={{ margin: 'auto', maxWidth: 520 }}>
            <h2>从原文开始，得到可交付的译稿</h2>
            <p>在这里粘贴或导入原文，逐段翻译和校对后，可导出单语或双语 Word 文档。</p>
            <button className="tr-go" onClick={() => { setInputStarted(true); requestAnimationFrame(() => taRef.current?.focus()) }}>添加原文</button>
          </div>
        )}
        {!isEmpty && <div className="tr-col tr-srccol">
          {ocrTask && (
            <div className="tr-ocr">
              <div className="tr-ocr-body">
                <span className="tr-ocr-tag">扫描件</span>
                <div>
                  <div className="tr-ocr-name">{ocrTask.name}</div>
                  <div className="tr-ocr-desc">
                    {ocrTask.kind === 'pdf'
                      ? '这份 PDF 没有文字层，会逐页渲染后交给本机系统 OCR，全程离线。'
                      : '这是一张图片，会用本机系统 OCR 识别成文字，全程离线。'}
                  </div>
                </div>
              </div>
              <div className="tr-ocr-acts">
                <button className="tr-go sm" disabled={ocrRunning} onClick={() => void runOcr()}>
                  {ocrRunning ? `识别中 ${ocrProgress.page}/${ocrProgress.total || '?'}` : '识别文字'}
                </button>
                {!ocrRunning && (
                  <button className="tr-pill sm" onClick={() => setOcrTask(null)}>
                    不用了
                  </button>
                )}
              </div>
            </div>
          )}
          <textarea
            ref={taRef}
            className="tr-src"
            value={text}
            spellCheck={false}
            placeholder="把要翻译的原文粘进来（段落之间用空行分隔），或点右上「导入」、也可以直接把文件拖进来：txt / md / tex / PDF / docx / 扫描件图片。PDF 没有文字层时会提示用系统 OCR 识别；选中任意片段会浮出「译」按钮。"
            onChange={(e) => {
              setText(e.target.value)
              setSegs([])
              setOut([])
              setSel({})
            }}
            onMouseUp={onSelect}
          />
        </div>}
        {segs.length > 0 && <div className="tr-col tr-outcol" ref={outRef} onScroll={onScrollOut}>
          {virtual && <div style={{ height: topPad }} aria-hidden />}
          {segs.slice(rangeStart, rangeEnd).map((src, k) => {
            const i = rangeStart + k
            const miss = termIssues[i] ?? []
            const st = segState(i)
            return (
              <div
                className={`tr-card st-${st} ${editing === i ? 'editing' : ''} ${sel[i] ? 'sel' : ''} ${
                  hoverSeg === i ? 'hover' : ''
                }`}
                key={i}
                data-seg={i}
                ref={measure(i)}
                onMouseEnter={() => setHoverSeg(i)}
                onMouseLeave={() => setHoverSeg(-1)}
              >
                <label className="tr-check" title="勾选后可批量重译">
                  <input
                    type="checkbox"
                    checked={!!sel[i]}
                    onChange={(e) => setSel({ ...sel, [i]: e.target.checked })}
                  />
                </label>
                <div className="tr-card-src">{src}</div>
                {editing === i ? (
                  <textarea
                    className="tr-card-edit"
                    autoFocus
                    defaultValue={out[i] ?? ''}
                    rows={Math.max(3, Math.ceil((out[i]?.length ?? 0) / 36))}
                    onBlur={(e) => commitSeg(i, e.target.value.trim())}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') setEditing(-1)
                      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                        commitSeg(i, (e.target as HTMLTextAreaElement).value.trim())
                      }
                    }}
                  />
                ) : (
                  <div className={`tr-card-dst ${out[i] ? '' : 'pending'}`}>
                    <span className="tr-dst-text">
                      {out[i] || (running ? '翻译中…' : failed[i] ? '这一段没译出来，勾选后可单独重译' : '')}
                    </span>
                    {out[i] && (
                      <span className="tr-dst-acts">
                        <button onClick={() => setEditing(i)} title="改这一段，Esc 放弃，Ctrl+Enter 保存">
                          改
                        </button>
                        <button disabled={running || polishing} onClick={() => void retranslate([i])}>重新翻译</button>
                        <button disabled={running || polishing} onClick={() => markReview(i, currentReviews[i]?.state === 'reviewed' ? 'unreviewed' : 'reviewed')}>
                          {currentReviews[i]?.state === 'reviewed' ? '取消已审阅' : '标记已审阅'}
                        </button>
                        <button disabled={running || polishing} onClick={() => markReview(i, 'needs-verification')}>标记待核实</button>
                        <button onClick={() => void copyText(out[i], `seg-${i}`)}>
                          {copied === `seg-${i}` ? '已复制' : '复制'}
                        </button>
                        <button
                          className="tr-save-sn"
                          title="原文 + 译文成对存为素材，论文里可一键引用"
                          onClick={() =>
                            void onSaveSnippet({
                              kind: 'translation',
                              text: out[i],
                              original: src,
                              projectId,
                              source: { docId: docId || undefined, docName: docName, sectionTitle: `第 ${i + 1} 段` },
                              tags: []
                            })
                          }
                        >
                          存素材
                        </button>
                      </span>
                    )}
                  </div>
                )}
                {!out[i] && (
                  <div className="tr-card-actions">
                    {(failed[i] || running) && (
                      <button className="tr-pill sm" disabled={running} onClick={() => retryOne(i)}>
                        重译这段
                      </button>
                    )}
                  </div>
                )}
                {out[i]?.trim() && <div className="tr-review-state" data-status-kind="quality" data-state={currentReviews[i]?.state === 'reviewed' ? 'reviewed' : currentReviews[i]?.state === 'needs-verification' ? 'needs-check' : 'unreviewed'}>
                  {currentReviews[i]?.state === 'reviewed' ? '已审阅' : currentReviews[i]?.state === 'needs-verification' ? '待核实' : '已翻译 · 未审阅'}
                </div>}
                {(factIssues[i] ?? []).map((issue) => <div className="tr-card-term" key={issue.kind}>{issue.message}</div>)}
                {miss.length > 0 && (
                  <div className="tr-card-term" title={`术语库要求：${miss.join('、')}`}>
                    术语未统一：{miss.slice(0, 3).join('、')}
                    {miss.length > 3 ? ` 等 ${miss.length} 处` : ''}
                    <button className="tr-term-fix" onClick={() => fixTermsAt(i)}>
                      按术语重译
                    </button>
                  </div>
                )}
              </div>
            )
          })}
          {virtual && <div style={{ height: bottomPad }} aria-hidden />}
        </div>}

        {!readMode && segs.length > 0 && (
          <aside className="tr-side">
            <div className="tr-side-head">待核实 <b>{counts.needsVerification}</b></div>
            <div className="tr-side-list">
              {currentReviews.map((review, i) => review.state === 'needs-verification' ? (
                <button key={i} onClick={() => scrollToSeg(i)} title={(factIssues[i] ?? []).map((issue) => issue.message).join('；')}>
                  第 {i + 1} 段 · {factIssues[i]?.map((issue) => issue.message).join('；') || '人工标记待核实'}
                </button>
              ) : null)}
              {!counts.needsVerification && <span className="tr-side-none">没有待核实段落</span>}
            </div>
            <div className="tr-side-head">
              待统一术语 <b className={counts.conflict ? 'bad' : ''}>{counts.conflict}</b>
            </div>
            <div className="tr-side-list">
              {segs.map((_, i) =>
                hasIssue(i) ? (
                  <button key={i} onClick={() => scrollToSeg(i)} title={termIssues[i]?.join('、')}>
                    <span>•</span>
                    {(termIssues[i] ?? []).slice(0, 2).join('、')}
                  </button>
                ) : null
              )}
              {!counts.conflict && <span className="tr-side-none">没有术语冲突</span>}
            </div>
            <div className="tr-side-head">
              未译段落 <b>{counts.todo}</b>
            </div>
            <div className="tr-side-list">
              {segs.map((src, i) =>
                segState(i) === 'todo' ? (
                  <button key={i} onClick={() => scrollToSeg(i)} title={src}>
                    <span>•</span>
                    {src.slice(0, 14)}
                  </button>
                ) : null
              )}
              {counts.todo === 0 && <span className="tr-side-none">没有未译段落</span>}
            </div>
          </aside>
        )}
      </div>

      {pop && (
        <div className="tr-pop" style={{ left: Math.min(pop.x, window.innerWidth - 340), top: pop.y + 14 }}>
          <div className="tr-pop-head">
            <span>选中 {pop.text.length} 字</span>
            <div className="tr-pop-acts">
              {!pop.result && (
                <button className="tr-go sm" disabled={pop.loading} onClick={() => void runQuick()}>
                  {pop.loading ? '译中…' : '译'}
                </button>
              )}
              <button className="tr-pill sm" onClick={() => setPop(null)}>
                关闭
              </button>
            </div>
          </div>
          <div className="tr-pop-body">{pop.result || pop.text.slice(0, 160)}</div>
        </div>
      )}
      </section>
    </div>
  )
}
