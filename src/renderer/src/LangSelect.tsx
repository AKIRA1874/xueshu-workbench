import { Select } from './ui'
import { useEffect, useState } from 'react'
import { CUSTOM_LANG, LANGUAGES, langLabel } from '../../shared/languages'

export interface LangSelectProps {
  value: string
  onChange: (lang: string) => void
  /** 下拉前面的小标题，例如「译成」 */
  label?: string
  className?: string
  disabled?: boolean
}

/**
 * 目标语言选择：常用语言在下拉里，最后一项「自定义语言…」可输入任意语言名。
 * TranslateView 与 PaperView 共用，避免两处维护不同清单。
 */
export default function LangSelect({ value, onChange, label = '译成', className = '', disabled }: LangSelectProps): React.JSX.Element {
  const known = LANGUAGES.some((l) => l.value === value)
  const [custom, setCustom] = useState(!known)
  const [draft, setDraft] = useState(known ? '' : value)

  useEffect(() => {
    const hit = LANGUAGES.some((l) => l.value === value)
    setCustom(!hit)
    if (!hit) setDraft(value)
  }, [value])

  return (
    <span className={`lang-select ${className}`}>
      {label && <span className="lang-select-label">{label}</span>}
      <Select
        className="lang-select-native"
        value={custom ? CUSTOM_LANG : value}
        disabled={disabled}
        title={custom ? value || '自定义语言' : langLabel(value)}
        onChange={(e) => {
          if (e.target.value === CUSTOM_LANG) {
            setCustom(true)
            setDraft(known ? '' : value)
            return
          }
          setCustom(false)
          onChange(e.target.value)
        }}
      >
        {LANGUAGES.map((l) => (
          <option key={l.value} value={l.value}>
            {l.label}
          </option>
        ))}
        <option value={CUSTOM_LANG}>自定义语言…</option>
      </Select>
      {custom && (
        <input
          className="lang-select-input"
          value={draft}
          placeholder="如 文言文 / Latin"
          disabled={disabled}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => {
            const v = draft.trim()
            if (v) onChange(v)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              const v = draft.trim()
              if (v) onChange(v)
              ;(e.target as HTMLInputElement).blur()
            }
          }}
        />
      )}
    </span>
  )
}


