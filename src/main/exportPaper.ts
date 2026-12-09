/**
 * 论文导出：HTML / DOCX / PDF 三种版面都由这里生成。
 * 不依赖第三方库：DOCX 就是一个「存储方式」的 ZIP，PDF 交给 Electron 打印。
 */
import type { PaperDoc, PaperRef } from './paper'
import { readFileSync } from 'fs'
import { extname, isAbsolute, join } from 'path'
import { dataDir } from './config'
import { formatRef, makeCiteLabeler, numberCitations, orderRefs, paperCrossRefMap, renderCitations, resolvePaperRefs, type CiteStyle } from './paper'
// MathJax 负责 LaTeX → MathML，mathml2omml 负责 MathML → Word 原生公式
import { mathjax } from 'mathjax-full/js/mathjax.js'
import { TeX } from 'mathjax-full/js/input/tex.js'
import { liteAdaptor } from 'mathjax-full/js/adaptors/liteAdaptor.js'
import { RegisterHTMLHandler } from 'mathjax-full/js/handlers/html.js'
import { SerializedMmlVisitor } from 'mathjax-full/js/core/MmlTree/SerializedMmlVisitor.js'
import { AllPackages } from 'mathjax-full/js/input/tex/AllPackages.js'

let mjDoc: ReturnType<typeof mathjax.document> | null = null
function mathDocument(): ReturnType<typeof mathjax.document> {
  if (!mjDoc) {
    const adaptor = liteAdaptor()
    RegisterHTMLHandler(adaptor)
    const tex = new TeX({ packages: AllPackages.filter((p) => p !== 'bussproofs') })
    mjDoc = mathjax.document('', { InputJax: tex })
  }
  return mjDoc
}

/** LaTeX → Word 原生公式；失败就返回空串，退回可读文本 */
async function latexToOmml(tex: string, display = false): Promise<string> {
  try {
    const node = mathDocument().convert(tex, { display })
    const mml = new SerializedMmlVisitor().visitTree(node)
    const { mml2omml } = await import('mathml2omml')
    return mml2omml(mml)
  } catch {
    return ''
  }
}
import type { TemplateStyle } from './templates'
import { parseBlocks, parseInline, renderHtml, type Inline } from '../shared/markup'

export type RefStyle = CiteStyle
export type ExportFormat = 'md' | 'docx' | 'pdf' | 'tex' | 'bib'

/** 导出范围：全文 / 只要正文 / 只要参考文献 */
export type ExportScope = 'full' | 'body' | 'refs'

function esc(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 论文里的图片存相对路径（images/xxx），导出/预览时再还原到数据目录，搬目录不断图 */
function resolvePaperImage(src: string): string {
  const v = String(src ?? '').trim()
  if (!v || /^(https?:|data:|file:|\/)/i.test(v) || /^[a-zA-Z]:[\\/]/.test(v)) return v
  const abs = join(dataDir(), v.replace(/^\.?[\\/]/, ''))
  return encodeURI(`file:///${abs.replace(/\\/g, '/')}`)
}

function resolvePaperImages(text: string): string {
  return String(text).replace(/(!\[[^\]]*\]\()([^)]+)(\))/g, (_m, pre: string, src: string, post: string) => {
    return `${pre}${resolvePaperImage(src)}${post}`
  })
}

/** LaTeX → MathML（HTML/PDF 预览用，Chromium 原生渲染） */
function latexToMathML(tex: string, display = false): string {
  try {
    const node = mathDocument().convert(tex, { display })
    return new SerializedMmlVisitor().visitTree(node)
  } catch {
    return esc(tex)
  }
}

/** 段落里的受控标记与引用：与编辑器预览同一套解析 */
function inline(
  text: string,
  numbers: Map<string, number>,
  label?: (keys: string[]) => string,
  offsets?: { fig: number; tbl: number }
): string {
  return renderHtml(text, numbers, label, (v) => latexToMathML(v, false), offsets)
}

function refLines(doc: PaperDoc, style: RefStyle): string[] {
  const numbers = numberCitations(doc)
  const order = orderRefs(doc, style, numbers)
  const byKey = new Map(doc.refs.map((r) => [r.key, r]))
  const out: string[] = []
  order.forEach((key, i) => {
    const ref = byKey.get(key)
    if (!ref) {
      out.push(style === 'gbt' || style === 'ieee' ? `[${i + 1}] 缺失条目 ${key}` : `缺失条目 ${key}`)
      return
    }
    out.push(formatRef(ref, style, i + 1).replace(/\*/g, ''))
  })
  return out
}

