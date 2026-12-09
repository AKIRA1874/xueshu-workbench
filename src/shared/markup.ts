/**
 * 论文正文的受控标记层。
 *
 * 编辑区永远是纯文本，这里只做「一段文本 → 结构化块」的解析；
 * 渲染、导出、字数统计、摘要喂料全部走这一份解析结果，保证四者一致。
 *
 * 支持的标记：
 *   **粗**  *斜*  `代码`  ^上标^  ~下标~
 *   $行内公式$   $$独立公式$$
 *   [@key]  /  \cite{key}      引用
 *   - 无序  /  1. 有序  /  > 引用块  /  |a|b| 表格
 */

export type Inline =
  | { t: 'text'; v: string }
  | { t: 'bold'; v: string }
  | { t: 'italic'; v: string }
  | { t: 'sup'; v: string }
  | { t: 'sub'; v: string }
  | { t: 'code'; v: string }
  | { t: 'math'; v: string }
  | { t: 'cite'; keys: string[] }
  | { t: 'link'; href: string; v: string }

export type Block =
  | { t: 'h'; level: number; inl: Inline[] }
  | { t: 'p'; inl: Inline[] }
  | { t: 'ul'; items: Inline[][] }
  | { t: 'ol'; items: Inline[][] }
  | { t: 'quote'; inl: Inline[] }
  | { t: 'code'; v: string }
  | { t: 'math'; v: string }
  | { t: 'table'; rows: Inline[][][]; caption?: string; id?: string }
  | { t: 'image'; src: string; alt: string; id?: string }

const INLINE_RE =
  /\*\*([^*\n]+)\*\*|(?<!\*)\*([^*\n]+)\*(?!\*)|`([^`\n]+)`|\^([^\^\n]+)\^|~([^~\n]+)~|\$([^$\n]+)\$|\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)|\[@([^\]]+)\]|\\cite[a-zA-Z]*\{([^}]+)\}/g

/** 把 [@a; @b] 这类多引用拆成 key 列表 */
export function splitKeys(raw: string): string[] {
  return String(raw)
    .split(/[;,]/)
    .map((part) =>
      part
        .replace(/@/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .split(' ')[0]
    )
    .filter(Boolean)
}

export function parseInline(text: string): Inline[] {
  const src = String(text ?? '')
  const out: Inline[] = []
  let last = 0
  const pushText = (v: string): void => {
    if (!v) return
    const prev = out[out.length - 1]
    if (prev && prev.t === 'text') prev.v += v
    else out.push({ t: 'text', v })
  }
  INLINE_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = INLINE_RE.exec(src))) {
    if (m.index > last) pushText(src.slice(last, m.index))
    const [, bold, italic, code, sup, sub, math, linkText, href, bracket, latex] = m
    if (bold !== undefined) out.push({ t: 'bold', v: bold })
    else if (italic !== undefined) out.push({ t: 'italic', v: italic })
    else if (code !== undefined) out.push({ t: 'code', v: code })
    else if (sup !== undefined) out.push({ t: 'sup', v: sup })
    else if (sub !== undefined) out.push({ t: 'sub', v: sub })
    else if (math !== undefined) out.push({ t: 'math', v: math })
    else if (linkText !== undefined && href !== undefined) out.push({ t: 'link', href, v: linkText })
    else if (bracket !== undefined) out.push({ t: 'cite', keys: splitKeys(bracket) })
    else if (latex !== undefined) out.push({ t: 'cite', keys: splitKeys(latex) })
    last = m.index + m[0].length
  }
  if (last < src.length) pushText(src.slice(last))
  return out.length ? out : [{ t: 'text', v: '' }]
}

const TABLE_SEP = /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/
const OL_RE = /^\s*(\d+)[.)]\s+(.*)$/
const UL_RE = /^\s*[-*]\s+(.*)$/

function tableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim())
}

export function parseBlocks(text: string): Block[] {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  const blocks: Block[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trim = line.trim()

    if (!trim) {
      i++
      continue
    }

    // Markdown 标题：# ~ ######（对话里常用，论文正文不会出现）
    const hm = /^(#{1,6})\s+(.*)$/.exec(trim)
    if (hm) {
      blocks.push({ t: 'h', level: hm[1].length, inl: parseInline(hm[2].trim()) })
      i++
      continue
    }

    // ```代码块```
    if (trim.startsWith('```')) {
      const buf: string[] = []
      i++
      while (i < lines.length && !lines[i].trim().startsWith('```')) buf.push(lines[i++])
      i++
      blocks.push({ t: 'code', v: buf.join('\n') })
      continue
    }

    // $$独立公式$$（可跨行）
    if (trim.startsWith('$$')) {
      const rest = trim.slice(2)
      if (rest.endsWith('$$') && rest.length >= 2) {
        blocks.push({ t: 'math', v: rest.slice(0, -2).trim() })
        i++
        continue
      }
      const buf: string[] = rest ? [rest] : []
      i++
      while (i < lines.length && !lines[i].trim().endsWith('$$')) buf.push(lines[i++])
      if (i < lines.length) {
        buf.push(lines[i].trim().replace(/\$\$$/, ''))
        i++
      }
      blocks.push({ t: 'math', v: buf.join('\n').trim() })
      continue
    }

    // 图片：![图注](绝对路径或 URL){#fig-key}，独占一行
    const im = /^!\[([^\]]*)\]\((.+?)\)\s*(?:\{#([A-Za-z0-9_-]+)\})?$/.exec(trim)
    if (im) {
      blocks.push({ t: 'image', alt: im[1].trim(), src: im[2].trim(), id: im[3] })
      i++
      continue
    }

    // 表题：表：说明 {#tbl-key}，下一行紧接表格
    let tableCaption = ''
    let tableId: string | undefined
    const cm = /^表\s*(?:题)?\s*[：:]\s*(.*?)(?:\s*\{#([A-Za-z0-9_-]+)\})?$/.exec(trim)
    if (cm) {
      let j = i + 1
      while (j < lines.length && !lines[j].trim()) j++
      if (j < lines.length && lines[j].trim().startsWith('|')) {
        tableCaption = cm[1].trim()
        tableId = cm[2]
        i = j
      }
    }

    // 表格：连续的 | 行；表题可有可无
    if (trim.startsWith('|') || tableCaption) {
      const rows: Inline[][][] = []
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        const raw = lines[i].trim()
        i++
        if (TABLE_SEP.test(raw)) continue
        rows.push(tableCells(raw).map((c) => parseInline(c)))
      }
      if (rows.length) blocks.push({ t: 'table', rows, caption: tableCaption || undefined, id: tableId })
      continue
    }

    if (UL_RE.test(line)) {
      const items: Inline[][] = []
      while (i < lines.length && UL_RE.test(lines[i])) {
        const m = UL_RE.exec(lines[i])
        items.push(parseInline(m?.[1] ?? ''))
        i++
      }
      blocks.push({ t: 'ul', items })
      continue
    }

    if (OL_RE.test(line)) {
      const items: Inline[][] = []
      while (i < lines.length && OL_RE.test(lines[i])) {
        const m = OL_RE.exec(lines[i])
        items.push(parseInline(m?.[2] ?? ''))
        i++
      }
      blocks.push({ t: 'ol', items })
      continue
    }

    if (trim.startsWith('>')) {
      const buf: string[] = []
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        buf.push(lines[i].trim().replace(/^>\s?/, ''))
        i++
      }
      blocks.push({ t: 'quote', inl: parseInline(buf.join('\n')) })
      continue
    }

    // 普通段落：连续的普通行合成一段，段内换行保留
    const buf: string[] = []
    while (i < lines.length) {
      const cur = lines[i]
      const t = cur.trim()
      if (!t) break
      if (t.startsWith('|') || t.startsWith('>') || t.startsWith('```') || t.startsWith('$$')) break
      if (UL_RE.test(cur) || OL_RE.test(cur)) break
      buf.push(cur)
      i++
    }
    if (buf.length) blocks.push({ t: 'p', inl: parseInline(buf.join('\n')) })
  }

  return blocks
}

