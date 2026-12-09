import { Select } from './ui'
import type { PaperCover, PaperDoc } from './types'

export type PaperSettingsTab = 'cover'

export interface PaperSettingsProps {
  doc: PaperDoc
  onPatch: (fn: (d: PaperDoc) => PaperDoc) => void
  onClose: () => void
}

const FONTS = ['宋体', '黑体', '楷体', '仿宋', 'Times New Roman']

/** 封面编辑器：单独入口、单独弹窗，只改封面，不混正文版式。 */
export default function PaperSettings({ doc, onPatch, onClose }: PaperSettingsProps): React.JSX.Element {
  const cover = coverOf(doc)
  const patchCover = (next: Partial<PaperCover>): void =>
    onPatch((d) => {
      const merged: PaperCover = { ...coverOf(d), ...next }
      return { ...d, cover: Boolean(merged.enabled), coverInfo: merged }
    })

  return (
    <div className="pp-modal-mask" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="ps-modal ps-cover-modal" role="dialog" aria-label="封面设置">
        <div className="ps-head">
          <div>
            <b>封面</b>
            <span>单独编辑，只影响导出时那页封面；正文格式已经固定，不在这里调。</span>
          </div>
          <button className="ps-x" onClick={onClose} title="关闭（Esc）">
            ×
          </button>
        </div>
        <div className="ps-body">
          <div className="ps-pane ps-pane-single">
            <div className="ps-cover">
              <section className="ps-sec">
                <div className="ps-sec-head">
                  <b>封面内容</b>
                  <span>留空的项回退到正文题目/作者/单位，不会编造。</span>
                </div>
                <label className="ps-check">
                  <input type="checkbox" checked={cover.enabled} onChange={(e) => patchCover({ enabled: e.target.checked })} />
                  导出 Word / PDF 时加一页封面
                </label>
                <div className="ps-grid">
                  <label className="ps-field">
                    <span>论文类型</span>
                    <input
                      value={cover.docType ?? ''}
                      onChange={(e) => patchCover({ docType: e.target.value })}
                      placeholder="学位论文 / 课程论文 / 开题报告"
                    />
                  </label>
                  <label className="ps-field">
                    <span>日期</span>
                    <input
                      value={cover.date ?? ''}
                      onChange={(e) => patchCover({ date: e.target.value })}
                      placeholder="2026 年 6 月"
                    />
                  </label>
                  <label className="ps-field ps-span2">
                    <span>封面题目</span>
                    <input
                      value={cover.title ?? ''}
                      onChange={(e) => patchCover({ title: e.target.value })}
                      placeholder={doc.title || '留空则使用正文题目'}
                    />
                  </label>
                  <label className="ps-field ps-span2">
                    <span>副标题（可选）</span>
                    <input
                      value={cover.subtitle ?? ''}
                      onChange={(e) => patchCover({ subtitle: e.target.value })}
                      placeholder="如：基于检索增强生成的引用可靠性研究"
                    />
                  </label>
                  <label className="ps-field">
                    <span>作者</span>
                    <input
                      value={cover.author ?? ''}
                      onChange={(e) => patchCover({ author: e.target.value })}
                      placeholder={doc.author || '姓名'}
                    />
                  </label>
                  <label className="ps-field">
                    <span>单位</span>
                    <input
                      value={cover.affiliation ?? ''}
                      onChange={(e) => patchCover({ affiliation: e.target.value })}
                      placeholder={doc.affiliation || '学院 / 学校'}
                    />
                  </label>
                  <label className="ps-field ps-span2">
                    <span>附加行（一行一项：专业、学号、指导教师、学院等）</span>
                    <textarea
                      rows={4}
                      value={cover.extra ?? ''}
                      onChange={(e) => patchCover({ extra: e.target.value })}
                      placeholder={'信息管理学院\n图书情报专业\n学号：20230001\n指导教师：×××'}
                    />
                  </label>
                  <label className="ps-field">
                    <span>封面字体</span>
                    <Select value={cover.fontFamily ?? '宋体'} onChange={(e) => patchCover({ fontFamily: e.target.value })}>
                      {FONTS.map((f) => (
                        <option key={f} value={f}>
                          {f}
                        </option>
                      ))}
                    </Select>
                  </label>
                  <label className="ps-field">
                    <span>标题字号</span>
                    <Select value={cover.titleSizePt ?? 22} onChange={(e) => patchCover({ titleSizePt: Number(e.target.value) })}>
                      {[18, 20, 22, 24, 26, 28].map((n) => (
                        <option key={n} value={n}>
                          {n} pt
                        </option>
                      ))}
                    </Select>
                  </label>
                </div>
              </section>
              <CoverPreview doc={doc} cover={cover} />
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

function coverOf(doc: PaperDoc): PaperCover {
  const c = doc.coverInfo
  return {
    enabled: Boolean(c?.enabled ?? doc.cover),
    docType: c?.docType?.trim() || (doc.kind === 'proposal' ? '开题报告' : '学位论文'),
    title: c?.title ?? '',
    subtitle: c?.subtitle ?? '',
    author: c?.author ?? '',
    affiliation: c?.affiliation ?? '',
    date: c?.date ?? doc.year ?? '',
    extra: c?.extra ?? '',
    titleSizePt: c?.titleSizePt ?? 22,
    fontFamily: c?.fontFamily ?? '宋体',
    metaSizePt: c?.metaSizePt ?? 14
  }
}

function CoverPreview({ doc, cover }: { doc: PaperDoc; cover: PaperCover }): React.JSX.Element {
  const title = cover.title?.trim() || doc.title || '论文题目'
  const author = cover.author?.trim() || doc.author
  const affiliation = cover.affiliation?.trim() || doc.affiliation
  const extra = (cover.extra ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
  return (
    <aside className="ps-preview-wrap">
      <div className="ps-preview-label">封面预览 · 与导出同源</div>
      <div className="ps-paper" data-no-invert style={{ fontFamily: cover.fontFamily ?? '宋体' }}>
        {cover.docType ? <div className="ps-paper-type">{cover.docType}</div> : null}
        <div className="ps-paper-title" style={{ fontSize: `${Math.max(16, Math.min(30, cover.titleSizePt ?? 22))}px` }}>
          {title}
        </div>
        {cover.subtitle ? <div className="ps-paper-sub">{cover.subtitle}</div> : null}
        <div className="ps-paper-meta" style={{ fontSize: `${Math.max(9, Math.min(16, cover.metaSizePt ?? 14))}px` }}>
          {author}
          {author && affiliation ? <br /> : null}
          {affiliation}
        </div>
        {extra.length > 0 && (
          <div className="ps-paper-extra">
            {extra.map((x, i) => (
              <div key={i}>{x}</div>
            ))}
          </div>
        )}
        <div className="ps-paper-date">{cover.date?.trim() || `${doc.year || new Date().getFullYear()} 年`}</div>
      </div>
    </aside>
  )
}