/** 封面字段：用户填了就用；没填才回退正文信息，不编造学校/学号 */
function coverValues(doc: PaperDoc): {
  docType: string
  title: string
  subtitle: string
  author: string
  affiliation: string
  extra: string[]
  date: string
  titleSizePt: number
  fontFamily: string
  metaSizePt: number
} {
  const c = doc.coverInfo
  return {
    docType: String(c?.docType ?? '').trim() || (doc.kind === 'proposal' ? '开题报告' : '学位论文'),
    title: String(c?.title ?? '').trim() || doc.title,
    subtitle: String(c?.subtitle ?? '').trim(),
    author: String(c?.author ?? '').trim() || doc.author,
    affiliation: String(c?.affiliation ?? '').trim() || doc.affiliation,
    extra: String(c?.extra ?? '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
    date: String(c?.date ?? '').trim() || `${doc.year || String(new Date().getFullYear())} 年`,
    titleSizePt: Math.max(16, Math.min(36, Number(c?.titleSizePt) || 22)),
    fontFamily: String(c?.fontFamily ?? '').trim() || '宋体',
    metaSizePt: Math.max(9, Math.min(20, Number(c?.metaSizePt) || 14))
  }
}

/** 统一排版用的 HTML：屏幕预览和打印 PDF 共用一份 */
export function paperToHtml(
  doc: PaperDoc,
  style: RefStyle,
  scope: ExportScope = 'full',
  tpl?: TemplateStyle
): string {
  const numbers = numberCitations(doc)
  const label = makeCiteLabeler(doc, style, numbers)
  const offsets = { fig: 0, tbl: 0 }
  const refMap = paperCrossRefMap(doc)
  const body = doc.sections
    .map((sec, i) => {
      const tag = Math.min(4, Math.max(2, 1 + sec.level))
      const content = sec.content.trim()
        ? inline(
            resolvePaperImages(resolvePaperRefs(sec.content.trim(), refMap)),
            numbers,
            label,
            offsets
          )
        : ''
      // 序号写进标题文本，导出不再自动补号
      return `<h${tag} id="sec-${i}">${esc(sec.title)}</h${tag}>${content}`
    })
    .join('\n')
  const fontSize = tpl?.fontSizePt ?? 12
  const lineHeight = tpl?.lineHeight ?? 1.75
  const margin = tpl?.marginMm ?? 22
  const font = tpl?.fontFamily || '宋体'
  const refs = refLines(doc, style)
  const numbered = style === 'gbt' || style === 'ieee'
  const refBlock = refs.length
    ? `<h2>参考文献</h2><ol class="refs${numbered ? '' : ' plain'}">${refs
        .map((r) => `<li>${esc(numbered ? r.replace(/^\s*(\[\d+\]|\d+\.)\s*/, '') : r)}</li>`)
        .join('')}</ol>`
    : ''

  const coverOn = scope === 'full' && Boolean(doc.cover || doc.coverInfo?.enabled)
  const cov = coverValues(doc)
  const cover = coverOn
    ? `<div class="cover" style="font-family:'${esc(cov.fontFamily)}'">
  <div class="cv-type" style="font-size:${Math.max(10, cov.metaSizePt - 2)}pt">${esc(cov.docType)}</div>
  <h1 style="font-size:${cov.titleSizePt}pt">${esc(cov.title)}</h1>
  ${cov.subtitle ? `<div class="cv-sub" style="font-size:${cov.metaSizePt + 1}pt">${esc(cov.subtitle)}</div>` : ''}
  <div class="cv-meta" style="font-size:${cov.metaSizePt}pt">${esc(cov.author)}${cov.author && cov.affiliation ? '<br/>' : ''}${esc(cov.affiliation)}</div>
  ${cov.extra.length ? `<div class="cv-extra" style="font-size:${Math.max(9, cov.metaSizePt - 2)}pt">${cov.extra.map((x) => esc(x)).join('<br/>')}</div>` : ''}
  <div class="cv-foot" style="font-size:${Math.max(9, cov.metaSizePt - 2)}pt">${esc(cov.date)}</div>
</div>`
    : ''
  return `<!doctype html>
<html lang="${doc.lang === 'en' ? 'en' : 'zh-CN'}">
<head>
<meta charset="utf-8"/>
<title>${esc(doc.title)}</title>
<style>
  @page { size: A4; margin: ${margin}mm 20mm; }
  body { font-family: "${font}", "Songti SC", "SimSun", "Times New Roman", serif; font-size: ${fontSize}pt; line-height: ${lineHeight}; color: #111; }
  h1 { font-size: 18pt; text-align: center; margin: 0 0 6pt; font-weight: 700; }
  .byline { text-align: center; font-size: 11pt; color: #333; margin-bottom: 14pt; }
  .abs { margin: 0 0 10pt; }
  .abs b { font-weight: 700; }
  h2 { font-size: 14pt; margin: 16pt 0 6pt; }
  h3 { font-size: 12.5pt; margin: 12pt 0 4pt; }
  h4 { font-size: 12pt; margin: 10pt 0 4pt; }
  p { margin: 0 0 8pt; text-indent: 2em; text-align: justify; }
  ul, ol { margin: 0 0 8pt; padding-left: 2.2em; }
  li { margin: 0 0 3pt; text-indent: 0; text-align: justify; }
  blockquote { margin: 0 0 8pt; padding: 2pt 0 2pt 12pt; border-left: 2pt solid #999; color: #333; }
  code { font-family: Consolas, "Courier New", monospace; font-size: 10.5pt; }
  sup, sub { font-size: 72%; line-height: 0; }
  .mth { font-family: "Cambria Math", "Times New Roman", serif; font-style: normal; }
  .mth math { font-family: "Cambria Math", "Times New Roman", serif; }
  .fml { text-align: center; text-indent: 0; margin: 6pt 0; }
  table { border-collapse: collapse; width: 100%; margin: 6pt 0 10pt; font-size: 10.5pt; }
  .tbl-cap { margin: 6pt 0 2pt; text-align: center; font-size: 10pt; text-indent: 0; }
  th, td { border: 0.5pt solid #999; padding: 3pt 6pt; text-indent: 0; text-align: left; vertical-align: top; }
  th { background: #f2f2f2; font-weight: 700; }
  figure.fig { margin: 8pt 0 12pt; text-align: center; page-break-inside: avoid; }
  figure.fig img { max-width: 100%; height: auto; }
  figure.fig figcaption { margin-top: 4pt; font-size: 10pt; color: #222; text-indent: 0; }
  .cite { font-size: 0.95em; }
  .refs { margin: 0; padding-left: 0; font-size: 10.5pt; list-style: none; counter-reset: ref; }
  .refs li { counter-increment: ref; margin-bottom: 4pt; padding-left: 2.2em; text-indent: -2.2em; text-align: left; }
  .refs li:before { content: "[" counter(ref) "] "; }
  .refs.plain li:before { content: none; }
  .cover { min-height: 245mm; padding-top: 32mm; text-align: center; break-after: page; page-break-after: always; box-sizing: border-box; }
  .cover .cv-type { font-size: 14pt; letter-spacing: 0.3em; margin-bottom: 18mm; color: #222; }
  .cover h1 { font-size: 22pt; margin: 0 0 8mm; line-height: 1.55; font-weight: 700; }
  .cover .cv-sub { font-size: 15pt; margin: 0 0 22mm; color: #222; }
  .cover .cv-meta { font-size: 14pt; line-height: 2.1; color: #111; }
  .cover .cv-extra { margin-top: 16mm; font-size: 12pt; line-height: 2; color: #222; }
  .cover .cv-foot { margin-top: 38mm; font-size: 12pt; color: #333; }
</style>
</head>
<body>
${cover}
${scope !== 'refs' ? `<h1>${esc(doc.title)}</h1>` : ''}
${scope !== 'refs' && (doc.author || doc.affiliation) ? `<div class="byline">${esc([doc.author, doc.affiliation].filter(Boolean).join('　'))}</div>` : ''}
${scope !== 'refs' && doc.abstract.trim() ? `<p class="abs"><b>摘要</b>　${esc(doc.abstract.trim())}</p>` : ''}
${scope !== 'refs' && doc.keywords.length ? `<p class="abs"><b>关键词</b>　${esc(doc.keywords.join('；'))}</p>` : ''}
${scope !== 'refs' ? body : ''}
${scope !== 'body' ? refBlock : ''}
</body>
</html>`
}

/** 屏幕预览：同一份 HTML 外面套一张 A4 纸，保证「预览长什么样，导出就什么样」 */
export function paperToPreviewHtml(
  doc: PaperDoc,
  style: RefStyle,
  scope: ExportScope = 'full',
  tpl?: TemplateStyle
): string {
  const base = paperToHtml(doc, style, scope, tpl)
  const margin = tpl?.marginMm ?? 22
  const extra = `<style id="preview-css">
  html { background: #0a0a0c; }
  body { width: 210mm; min-height: 297mm; margin: 0 auto; padding: ${margin}mm 20mm; box-sizing: border-box; background: #fff; box-shadow: 0 18px 50px rgba(0,0,0,.55); }
  .pv-tip { position: fixed; right: 14px; bottom: 12px; font: 11px/1.6 ui-sans-serif, system-ui; color: #9a9aa4; background: rgba(12,12,14,.86); padding: 4px 8px; border-radius: 6px; }
  @media print { html, body { background: #fff; box-shadow: none; padding: 0; width: auto; } .pv-tip { display: none; } }
  </style>`
  return base
    .replace('</head>', `${extra}</head>`)
    .replace('</body>', '<div class="pv-tip">A4 连续视图 · 分页以导出 PDF 为准</div></body>')
}

// ---------- 最小 ZIP 写入器（不压缩，Word 能正常打开） ----------

function crc32(buf: Buffer): number {
  let table = crcTable
  if (!table) {
    table = new Int32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      table[n] = c
    }
    crcTable = table
  }
  let c = -1
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

let crcTable: Int32Array | null = null

interface ZipEntry {
  name: string
  data: Buffer
}

function zipStore(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const crc = crc32(entry.data)
    const size = entry.data.length

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(size, 18)
    local.writeUInt32LE(size, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, nameBuf, entry.data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(size, 20)
    central.writeUInt32LE(size, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBuf)

    offset += local.length + nameBuf.length + size
  }

  const centralBuf = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuf.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)

  return Buffer.concat([...locals, centralBuf, end])
}

