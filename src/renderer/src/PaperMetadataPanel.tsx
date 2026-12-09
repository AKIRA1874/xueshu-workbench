import PaperEmptyState from './PaperEmptyState'
import { countPlainChars } from '../../shared/markup'
import type { PaperDoc } from './types'

interface PaperMetadataProps {
  doc: PaperDoc
  totalChars: number
  sectionTarget: number
  terms: number
  saving: boolean
  savedAt: number
  onPatch: (update: (doc: PaperDoc) => PaperDoc) => void
  onStart: () => void
  onOutline: () => void
  onAbstract: () => void
  onCover: () => void
  onGlossary: () => void
}

function fmtTime(ts: number): string {
  if (!ts) return ''
  const min = Math.round((Date.now() - ts) / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hour = Math.round(min / 60)
  if (hour < 24) return `${hour} 小时前`
  return new Date(ts).toLocaleDateString('zh-CN')
}

export default function PaperMetadataPanel({ doc, totalChars, sectionTarget, terms, saving, savedAt, onPatch, onStart, onOutline, onAbstract, onCover, onGlossary }: PaperMetadataProps): React.JSX.Element {
  return (
    <div className="pp-meta pp-meta-clean">
      <div className="pp-meta-head">
        <div>
          <h1 title="只放题目、作者、单位、摘要和关键词；封面和术语库各有独立入口">标题与摘要</h1>
        </div>
      </div>
      {!doc.sections.some((s) => s.content.trim()) && (
        <PaperEmptyState kind={doc.kind} hasSections={doc.sections.length > 0} onStart={onStart} onOutline={onOutline} />
      )}
      <div className="pp-field">
        <label>题目</label>
        <input value={doc.title} onChange={(e) => onPatch((d) => ({ ...d, title: e.target.value }))} placeholder="论文题目" />
      </div>
      <div className="pp-field-row">
        <div className="pp-field">
          <label>作者</label>
          <input value={doc.author} onChange={(e) => onPatch((d) => ({ ...d, author: e.target.value }))} placeholder="姓名" />
        </div>
        <div className="pp-field">
          <label>单位</label>
          <input value={doc.affiliation} onChange={(e) => onPatch((d) => ({ ...d, affiliation: e.target.value }))} placeholder="学院 / 实验室" />
        </div>
      </div>
      <div className="pp-field">
        <label>写作语言</label>
        <div className="pp-seg">
          {(['zh', 'en'] as const).map((l) => (
            <button key={l} className={doc.lang === l ? 'on' : ''} onClick={() => onPatch((d) => ({ ...d, lang: l }))}>
              {l === 'zh' ? '中文' : 'English'}
            </button>
          ))}
        </div>
      </div>
      <div className="pp-field grow">
        <label>
          摘要 <span className="pp-count">{countPlainChars(doc.abstract)} 字</span>
          <button className="pp-mini pp-abs-btn" title="只根据已写正文提炼，不编数据" onClick={onAbstract}>
            AI 提炼
          </button>
        </label>
        <textarea
          className="pp-abstract"
          value={doc.abstract}
          onChange={(e) => onPatch((d) => ({ ...d, abstract: e.target.value }))}
          placeholder="200–300 字：问题、方法、结果、结论各一句。写完后右侧「核验」会检查关键词与空节。"
        />
      </div>
      <div className="pp-field">
        <label>关键词</label>
        <input
          value={doc.keywords.join('；')}
          onChange={(e) => onPatch((d) => ({ ...d, keywords: e.target.value.split(/[;；,，]/).map((s) => s.trim()).filter(Boolean) }))}
          placeholder="用分号分隔，3–6 个"
        />
      </div>
      <div className="pp-meta-summary">
        <div className="pp-meta-card">
          <span>字数</span>
          <b>{totalChars} 字 · 本节契约 {sectionTarget}</b>
        </div>
        <button onClick={onCover} title="单独编辑封面">
          <span>封面</span>
          <b>{doc.coverInfo?.enabled || doc.cover ? '已开启' : '未开启'}</b>
        </button>
        <button onClick={onGlossary} title="管理多个术语库">
          <span>术语库</span>
          <b>{terms} 条</b>
        </button>
      </div>
      {/* 全文统计固定在工作区底部；这里仅保留表单保存状态。 */}
      <div className="pp-meta-foot">
        <span />
        <span>{saving ? '保存中…' : savedAt ? `已保存 ${fmtTime(savedAt)}` : ''}</span>
      </div>
    </div>
  )
}
