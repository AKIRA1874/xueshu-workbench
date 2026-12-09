/**
 * 论文模板：结构骨架 + 版式参数 + 检查规则。
 * 内置 6 套写死在代码里，用户「另存为模板」写到 data/templates/*.json。
 */
import { promises as fs } from 'fs'
import path from 'path'
import { dataDir } from './config'

export interface TemplateSection {
  title: string
  level: number
}

export interface TemplateStyle {
  /** 正文字体；中文名或英文名都可以 */
  fontFamily?: string
  /** 正文字号（pt） */
  fontSizePt: number
  /** 行距倍数 */
  lineHeight: number
  /** 页边距（mm），四边同值 */
  marginMm: number
}

export interface TemplateRules {
  /** 摘要字数区间 */
  abstractRange: [number, number]
  /** 参考文献数量下限 */
  minRefs: number
  /** 必备章节（按标题模糊匹配） */
  required: string[]
}

export interface PaperTemplate {
  id: string
  name: string
  desc: string
  lang: 'zh' | 'en'
  builtin: boolean
  sections: TemplateSection[]
  style: TemplateStyle
  rules: TemplateRules
  refStyle: 'gbt' | 'apa' | 'mla' | 'chicago' | 'ieee'
  createdAt: number
}

const sec = (title: string, level = 1): TemplateSection => ({ title, level })

const zhStyle: TemplateStyle = { fontSizePt: 12, lineHeight: 1.75, marginMm: 22 }
const enStyle: TemplateStyle = { fontSizePt: 12, lineHeight: 1.8, marginMm: 25 }

export const BUILTIN_TEMPLATES: PaperTemplate[] = [
  {
    id: 'builtin:zh-thesis',
    name: '中文学位论文',
    desc: '绪论→综述→方法→实验→结论，适合硕士/本科毕业论文',
    lang: 'zh',
    builtin: true,
    sections: [
      sec('绪论'),
      sec('文献综述'),
      sec('研究设计', 1),
      sec('数据与方法', 2),
      sec('实验与结果'),
      sec('讨论'),
      sec('结论')
    ],
    style: zhStyle,
    rules: { abstractRange: [300, 600], minRefs: 20, required: ['绪论', '结论'] },
    refStyle: 'gbt',
    createdAt: 0
  },
  {
    id: 'builtin:zh-journal',
    name: '期刊论文（中文）',
    desc: '引言→相关工作→方法→实验→结论，中文核心期刊常见结构',
    lang: 'zh',
    builtin: true,
    sections: [sec('引言'), sec('相关工作'), sec('方法'), sec('实验'), sec('结论')],
    style: zhStyle,
    rules: { abstractRange: [150, 300], minRefs: 15, required: ['引言', '方法', '结论'] },
    refStyle: 'gbt',
    createdAt: 0
  },
  {
    id: 'builtin:en-journal',
    name: '期刊论文（英文）',
    desc: 'Introduction → Related Work → Method → Experiments → Conclusion',
    lang: 'en',
    builtin: true,
    sections: [
      sec('Introduction'),
      sec('Related Work'),
      sec('Method'),
      sec('Experiments'),
      sec('Results and Discussion'),
      sec('Conclusion')
    ],
    style: enStyle,
    rules: { abstractRange: [150, 250], minRefs: 20, required: ['Introduction', 'Method', 'Conclusion'] },
    refStyle: 'apa',
    createdAt: 0
  },
  {
    id: 'builtin:course',
    name: '课程论文',
    desc: '轻量结构：引言→综述→分析→结论，2000–5000 字',
    lang: 'zh',
    builtin: true,
    sections: [sec('引言'), sec('文献综述'), sec('分析'), sec('结论')],
    style: zhStyle,
    rules: { abstractRange: [100, 250], minRefs: 5, required: ['引言', '结论'] },
    refStyle: 'gbt',
    createdAt: 0
  },
  {
    id: 'builtin:report',
    name: '研究报告',
    desc: '背景→方法→结果→讨论→建议，偏项目结题与调研报告',
    lang: 'zh',
    builtin: true,
    sections: [sec('研究背景'), sec('研究方法'), sec('研究结果'), sec('讨论'), sec('结论与建议')],
    style: zhStyle,
    rules: { abstractRange: [200, 400], minRefs: 8, required: ['研究背景', '研究结果', '结论与建议'] },
    refStyle: 'gbt',
    createdAt: 0
  },
  {
    id: 'builtin:blank',
    name: '空白',
    desc: '只给一个起点，章节自己加',
    lang: 'zh',
    builtin: true,
    sections: [sec('引言'), sec('结论')],
    style: zhStyle,
    rules: { abstractRange: [0, 2000], minRefs: 0, required: [] },
    refStyle: 'gbt',
    createdAt: 0
  }
]

