/** 翻译/论文共用的目标语言清单；后端只把语言名写进提示词，不限制取值 */
export interface LanguageOption {
  value: string
  label: string
  /** 常用语言排在前面 */
  common?: boolean
}

export const LANGUAGES: LanguageOption[] = [
  { value: '中文', label: '中文（简体）', common: true },
  { value: 'English', label: 'English', common: true },
  { value: '日本語', label: '日本語', common: true },
  { value: '한국어', label: '한국어', common: true },
  { value: 'Français', label: 'Français', common: true },
  { value: 'Deutsch', label: 'Deutsch', common: true },
  { value: 'Español', label: 'Español', common: true },
  { value: 'Русский', label: 'Русский', common: true },
  { value: 'Italiano', label: 'Italiano' },
  { value: 'Português', label: 'Português' },
  { value: 'Nederlands', label: 'Nederlands' },
  { value: 'Polski', label: 'Polski' },
  { value: 'Türkçe', label: 'Türkçe' },
  { value: 'العربية', label: 'العربية' },
  { value: 'עברית', label: 'עברית' },
  { value: 'हिन्दी', label: 'हिन्दी' },
  { value: 'ไทย', label: 'ไทย' },
  { value: 'Tiếng Việt', label: 'Tiếng Việt' },
  { value: 'Bahasa Indonesia', label: 'Bahasa Indonesia' },
  { value: '繁體中文', label: '繁體中文' }
]

/** 兼容历史值：早期只允许「中文 / 英文」 */
export function normalizeLang(raw: string): string {
  const v = String(raw ?? '').trim()
  if (!v) return '中文'
  if (/^(english|en|英文)$/i.test(v)) return 'English'
  if (/^(chinese|zh|中文|简体中文)$/i.test(v)) return '中文'
  return v
}

export function langLabel(value: string): string {
  return LANGUAGES.find((l) => l.value === value)?.label ?? value
}

/** 语言下拉：常用语言 + 全部语言 + 自定义输入 */
export const CUSTOM_LANG = '__custom__'
