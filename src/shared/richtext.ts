/** 极简 Markdown ⇄ 富文本转换：只覆盖论文正文用到的标记，未知标记按原文保留 */

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function inline(src: string): string {
  let s = esc(src)
  // 图片先占位，避免里面的括号被后续规则拆开
  const imgs: string[] = []
  s = s.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_m, alt: string, src2: string) => {
    imgs.push(`<img alt="${alt}" src="${src2}" />`)
    return `\u0000${imgs.length - 1}\u0000`
  })
  s = s
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\^([^^]+)\^/g, '<sup>$1</sup>')
    .replace(/~([^~]+)~/g, '<sub>$1</sub>')
    .replace(/\$([^$]+)\$/g, '<span class="rt-math">$$$1$$</span>')
  s = s.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => imgs[Number(i)] ?? '')
  return s
}

/** Markdown → 可编辑 HTML */
export function mdToHtml(md: string): string {
  const lines = String(md ?? '').replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  let para: string[] = []
  let list: { tag: 'ul' | 'ol'; items: string[] } | null = null
  let quote: string[] = []

  const flushPara = (): void => {
    if (!para.length) return
    out.push(`<p>${para.map(inline).join('<br>')}</p>`)
    para = []
  }
  const flushList = (): void => {
    if (!list) return
    out.push(`<${list.tag}>${list.items.map((x) => `<li>${inline(x)}</li>`).join('')}</${list.tag}>`)
    list = null
  }
  const flushQuote = (): void => {
    if (!quote.length) return
    out.push(`<blockquote>${quote.map(inline).join('<br>')}</blockquote>`)
    quote = []
  }
  const flushAll = (): void => {
    flushPara()
    flushList()
    flushQuote()
  }

  for (const raw of lines) {
    const line = raw.trimEnd()
    const h = line.match(/^(#{1,6})\s+(.*)$/)
    if (h) {
      flushAll()
      out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`)
      continue
    }
    if (/^\s*$/.test(line)) {
      flushAll()
      continue
    }
    const ul = line.match(/^\s*[-*+]\s+(.*)$/)
    if (ul) {
      flushPara()
      flushQuote()
      if (!list || list.tag !== 'ul') {
        flushList()
        list = { tag: 'ul', items: [] }
      }
      list.items.push(ul[1])
      continue
    }
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/)
    if (ol) {
      flushPara()
      flushQuote()
      if (!list || list.tag !== 'ol') {
        flushList()
        list = { tag: 'ol', items: [] }
      }
      list.items.push(ol[1])
      continue
    }
    const bq = line.match(/^\s*>\s?(.*)$/)
    if (bq) {
      flushPara()
      flushList()
      quote.push(bq[1])
      continue
    }
    const img = line.match(/^\s*!\[([^\]]*)\]\(([^)]+)\)\s*$/)
    if (img) {
      flushAll()
      out.push(`<p class="rt-fig"><img alt="${esc(img[1])}" src="${esc(img[2])}" /></p>`)
      continue
    }
    flushList()
    flushQuote()
    para.push(line)
  }
  flushAll()
  return out.join('') || '<p><br></p>'
}

function inlineToMd(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
  if (node.nodeType !== Node.ELEMENT_NODE) return ''
  const el = node as HTMLElement
  const kids = (): string => Array.from(el.childNodes).map(inlineToMd).join('')
  switch (el.tagName) {
    case 'STRONG':
    case 'B':
      return `**${kids()}**`
    case 'EM':
    case 'I':
      return `*${kids()}*`
    case 'CODE':
      return `\`${el.textContent ?? ''}\``
    case 'SUP':
      return `^${kids()}^`
    case 'SUB':
      return `~${kids()}~`
    case 'BR':
      return '\n'
    case 'IMG':
      return `![${el.getAttribute('alt') ?? ''}](${el.getAttribute('src') ?? ''})`
    case 'SPAN': {
      if (el.classList.contains('rt-math')) {
        const t = (el.textContent ?? '').trim()
        return t.startsWith('$') ? t : `$${t}$`
      }
      return kids()
    }
    default:
      return kids()
  }
}

function blockToMd(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
  if (node.nodeType !== Node.ELEMENT_NODE) return ''
  const el = node as HTMLElement
  const inlineKids = (): string => Array.from(el.childNodes).map(inlineToMd).join('')
  switch (el.tagName) {
    case 'H1':
    case 'H2':
    case 'H3':
    case 'H4':
    case 'H5':
    case 'H6':
      return `${'#'.repeat(Number(el.tagName[1]))} ${inlineKids()}\n\n`
    case 'P':
    case 'DIV':
      return `${inlineKids()}\n\n`
    case 'UL':
    case 'OL': {
      const items = Array.from(el.children)
        .filter((c) => c.tagName === 'LI')
        .map((c, i) => `${el.tagName === 'OL' ? `${i + 1}. ` : '- '}${Array.from(c.childNodes).map(inlineToMd).join('')}`)
      return `${items.join('\n')}\n\n`
    }
    case 'BLOCKQUOTE':
      return `${inlineKids()
        .split('\n')
        .map((x) => `> ${x}`)
        .join('\n')}\n\n`
    case 'PRE':
      return `\`\`\`\n${el.textContent ?? ''}\n\`\`\`\n\n`
    case 'BR':
      return '\n'
    default:
      return `${inlineKids()}\n\n`
  }
}

/** 可编辑 HTML → Markdown */
export function htmlToMd(html: string): string {
  const box = document.createElement('div')
  box.innerHTML = html
  const md = Array.from(box.childNodes)
    .map(blockToMd)
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim()
  return md
}
