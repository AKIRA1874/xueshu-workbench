type Props = {
  kind?: 'paper' | 'proposal'
  hasSections: boolean
  onStart: () => void
  onOutline: () => void
}

export default function PaperEmptyState({ kind, hasSections, onStart, onOutline }: Props) {
  return (
    <div className="pp-empty pp-empty-act" role="region" aria-label="开始写作">
      <b>这篇{kind === 'proposal' ? '开题报告' : '论文'}还没有正文</b>
      <span>先填写题目，再{hasSections ? '打开章节开始写作' : '加一节手写'}，或按题目与摘要生成大纲。每节都可以单独写作、核验字数与引用，完成后预览并导出全文。</span>
      <div className="pp-empty-acts">
        <button className="btn primary sm" onClick={onStart}>
          {hasSections ? '开始写作' : '＋ 加一节'}
        </button>
        <button className="btn ghost sm" onClick={onOutline}>生成大纲</button>
      </div>
    </div>
  )
}
