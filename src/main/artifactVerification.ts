import { createHash } from 'node:crypto'
import { constants, promises as fs } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { cacheRoot, dataRoot, isInside, isInternalDataPath } from './paths.ts'
import type { ArtifactExpectation, ArtifactVerification } from '../shared/academicTypes.ts'

const require = createRequire(import.meta.url)
const normalize = (text: string): string => text.normalize('NFKC').replace(/\s+/gu, ' ').trim()
const checkAbort = (signal?: AbortSignal): void => { signal?.throwIfAborted() }
const samePath = (a: string, b: string): boolean => path.relative(a, b) === ''
const sensitivePath = (file: string): boolean => file.split(/[\\/]/).some((part) =>
  /^(?:\.env(?:\..*)?|\.ssh|\.aws|\.gnupg|\.netrc|\.npmrc|credentials?(?:\..*)?|secrets?(?:\..*)?|auth\.json|api[-_]?keys?(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?)$/i.test(part) ||
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i.test(part))

/** Reuse the application's data/cache boundary on both lexical and physical paths. */
async function controlledReadPath(file: string, workingDirectory: string, authorizedExportPath?: string): Promise<string> {
  const assertPublic = (target: string): void => {
    if (isInternalDataPath(target)) throw new Error('拒绝回读应用内部数据目录；文稿应通过领域服务访问')
    if (sensitivePath(target)) throw new Error('拒绝回读密钥、凭据或敏感文件')
  }
  assertPublic(file)
  const workspace = path.resolve(workingDirectory)
  // This option is host-only: authorize one exact save-dialog choice, never a directory or a model argument.
  const selected = typeof authorizedExportPath === 'string' && path.isAbsolute(authorizedExportPath) && samePath(file, path.resolve(authorizedExportPath))
  if (!isInside(file, workspace) && !selected) throw new Error('回读越界：只允许当前工作区或主线程明确选择的导出文件')
  const [actual, actualWorkspace, ...internalRoots] = await Promise.all([
    fs.realpath(file), fs.realpath(workspace),
    ...[dataRoot(), cacheRoot()].map((root) => fs.realpath(root).catch(() => root))
  ])
  assertPublic(actual)
  if (internalRoots.some((root) => isInside(actual, root))) throw new Error('拒绝经链接回读应用内部数据目录')
  if (selected ? !samePath(actual, file) : !isInside(actual, actualWorkspace)) throw new Error('拒绝经链接越过工作区或已授权导出路径')
  return actual
}

/** Read actual bytes, validate the container and compare nonempty content expectations. No shell is used. */
export async function verifyArtifact(input: {
  path: string
  expected: ArtifactExpectation
  workingDirectory: string
  /** Host-selected exact export file only. Never expose this field in model-facing tool arguments. */
  authorizedExportPath?: string
  signal?: AbortSignal
  maxBytes?: number
}): Promise<ArtifactVerification> {
  const file = path.resolve(input.workingDirectory, input.path)
  const format = path.extname(file).slice(1).toLowerCase()
  const result: ArtifactVerification = { ok: false, path: file, format, checks: [], scope: 'document-content' }
  try {
    checkAbort(input.signal)
    const expected = input.expected
    if (!expected || typeof expected !== 'object' || Array.isArray(expected)) throw new Error('必须提供内容核验期望')
    for (const field of ['includes', 'excludes'] as const) {
      const values = expected[field]
      if (values !== undefined && (!Array.isArray(values) || values.some((value) => typeof value !== 'string' || !normalize(value)))) {
        throw new Error(`${field} 必须为非空字符串数组；不能忽略无效断言`)
      }
    }
    if (expected.equals !== undefined && (typeof expected.equals !== 'string' || !normalize(expected.equals))) throw new Error('全文期望必须是非空字符串')
    if (expected.sha256 !== undefined && (typeof expected.sha256 !== 'string' || !/^[a-f\d]{64}$/i.test(expected.sha256))) throw new Error('SHA-256 期望必须是 64 位十六进制字符串')
    if (expected.tables !== undefined && (!Array.isArray(expected.tables) || expected.tables.some((table) => !table ||
      (table.sheet !== undefined && (typeof table.sheet !== 'string' || !table.sheet.trim())) ||
      !Array.isArray(table.rows) || !table.rows.length || table.rows.some((row) => !Array.isArray(row) || !row.length || row.some((cell) => typeof cell !== 'string')) ||
      !table.rows.some((row) => row.some((cell) => normalize(cell)))))) throw new Error('表格期望必须包含有效的行列字符串及非空内容')
    const textAssertions = expected.includes ?? []
    const tableAssertions = expected.tables ?? []
    if (!textAssertions.length && !normalize(expected.equals ?? '') && !expected.sha256 && !tableAssertions.length) {
      throw new Error('必须提供非空正文、表格或 SHA-256 期望；文件存在不算核验成功')
    }
    const actualPath = await controlledReadPath(file, input.workingDirectory, input.authorizedExportPath)
    if (!(await fs.lstat(actualPath)).isFile()) throw new Error('产物不是非空普通文件')
    const handle = await fs.open(actualPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    let bytes: Buffer
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size === 0) throw new Error('产物不是非空普通文件')
      const limit = Math.min(input.maxBytes ?? 32 * 1024 * 1024, 64 * 1024 * 1024)
      if (!Number.isSafeInteger(limit) || limit < 1 || stat.size > limit) throw new Error(`产物超过回读上限 ${limit} 字节`)
      if (!samePath(await controlledReadPath(file, input.workingDirectory, input.authorizedExportPath), actualPath)) throw new Error('回读路径在打开期间发生变化')
      const current = await fs.stat(actualPath)
      if (current.dev !== stat.dev || current.ino !== stat.ino) throw new Error('回读文件在打开期间发生替换')
      const chunks: Buffer[] = []
      let size = 0
      for (;;) {
        checkAbort(input.signal)
        const chunk = Buffer.alloc(Math.min(64 * 1024, limit + 1 - size))
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
        if (!bytesRead) break
        size += bytesRead
        if (size > limit) throw new Error('回读期间文件超过上限')
        chunks.push(chunk.subarray(0, bytesRead))
      }
      bytes = Buffer.concat(chunks, size)
      if (!samePath(await controlledReadPath(file, input.workingDirectory, input.authorizedExportPath), actualPath)) throw new Error('回读路径在读取期间发生变化')
    } finally { await handle.close() }
    result.sha256 = createHash('sha256').update(bytes).digest('hex')
    let text = ''
    let sheets: { name: string; rows: string[][] }[] = []
    if (format === 'docx') {
      // mammoth's own ZIP implementation avoids adding/installing a second archive dependency.
      const JSZip = createRequire(require.resolve('mammoth'))('jszip')
      const zip = await JSZip.loadAsync(bytes)
      const entries = Object.values(zip.files) as { name: string; _data?: { uncompressedSize?: number } }[]
      if (entries.length > 2000 || entries.reduce((sum, e) => sum + (e._data?.uncompressedSize ?? 0), 0) > 64 * 1024 * 1024) {
        throw new Error('DOCX 解压后体积或条目超过核验上限')
      }
      await JSZip.loadAsync(bytes, { checkCRC32: true })
      if (!zip.file('[Content_Types].xml') || !zip.file('word/document.xml')) throw new Error('不是有效 DOCX 容器')
      const xml = await zip.file('word/document.xml').async('string')
      if (!/<(?:\w+:)?document\b/.test(xml) || !/<(?:\w+:)?body\b/.test(xml)) throw new Error('DOCX 缺少正文结构')
      result.checks.push({ kind: 'zip', ok: true, detail: 'DOCX ZIP CRC 与正文入口有效' })
      checkAbort(input.signal)
      const mammoth = await import('mammoth')
      text = (await mammoth.extractRawText({ buffer: bytes })).value
    } else if (format === 'pdf') {
      // Parse the same immutable bytes used by the digest rather than reopening a mutable path.
      const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
      const task = pdfjs.getDocument({ data: new Uint8Array(bytes), useWorkerFetch: false, useSystemFonts: false })
      try {
        const doc = await task.promise
        if (doc.numPages > 500) throw new Error('PDF 超过 500 页核验上限')
        result.pages = doc.numPages
        const pages: string[] = []
        for (let index = 1; index <= doc.numPages; index++) {
          checkAbort(input.signal)
          const page = await doc.getPage(index)
          const content = await page.getTextContent()
          pages.push(content.items.map((item) => 'str' in item ? item.str : '').join(' '))
          page.cleanup()
        }
        text = pages.join('\n')
      } finally { await task.destroy() }
    } else if (['xlsx', 'xls', 'csv', 'tsv'].includes(format)) {
      const XLSX = await import('xlsx')
      const book = XLSX.read(bytes, { type: 'buffer', raw: true, cellFormula: false, FS: format === 'tsv' ? '\t' : undefined })
      sheets = book.SheetNames.map((name) => ({ name, rows: XLSX.utils.sheet_to_json<string[]>(book.Sheets[name], { header: 1, defval: '', raw: false })
        .map((row) => row.map(String)) }))
      text = sheets.map((sheet) => sheet.rows.map((row) => row.join('\t')).join('\n')).join('\n')
    } else if (['txt', 'md', 'tex', 'bib', 'json', 'html', 'xml'].includes(format)) {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (text.includes('\0')) throw new Error('文本含二进制 NUL 字符')
    } else {
      throw new Error(`不支持的内容核验格式：${format || '无扩展名'}；不执行 shell/OCR/脚本`)
    }
    checkAbort(input.signal)
    result.chars = text.length
    const actual = normalize(text)
    result.checks.push({ kind: 'nonempty-content', ok: Boolean(actual), detail: actual ? `回读 ${text.length} 字符` : '没有可核验正文（扫描件需另行 OCR）' })
    for (const value of textAssertions) result.checks.push({ kind: 'includes', ok: actual.includes(normalize(value)), detail: value })
    for (const value of expected.excludes ?? []) {
      if (!normalize(value)) throw new Error('排除期望不得为空')
      result.checks.push({ kind: 'excludes', ok: !actual.includes(normalize(value)), detail: value })
    }
    if (expected.equals !== undefined) result.checks.push({ kind: 'equals', ok: actual === normalize(expected.equals), detail: '规范化全文相等' })
    if (expected.sha256) result.checks.push({ kind: 'sha256', ok: /^[a-f\d]{64}$/i.test(expected.sha256) && result.sha256 === expected.sha256.toLowerCase(), detail: '文件字节 SHA-256 相等' })
    for (const table of tableAssertions) {
      const candidates = sheets.filter((sheet) => !table.sheet || sheet.name === table.sheet)
      const wanted = table.rows.map((row) => row.map((cell) => normalize(cell)))
      const matches = candidates.some((sheet) => sheet.rows.some((_row, start) => wanted.every((row, i) =>
        row.length === (sheet.rows[start + i]?.length ?? -1) && row.every((cell, j) => cell === normalize(sheet.rows[start + i][j])))))
      result.checks.push({ kind: 'table', ok: matches, detail: `${table.sheet ?? '任意工作表'}：连续 ${wanted.length} 行逐格比较` })
    }
    result.ok = result.checks.every((check) => check.ok)
    if (!result.ok) result.error = '产物内容与期望不匹配'
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error)
  }
  return result
}