// ---------- DOCX ----------

function contentTypes(media: { ext: string }[]): string {
  const exts = [...new Set(media.map((m) => m.ext))]
  const defaults = exts
    .map((e) => `<Default Extension="${e}" ContentType="image/${e === 'jpeg' ? 'jpeg' : e}"/>`)
    .join('')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
${defaults}
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>
<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
</Types>`
}

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`

function docRels(media: DocxMedia[]): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
${media
  .map(
    (m) =>
      `<Relationship Id="${m.rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${m.name}"/>`
  )
  .join('')}
</Relationships>`
}

/** 版式参数 → Word 样式表：字号/行距/首行缩进都跟着模板走 */
function stylesXml(fontSizePt: number, lineHeight: number, fontFamily = '宋体'): string {
  const hsz = Math.round(fontSizePt * 2)
  const line = Math.round(lineHeight * 240)
  const indent = Math.round(fontSizePt * 40)
  const eastAsia = fontFamily.replace(/[<>&"]/g, '')
  const sz = (k: number): number => Math.round(hsz * k)
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr>
<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="${eastAsia}" w:cs="Times New Roman"/>
<w:sz w:val="${hsz}"/><w:szCs w:val="${hsz}"/></w:rPr></w:rPrDefault>
<w:pPrDefault><w:pPr><w:spacing w:line="${line}" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:pPr><w:ind w:firstLine="${indent}"/><w:jc w:val="both"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:pPr><w:jc w:val="center"/><w:ind w:firstLine="0"/><w:spacing w:before="240" w:after="240"/></w:pPr><w:rPr><w:b/><w:sz w:val="${sz(1.5)}"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Byline"><w:name w:val="Byline"/><w:basedOn w:val="Normal"/><w:pPr><w:jc w:val="center"/><w:ind w:firstLine="0"/><w:spacing w:after="240"/></w:pPr><w:rPr><w:sz w:val="${sz(0.94)}"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:ind w:firstLine="0"/><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="${sz(1.17)}"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:ind w:firstLine="0"/><w:spacing w:before="200" w:after="100"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="${sz(1.04)}"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:ind w:firstLine="0"/><w:spacing w:before="160" w:after="80"/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:sz w:val="${sz(1)}"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="RefItem"><w:name w:val="RefItem"/><w:basedOn w:val="Normal"/><w:pPr><w:jc w:val="left"/><w:ind w:left="480" w:hanging="480" w:firstLine="0"/><w:spacing w:line="300" w:lineRule="auto"/></w:pPr><w:rPr><w:sz w:val="${sz(0.875)}"/></w:rPr></w:style>
</w:styles>`
}

