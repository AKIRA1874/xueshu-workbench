import React from 'react'

/**
 * D-02 Primitives：所有页面共用一套控件。
 * 只做「尺寸 / 圆角 / 焦点 / 语义色」的统一，不引入新的视觉语言；
 * 页面自己的布局类仍可叠加，但不再各写一套按钮/选择器。
 */
export function Button(
  props: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'default' | 'primary' | 'ghost' | 'danger' }
): React.JSX.Element {
  const { variant = 'default', className = '', ...rest } = props
  return <button {...rest} className={`ui-btn ${variant === 'default' ? '' : variant} ${className}`.trim()} />
}

export function Chip(props: React.HTMLAttributes<HTMLSpanElement> & { tone?: 'default' | 'ok' | 'warn' | 'err' }): React.JSX.Element {
  const { tone = 'default', className = '', ...rest } = props
  return <span {...rest} className={`ui-chip ${tone === 'default' ? '' : tone} ${className}`.trim()} />
}

export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>): React.JSX.Element {
  const { className = '', children, ...rest } = props
  return (
    <select {...rest} className={`ui-select ${className}`.trim()}>
      {children}
    </select>
  )
}

export function Panel(props: React.HTMLAttributes<HTMLDivElement>): React.JSX.Element {
  const { className = '', ...rest } = props
  return <div {...rest} className={`ui-panel ${className}`.trim()} />
}

export function Meter(props: { value: number; max?: number; tone?: 'accent' | 'ok' | 'warn' | 'err'; title?: string }): React.JSX.Element {
  const max = Math.max(1, props.max ?? 100)
  const pct = Math.max(0, Math.min(100, (props.value / max) * 100))
  return (
    <span className={`ui-meter ${props.tone ?? 'accent'}`} title={props.title}>
      <i style={{ width: `${pct}%` }} />
    </span>
  )
}

export function Tooltip(props: { text: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <span data-tip={props.text} className="ui-tip">
      {props.children}
    </span>
  )
}

export function CheckpointBadge(props: { n?: number; label?: string }): React.JSX.Element {
  return (
    <Chip tone="ok" title={props.label ?? '可从检查点恢复'}>
      ◇ {props.n ? `检查点 ${props.n}` : '有检查点'}
    </Chip>
  )
}