/** 去掉标记后的纯文本；引用角标不计入字数 */
export function plainText(text: string): string {
  const walk = (inl: Inline[]): string =>
    inl
      .map((n) => {
        if (n.t === 'cite') return ''
        if (n.t === 'text') return n.v
        return n.v
      })
      .join('')
  return parseBlocks(text)
    .map((b) => {
      if (b.t === 'p' || b.t === 'quote') return walk(b.inl)
      if (b.t === 'h') return walk(b.inl)
      if (b.t === 'ul' || b.t === 'ol') return b.items.map(walk).join('\n')
      if (b.t === 'code' || b.t === 'math') return b.v
      if (b.t === 'image') return b.alt
      return b.rows.map((r) => r.map(walk).join('\t')).join('\n')
    })
    .join('\n')
}

/** 统一字数口径：去标记、去空白 */
export function countPlainChars(text: string): number {
  return plainText(text).replace(/\s/g, '').length
}

// ---------- HTML 渲染（导出 PDF / Word 预览共用） ----------

function esc(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 公式里的 ^x / _x 转上下标，够用于化学式与统计量 */
export function mathHtml(v: string): string {
  return esc(v)
    .replace(/\^\{([^}]+)\}/g, '<sup>$1</sup>')
    .replace(/\^(\w+)/g, '<sup>$1</sup>')
    .replace(/_\{([^}]+)\}/g, '<sub>$1</sub>')
    .replace(/_(\w+)/g, '<sub>$1</sub>')
    .replace(/\n/g, '<br/>')
}