const FOOTER = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:p><w:pPr><w:jc w:val="center"/><w:ind w:firstLine="0"/></w:pPr>
<w:r><w:rPr><w:sz w:val="18"/></w:rPr><w:t xml:space="preserve">— </w:t></w:r>
<w:fldSimple w:instr=" PAGE "><w:r><w:rPr><w:sz w:val="18"/></w:rPr><w:t>1</w:t></w:r></w:fldSimple>
<w:r><w:rPr><w:sz w:val="18"/></w:rPr><w:t xml:space="preserve"> —</w:t></w:r>
</w:p></w:ftr>`

/** 打开文档时让 Word 主动更新域：目录页码不用再右键 F9 */
const SETTINGS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:updateFields w:val="true"/>
<w:defaultTabStop w:val="420"/>
</w:settings>`

function p(text: string, styleId = 'Normal'): string {
  return `<w:p><w:pPr><w:pStyle w:val="${styleId}"/></w:pPr><w:r><w:t xml:space="preserve">${esc(text)}</w:t></w:r></w:p>`
}

interface RunStyle {
  bold?: boolean
  italic?: boolean
  sup?: boolean
  sub?: boolean
  mono?: boolean
}

function rPr(o: RunStyle): string {
  const bits: string[] = []
  if (o.mono) bits.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="宋体"/>')
  if (o.bold) bits.push('<w:b/>')
  if (o.italic) bits.push('<w:i/>')
  if (o.sup) bits.push('<w:vertAlign w:val="superscript"/>')
  if (o.sub) bits.push('<w:vertAlign w:val="subscript"/>')
  return bits.length ? `<w:rPr>${bits.join('')}</w:rPr>` : ''
}

