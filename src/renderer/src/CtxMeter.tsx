import { formatPercent, formatTokenCount, type ContextUsage } from '../../shared/contextUsage'

export interface CtxMeterProps {
  context: ContextUsage
}

/**
 * 上下文占用：环形进度 + 百分比，悬浮看具体 token。
 * 数字全部来自同一个 ContextUsage，不再自己算一遍。
 */
export default function CtxMeter({ context }: CtxMeterProps): React.JSX.Element {
  const pct = Math.max(0, Math.min(1, context.percent / 100))
  const r = 6.5
  const c = 2 * Math.PI * r
  const tone = pct > 0.9 ? 'err' : pct > 0.7 ? 'warn' : ''
  const pctText = context.promptTokens <= 0 ? '—' : formatPercent(context.percent)
  const tip =
    context.promptTokens <= 0
      ? `尚未产生上下文 · 窗口 ${formatTokenCount(context.window)} tokens`
      : `${formatPercent(context.percent)} · ${formatTokenCount(context.promptTokens)} / ${formatTokenCount(context.window)} 上下文已使用`
  return (
    <span className={`ctx-meter ${tone}`} title={tip}>
      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden>
        <circle cx="9" cy="9" r={r} className="ctx-ring-bg" />
        <circle
          cx="9"
          cy="9"
          r={r}
          className="ctx-ring-fg"
          strokeDasharray={`${c * pct} ${c}`}
          transform="rotate(-90 9 9)"
        />
      </svg>
      <span className="ctx-pct">{pctText}</span>
    </span>
  )
}