function templatesDir(): string {
  return path.join(dataDir(), 'templates')
}

function safeId(id: string): string {
  return String(id).replace(/[^a-zA-Z0-9_-]/g, '')
}

function sanitize(raw: Partial<PaperTemplate>): PaperTemplate | null {
  const name = String(raw.name ?? '').trim()
  if (!name) return null
  const sections = (Array.isArray(raw.sections) ? raw.sections : [])
    .map((s) => ({ title: String(s?.title ?? '').trim(), level: Math.min(3, Math.max(1, Number(s?.level) || 1)) }))
    .filter((s) => s.title)
  const style = raw.style ?? zhStyle
  const rules = raw.rules ?? { abstractRange: [0, 2000], minRefs: 0, required: [] }
  return {
    id: String(raw.id ?? `t-${Date.now().toString(36)}`),
    name,
    desc: String(raw.desc ?? ''),
    lang: raw.lang === 'en' ? 'en' : 'zh',
    builtin: false,
    sections: sections.length ? sections : [sec('引言'), sec('结论')],
    style: {
      fontSizePt: Math.min(16, Math.max(9, Number(style.fontSizePt) || 12)),
      lineHeight: Math.min(2.4, Math.max(1.2, Number(style.lineHeight) || 1.75)),
      marginMm: Math.min(40, Math.max(12, Number(style.marginMm) || 22))
    },
    rules: {
      abstractRange: [
        Math.max(0, Number(rules.abstractRange?.[0]) || 0),
        Math.max(50, Number(rules.abstractRange?.[1]) || 2000)
      ],
      minRefs: Math.max(0, Number(rules.minRefs) || 0),
      required: (Array.isArray(rules.required) ? rules.required : []).map((x) => String(x).trim()).filter(Boolean)
    },
    refStyle: raw.refStyle === 'apa' || raw.refStyle === 'mla' || raw.refStyle === 'chicago' || raw.refStyle === 'ieee' ? raw.refStyle : 'gbt',
    createdAt: Number(raw.createdAt) || Date.now()
  }
}

export async function listTemplates(): Promise<PaperTemplate[]> {
  const out = [...BUILTIN_TEMPLATES]
  try {
    const files = await fs.readdir(templatesDir())
    for (const file of files) {
      if (!file.endsWith('.json')) continue
      try {
        const raw = await fs.readFile(path.join(templatesDir(), file), 'utf8')
        const t = sanitize(JSON.parse(raw))
        if (t) out.push(t)
      } catch {
        /* 坏掉一套不影响其他 */
      }
    }
  } catch {
    /* 还没有用户模板 */
  }
  return out.sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.createdAt - b.createdAt)
}

export async function findTemplate(id: string): Promise<PaperTemplate | null> {
  if (!id) return null
  const hit = BUILTIN_TEMPLATES.find((t) => t.id === id)
  if (hit) return hit
  const all = await listTemplates()
  return all.find((t) => t.id === id) ?? null
}

export async function saveTemplate(raw: Partial<PaperTemplate>): Promise<PaperTemplate | null> {
  const t = sanitize(raw)
  if (!t) return null
  const clean = { ...t, id: safeId(t.id) || `t-${Date.now().toString(36)}` }
  await fs.mkdir(templatesDir(), { recursive: true })
  await fs.writeFile(path.join(templatesDir(), `${clean.id}.json`), JSON.stringify(clean, null, 2), 'utf8')
  return clean
}

export async function removeTemplate(id: string): Promise<boolean> {
  const hit = BUILTIN_TEMPLATES.find((t) => t.id === id)
  if (hit) return false
  try {
    await fs.unlink(path.join(templatesDir(), `${safeId(id)}.json`))
    return true
  } catch {
    return false
  }
}