function runXml(text: string, o: RunStyle = {}): string {
  if (!text) return ''
  return `<w:r>${rPr(o)}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>`
}

/** 行内公式：把 ^ / _ 落成 Word 的真上标下标，而不是整串斜体 */
function mathRuns(text: string, force: RunStyle): string {
  const re = /\^\{([^}]+)\}|\^(\w+)|_\{([^}]+)\}|_(\w+)/g
  const out: string[] = []
  let last = 0
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0
    if (at > last) out.push(runXml(text.slice(last, at), { ...force, italic: true }))
    const sup = m[1] ?? m[2]
    const sub = m[3] ?? m[4]
    out.push(runXml(sup ?? sub ?? '', { ...force, italic: true, sup: Boolean(sup), sub: Boolean(sub) }))
    last = at + m[0].length
  }
  if (last < text.length) out.push(runXml(text.slice(last), { ...force, italic: true }))
  return out.join('')
}

/** 受控标记 → Word 的 run：粗体、斜体、上下标、等宽、公式都用真格式 */
async function runsOf(inl: Inline[], force: RunStyle = {}): Promise<string> {
  const out: string[] = []
  for (const n of inl) {
    switch (n.t) {
      case 'text':
        out.push(runXml(n.v, force))
        break
      case 'bold':
        out.push(runXml(n.v, { ...force, bold: true }))
        break
      case 'italic':
        out.push(runXml(n.v, { ...force, italic: true }))
        break
      case 'sup':
        out.push(runXml(n.v, { ...force, sup: true }))
        break
      case 'sub':
        out.push(runXml(n.v, { ...force, sub: true }))
        break
      case 'code':
        out.push(runXml(n.v, { ...force, mono: true }))
        break
      case 'math': {
        const omml = await latexToOmml(n.v)
        out.push(omml || mathRuns(n.v, force))
        break
      }
      case 'cite':
        out.push(runXml(`[${n.keys.join(',')}]`, force))
        break
      default:
        break
    }
  }
  return out.join('')
}

async function paraOf(inl: Inline[], styleId = 'Normal', extraPPr = '', force: RunStyle = {}): Promise<string> {
  return `<w:p><w:pPr><w:pStyle w:val="${styleId}"/>${extraPPr}</w:pPr>${await runsOf(inl, force)}</w:p>`
}