export function inlineHtml(
  inl: Inline[],
  numbers?: Map<string, number>,
  citeLabel?: (keys: string[]) => string,
  mathRenderer?: (v: string) => string
): string {
  return inl
    .map((n) => {
      switch (n.t) {
        case 'text':
          return esc(n.v).replace(/\n/g, '<br/>')
        case 'bold':
          return `<strong>${esc(n.v)}</strong>`
        case 'italic':
          return `<em>${esc(n.v)}</em>`
        case 'sup':
          return `<sup>${esc(n.v)}</sup>`
        case 'sub':
          return `<sub>${esc(n.v)}</sub>`
        case 'code':
          return `<code>${esc(n.v)}</code>`
        case 'math':
          return `<span class="mth">${mathRenderer ? mathRenderer(n.v) : mathHtml(n.v)}</span>`
        case 'link':
          return `<a href="${esc(n.href)}" target="_blank" rel="noreferrer">${esc(n.v)}</a>`
        case 'cite': {
          if (citeLabel) return `<span class="cite">${esc(citeLabel(n.keys))}</span>`
          const labels = n.keys.map((k) => {
            const hit = numbers?.get(k)
            return hit ? String(hit) : `?${esc(k)}`
          })
          return `<span class="cite">[${labels.join(',')}]</span>`
        }
        default:
          return ''
      }
    })
    .join('')
}

/** 图片路径 → 浏览器能加载的地址：Windows 绝对路径补 file:/// */
function imgSrc(src: string): string {
  const v = String(src ?? '').trim()
  if (/^(https?:|data:|file:)/i.test(v)) return v
  if (/^[a-zA-Z]:[\\/]/.test(v)) return encodeURI(`file:///${v.replace(/\\/g, '/')}`)
  return v
}

/** 正文 → HTML 块，paperToHtml 与预览共用同一套结构 */
export function renderHtml(
  text: string,
  numbers?: Map<string, number>,
  citeLabel?: (keys: string[]) => string,
  mathRenderer?: (v: string) => string,
  offsets?: { fig: number; tbl: number }
): string {
  let figNo = offsets?.fig ?? 0
  let tblNo = offsets?.tbl ?? 0
  const html = parseBlocks(text)
    .map((b) => {
      switch (b.t) {
        case 'p':
          return `<p>${inlineHtml(b.inl, numbers, citeLabel, mathRenderer)}</p>`
        case 'image': {
          figNo += 1
          return `<figure class="fig"><img src="${esc(imgSrc(b.src))}" alt="${esc(b.alt)}"/><figcaption>图 ${figNo}${
            b.alt ? `　${esc(b.alt)}` : ''
          }</figcaption></figure>`
        }
        case 'h':
          return `<h${b.level}>${inlineHtml(b.inl, numbers, citeLabel, mathRenderer)}</h${b.level}>`
        case 'ul':
          return `<ul>${b.items.map((i) => `<li>${inlineHtml(i, numbers, citeLabel, mathRenderer)}</li>`).join('')}</ul>`
        case 'ol':
          return `<ol>${b.items.map((i) => `<li>${inlineHtml(i, numbers, citeLabel, mathRenderer)}</li>`).join('')}</ol>`
        case 'quote':
          return `<blockquote>${inlineHtml(b.inl, numbers, citeLabel, mathRenderer)}</blockquote>`
        case 'code':
          return `<pre><code>${esc(b.v)}</code></pre>`
        case 'math':
          return `<p class="fml">${mathRenderer ? mathRenderer(b.v) : mathHtml(b.v)}</p>`
        case 'table': {
          tblNo += 1
          const [head, ...rest] = b.rows
          const th = head
            ? `<tr>${head.map((c) => `<th>${inlineHtml(c, numbers, citeLabel, mathRenderer)}</th>`).join('')}</tr>`
            : ''
          const trs = rest.map(
            (r) => `<tr>${r.map((c) => `<td>${inlineHtml(c, numbers, citeLabel, mathRenderer)}</td>`).join('')}</tr>`
          )
          const cap = b.caption
            ? `表 ${tblNo}　${esc(b.caption)}`
            : `表 ${tblNo}`
          return `<div class="tbl"><div class="tbl-cap">${cap}</div><table>${th}${trs.join('')}</table></div>`
        }
        default:
          return ''
      }
    })
    .join('\n')
  if (offsets) {
    offsets.fig = figNo
    offsets.tbl = tblNo
  }
  return html
}

/** Markdown 导出用：上下标换成 HTML 标签，公式保持 $...$ 供 pandoc/LaTeX 处理 */
export function toMarkdown(text: string): string {
  return String(text ?? '')
    .replace(/\^([^\^\n]+)\^/g, '<sup>$1</sup>')
    .replace(/~([^~\n]+)~/g, '<sub>$1</sub>')
}

/** LaTeX 导出用：粗斜体与上下标转命令，引用交给 latexCite */
export function toLatex(text: string): string {
  return String(text ?? '')
    .replace(/\*\*([^*\n]+)\*\*/g, '\\textbf{$1}')
    .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '\\emph{$1}')
    .replace(/\^([^\^\n]+)\^/g, '\\textsuperscript{$1}')
    .replace(/~([^~\n]+)~/g, '\\textsubscript{$1}')
}
