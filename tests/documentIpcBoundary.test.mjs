import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const root = new URL('../', import.meta.url)
const source = (relativePath) => readFile(new URL(relativePath, root), 'utf8')

test('H-05 document facade retains its public interface and composes typed paper/translation boundaries', async () => {
  const [main, facade, paper, generation, exports, translation, imports] = await Promise.all([
    'index', 'documentIpc', 'paperIpc', 'paperGenerationIpc', 'paperExportIpc', 'translationIpc', 'translationImportIpc'
  ].map((name) => source(`src/main/${name}.ts`)))

  assert.match(facade, /export interface DocumentIpcDependencies/)
  assert.match(facade, /export function registerDocumentIpc\(deps: DocumentIpcDependencies\)/)
  assert.match(main, /registerDocumentIpc\(\{/)
  assert.doesNotMatch(main, /ipcMain\.handle\(\s*['"](?:paper|translate|docs):/)
  assert.doesNotMatch(main, /\b(?:newPaperDoc|savePaper|saveDoc|confirmDocumentTaskSaved)\(/)
  assert.match(facade, /const jobs = deps\.documentJobs \?\? new DocumentJobs\(/)
  assert.match(facade, /const domains = \{ \.\.\.deps, documentJobs: jobs \}/)
  assert.match(facade, /registerPaperIpc\(domains\)/)
  assert.match(facade, /registerTranslationIpc\(domains\)/)
  assert.match(facade, /'documentJobs:list'/)
  assert.match(facade, /'documentJobs:cancel'/)
  assert.doesNotMatch(facade, /ipc\.handle\(\s*['"](?:paper|translate|docs|ocr|file|templates):/)
  assert.match(facade, /'tasks:documentSaved'/)

  for (const [text, name] of [[paper, 'Paper'], [generation, 'PaperGeneration'], [exports, 'PaperExport'],
    [translation, 'Translation'], [imports, 'TranslationImport']]) {
    assert.match(text, new RegExp(`export interface ${name}IpcDependencies extends Pick<DocumentIpcDependencies,`))
    assert.match(text, new RegExp(`export function register${name}Ipc\\(deps: ${name}IpcDependencies\\)`))
  }
  assert.match(paper, /registerPaperGenerationIpc\(deps\)/)
  assert.match(paper, /registerPaperExportIpc\(deps\)/)
  assert.match(translation, /registerTranslationImportIpc\(deps\)/)
  assert.doesNotMatch(paper + generation + exports, /from ['"]\.\/(?:translateDocs|translationService|translationIpc)['"]/)
  assert.doesNotMatch(translation + imports, /from ['"]\.\/(?:paper|paperIpc|exportPaper)['"]/)
  assert.doesNotMatch(generation, /\b(?:BrowserWindow|showOpenDialog|showSaveDialog|allowRead|isReadAllowed)\b/)
  assert.doesNotMatch(facade + paper + generation + exports + translation + imports, /import \{[^}]*\b(?:dataDir|newDocId)\b[^}]*\} from ['"]\.\/(?:config|translateDocs)['"]/)

  const expected = [
    [paper, ['paper:save', 'paper:check', 'paper:sources', 'templates:save']],
    [generation, ['paper:write', 'paper:abort', 'paper:facts', 'paper:ask']],
    [exports, ['paper:previewHtml', 'paper:export', 'paper:exportTo']],
    [translation, ['docs:save', 'translate:run', 'translate:subset', 'translate:export']],
    [imports, ['translate:import', 'file:readBinary', 'ocr:file', 'ocr:image']]
  ]
  for (const [text, channels] of expected) for (const channel of channels) {
    assert.ok(text.includes(`'${channel}'`), `missing domain handler ${channel}`)
  }
})