function textPara(text: string, styleId = 'Normal', extraPPr = '', force: RunStyle = {}): string {
  return `<w:p><w:pPr><w:pStyle w:val="${styleId}"/>${extraPPr}</w:pPr>${runXml(text, force)}</w:p>`
}

/** 把 **加粗** 拆成 run，其余按普通文本 */
async function richParagraph(text: string, styleId = 'Normal'): Promise<string> {
  return paraOf(parseInline(text), styleId)
}

async function listPara(inl: Inline[], marker: string): Promise<string> {
  return `<w:p><w:pPr><w:pStyle w:val="Normal"/><w:ind w:left="720" w:hanging="360" w:firstLine="0"/></w:pPr>${runXml(marker)}${await runsOf(inl)}</w:p>`
}

/** 两列表格落到 Word 也还是表格，不用「用竖线拼一行」糊过去 */
async function tableXml(rows: Inline[][][]): Promise<string> {
  const cols = Math.max(1, ...rows.map((r) => r.length))
  const w = Math.floor(9400 / cols)
  const grid = `<w:tblGrid>${Array.from({ length: cols }, () => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>`
  const borders = `<w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
    .map((s) => `<w:${s} w:val="single" w:sz="4" w:space="0" w:color="999999"/>`)
    .join('')}</w:tblBorders>`
  const trs: string[] = []
  for (let ri = 0; ri < rows.length; ri++) {
    const r = rows[ri]
    const cells: string[] = []
    for (let c = 0; c < cols; c++) {
      const cell = r[c] ?? [{ t: 'text', v: '' }]
      cells.push(
        `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/></w:tcPr>${await paraOf(cell, 'Normal', '', ri === 0 ? { bold: true } : {})}</w:tc>`
      )
    }
    trs.push(`<w:tr>${cells.join('')}</w:tr>`)
  }
  // 表格后补一个空段落，Word 里两张表不会粘在一起
  return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/>${borders}</w:tblPr>${grid}${trs.join('')}</w:tbl><w:p/>`
}

/** 一节正文 → Word 块 */
interface DocxMedia {
  name: string
  ext: string
  data: Buffer
  width: number
  height: number
  rid: string
}

interface DocxCtx {
  media: DocxMedia[]
  fig: number
  tbl: number
}

function imagePixels(buf: Buffer): { width: number; height: number } {
  // PNG
  if (buf.length > 24 && buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
  }
  // GIF
  if (buf.length > 10 && buf.toString('ascii', 0, 3) === 'GIF') {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) }
  }
  // JPEG：找 SOF 段
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i++
        continue
      }
      const m = buf[i + 1]
      if (m >= 0xc0 && m <= 0xc3) {
        return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) }
      }
      const len = buf.readUInt16BE(i + 2)
      i += 2 + len
    }
  }
  return { width: 1200, height: 800 }
}

function addMedia(ctx: DocxCtx, src: string): DocxMedia | null {
  try {
    let clean = src.replace(/^file:\/\/\//i, '')
    if (/^https?:|^data:/i.test(clean)) return null
    clean = clean.replace(/\//g, '\\')
    if (!isAbsolute(clean)) clean = join(dataDir(), clean)
    const data = readFileSync(clean)
    const rawExt = extname(clean).toLowerCase().replace('.', '')
    const ext = rawExt === 'jpg' ? 'jpeg' : rawExt || 'png'
    if (!['png', 'jpeg', 'gif'].includes(ext)) return null
    const { width, height } = imagePixels(data)
    const id = ctx.media.length + 1
    const item: DocxMedia = {
      name: `image${id}.${ext}`,
      ext,
      data,
      width: width || 1200,
      height: height || 800,
      rid: `rId${id + 2}`
    }
    ctx.media.push(item)
    return item
  } catch {
    return null
  }
}

function imageXml(m: DocxMedia, id: number): string {
  const maxW = 5486400
  const maxH = 5943600
  let cx = Math.round(m.width * 9525)
  let cy = Math.round(m.height * 9525)
  const scale = Math.min(1, maxW / cx, maxH / cy)
  cx = Math.round(cx * scale)
  cy = Math.round(cy * scale)
  return `<w:p><w:pPr><w:jc w:val="center"/><w:ind w:firstLine="0"/><w:spacing w:before="120" w:after="60"/></w:pPr><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="${id}" name="Picture ${id}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${id}" name="${esc(m.name)}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${m.rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`
}

function captionXml(no: number, alt: string): string {
  return `<w:p><w:pPr><w:jc w:val="center"/><w:ind w:firstLine="0"/><w:spacing w:after="240"/></w:pPr><w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t xml:space="preserve">图 ${no}${alt ? `　${esc(alt)}` : ''}</w:t></w:r></w:p>`
}

function tableCaptionXml(no: number, caption: string): string {
  return `<w:p><w:pPr><w:jc w:val="center"/><w:ind w:firstLine="0"/><w:spacing w:before="120" w:after="40"/></w:pPr><w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t xml:space="preserve">表 ${no}${caption ? `　${esc(caption)}` : ''}</w:t></w:r></w:p>`
}

async function blocksToDocx(text: string, ctx: DocxCtx): Promise<string[]> {
  const out: string[] = []
  for (const b of parseBlocks(text)) {
    if (b.t === 'p') {
      out.push(await paraOf(b.inl))
    } else if (b.t === 'image') {
      const media = addMedia(ctx, b.src)
      ctx.fig += 1
      if (media) {
        out.push(imageXml(media, ctx.fig))
        out.push(captionXml(ctx.fig, b.alt))
      } else {
        out.push(textPara(`[图片缺失：${b.src}]`, 'Normal', '<w:ind w:firstLine="0"/><w:jc w:val="center"/>'))
      }
    } else if (b.t === 'ul') {
      for (const item of b.items) out.push(await listPara(item, '• '))
    } else if (b.t === 'ol') {
      for (let i = 0; i < b.items.length; i++) out.push(await listPara(b.items[i], `${i + 1}. `))
    } else if (b.t === 'quote') {
      out.push(await paraOf(b.inl, 'Normal', '<w:ind w:left="480" w:right="480" w:firstLine="0"/>'))
    } else if (b.t === 'code') {
      for (const line of b.v.split('\n')) {
        out.push(textPara(line, 'Normal', '<w:ind w:left="480" w:firstLine="0"/>', { mono: true }))
      }
    } else if (b.t === 'math') {
      const omml = await latexToOmml(b.v, true)
      out.push(
        omml
          ? `<w:p><w:pPr><w:ind w:firstLine="0"/><w:jc w:val="center"/></w:pPr>${omml}</w:p>`
          : await paraOf([{ t: 'math', v: b.v }], 'Normal', '<w:ind w:firstLine="0"/><w:jc w:val="center"/>')
      )
    } else if (b.t === 'table') {
      ctx.tbl += 1
      out.push(tableCaptionXml(ctx.tbl, b.caption ?? ''))
      out.push(await tableXml(b.rows))
    }
  }
  return out
}

/** 封面：逐项使用用户填写的封面信息；空行把题目压到版心中上部，随后整页分页 */
function coverXml(doc: PaperDoc): string[] {
  const c = coverValues(doc)
  const gap = (n: number): string =>
    Array.from({ length: n }, () => '<w:p><w:pPr><w:ind w:firstLine="0"/></w:pPr></w:p>').join('')
  const font = esc(c.fontFamily)
  const fonts = `<w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:eastAsia="${font}" w:cs="${font}"/>`
  const centered = (text: string, sz: number, after = 240, bold = false): string =>
    `<w:p><w:pPr><w:jc w:val="center"/><w:ind w:firstLine="0"/><w:spacing w:after="${after}"/></w:pPr><w:r><w:rPr>${fonts}${bold ? '<w:b/>' : ''}<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/></w:rPr><w:t xml:space="preserve">${esc(text)}</w:t></w:r></w:p>`
  return [
    gap(4),
    ...(c.docType ? [centered(c.docType, Math.max(20, (c.metaSizePt - 2) * 2), 480)] : []),
    centered(c.title, c.titleSizePt * 2, 360, true),
    ...(c.subtitle ? [centered(c.subtitle, (c.metaSizePt + 1) * 2, 480)] : []),
    ...(c.author ? [centered(c.author, c.metaSizePt * 2, 120)] : []),
    ...(c.affiliation ? [centered(c.affiliation, c.metaSizePt * 2, 120)] : []),
    ...(c.extra.length ? [gap(2), ...c.extra.map((x) => centered(x, Math.max(18, (c.metaSizePt - 2) * 2), 120))] : []),
    gap(5),
    centered(c.date, Math.max(18, (c.metaSizePt - 2) * 2), 0),
    '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'
  ]
}

/** Word 目录域：打开文档后按 F9 / 右键更新即可生成页码 */
function tocXml(): string[] {
  return [
    '<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:after="240"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="32"/></w:rPr><w:t>目录</w:t></w:r></w:p>',
    '<w:p><w:r><w:fldChar w:fldCharType="begin" w:dirty="true"/></w:r><w:r><w:instrText xml:space="preserve"> TOC \\o "1-3" \\h \\z \\u </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>目录将在打开文档时自动更新</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>',
    '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'
  ]
}

export async function paperToDocx(
  doc: PaperDoc,
  style: RefStyle,
  scope: ExportScope = 'full',
  tpl?: TemplateStyle
): Promise<Buffer> {
  const fontSize = tpl?.fontSizePt ?? 12
  const lineHeight = tpl?.lineHeight ?? 1.75
  const marginMm = tpl?.marginMm ?? 22
  const margin = Math.round(marginMm * 56.6929)
  const numbers = numberCitations(doc)
  const citeLabel = makeCiteLabeler(doc, style, numbers)
  const blocks: string[] = []
  const ctx: DocxCtx = { media: [], fig: 0, tbl: 0 }
  const refMap = paperCrossRefMap(doc)

  if (scope !== 'refs') {
    if (scope === 'full' && (doc.cover || doc.coverInfo?.enabled)) blocks.push(...coverXml(doc))
    blocks.push(p(doc.title, 'Title'))
    if (doc.author || doc.affiliation) {
      blocks.push(p([doc.author, doc.affiliation].filter(Boolean).join('　'), 'Byline'))
    }
    if (doc.abstract.trim()) blocks.push(await richParagraph(`**摘要**　${doc.abstract.trim()}`))
    if (doc.keywords.length) blocks.push(await richParagraph(`**关键词**　${doc.keywords.join('；')}`))
    if (doc.toc) blocks.push(...tocXml())
    for (const sec of doc.sections) {
      const headingStyle = sec.level === 1 ? 'Heading1' : sec.level === 2 ? 'Heading2' : 'Heading3'
      blocks.push(p(sec.title, headingStyle))
      if (sec.content.trim()) {
        blocks.push(
          ...(await blocksToDocx(
            resolvePaperImages(
              renderCitations(resolvePaperRefs(sec.content.trim(), refMap), numbers, citeLabel)
            ),
            ctx
          ))
        )
      }
    }
  }

  if (scope !== 'body') {
    const refs = refLines(doc, style)
    if (refs.length) {
      blocks.push(p('参考文献', 'Heading1'))
      for (const line of refs) blocks.push(p(line, 'RefItem'))
    }
  }

  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
<w:body>
${blocks.join('\n')}
<w:sectPr><w:footerReference w:type="default" r:id="rId2"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="${margin}" w:right="${margin}" w:bottom="${margin}" w:left="${margin}" w:header="851" w:footer="992" w:gutter="0"/></w:sectPr>
</w:body>
</w:document>`

  return zipStore([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes(ctx.media), 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(ROOT_RELS, 'utf8') },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(docRels(ctx.media), 'utf8') },
    { name: 'word/document.xml', data: Buffer.from(document, 'utf8') },
    { name: 'word/styles.xml', data: Buffer.from(stylesXml(fontSize, lineHeight, tpl?.fontFamily), 'utf8') },
    { name: 'word/settings.xml', data: Buffer.from(SETTINGS, 'utf8') },
    { name: 'word/footer1.xml', data: Buffer.from(FOOTER, 'utf8') },
    ...ctx.media.map((m) => ({ name: `word/media/${m.name}`, data: m.data }))
  ])
}

/** 导出文件名后缀与筛选描述 */
export function formatMeta(format: ExportFormat): { ext: string; label: string; suffix: string } {
  switch (format) {
    case 'docx':
      return { ext: 'docx', label: 'Word 文档', suffix: 'Word' }
    case 'pdf':
      return { ext: 'pdf', label: 'PDF', suffix: 'PDF' }
    case 'tex':
      return { ext: 'tex', label: 'LaTeX', suffix: 'LaTeX' }
    case 'bib':
      return { ext: 'bib', label: 'BibTeX', suffix: 'BibTeX' }
    default:
      return { ext: 'md', label: 'Markdown', suffix: 'Markdown' }
  }
}

export type { PaperRef }
