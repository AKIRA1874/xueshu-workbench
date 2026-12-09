import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { extractFile, uncache } from '@electron/asar'
import { auditPiPackage } from './verify-pi-package.mjs'
import { inspectProgram } from './verify-packaged-pointer-isolation.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')

async function applicationFiles(root, relative = '') {
  const files = []
  for (const entry of await fs.readdir(path.join(root, relative), { withFileTypes: true })) {
    const file = path.join(relative, entry.name)
    assert.ok(!entry.isSymbolicLink(), `Linked application asset: ${file}`)
    if (entry.isDirectory()) files.push(...await applicationFiles(root, file))
    else {
      assert.ok(entry.isFile(), `Unsupported application asset: ${file}`)
      files.push(file)
    }
  }
  return files.sort()
}

// Execute only the installed path resolver and its declared dependencies. No
// startup, configuration, migration, credentials or business data is loaded.
export function resolveInstalledDataRoot(source, { exe, appData, pointer, pointerBytes }) {
  const ast = ts.createSourceFile('installed-main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const functions = new Map(), variables = new Map()
  for (const statement of ast.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name) functions.set(statement.name.text, statement.getText(ast))
    if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name)) variables.set(declaration.name.text, `var ${declaration.getText(ast)};`)
    }
  }
  const resolver = functions.get('dataRoot')
  assert.ok(resolver, 'Installed dataRoot resolver missing')
  const installName = resolver.match(/isInside\(target, (installRoot(?:\$\d+)?)\(\)\)/)?.[1]
  assert.ok(installName, 'Installed path dependency changed; review the resolver before accepting delivery')
  const names = ['localAppData', installName, 'defaultDataRoot', 'dataPointerPath', 'isInside', 'dataRoot']
  const selected = ['APP_DIR', 'DATA_POINTER', 'cachedDataRoot'].map(name => {
    assert.ok(variables.has(name), `Missing path constant: ${name}`)
    return variables.get(name)
  }).concat(names.map(name => {
    assert.ok(functions.has(name), `Missing path function: ${name}`)
    return functions.get(name)
  }))
  const reads = []
  const context = vm.createContext({
    path,
    process: { env: { LOCALAPPDATA: path.join(appData, '..', 'Local') } },
    app: { isPackaged: true, getPath(name) {
      assert.ok(['exe', 'appData', 'home'].includes(name), `Unexpected path access: ${name}`)
      return name === 'exe' ? exe : name === 'appData' ? appData : path.dirname(appData)
    } },
    readFileSync(file, encoding) {
      assert.equal(path.resolve(file), path.resolve(pointer), 'Resolver attempted to read outside the pointer')
      assert.equal(encoding, 'utf8')
      reads.push(path.resolve(file))
      return pointerBytes.toString('utf8')
    },
    existsSync(file) {
      assert.equal(path.resolve(file), path.parse(path.resolve(file)).root, 'Unexpected directory probe')
      return true
    },
  })
  const resolved = vm.runInContext(`${selected.join('\n')}\ndataRoot()`, context, { timeout: 1000 })
  assert.deepEqual(reads, [path.resolve(pointer)], 'Normal path did not consult the formal pointer exactly once')
  assert.equal(path.resolve(resolved), path.resolve(pointerBytes.toString('utf8').replace(/^\uFEFF/, '').trim()))
  return { resolved, mainPathFunctionsSha256: sha(Buffer.from(selected.join('\n'))), pointerReads: reads.length,
    businessDataReads: 0, filesystemWrites: 0, mode: 'installed resolver only; captured pointer bytes; startup not executed' }
}

export async function verifyInstalledDelivery({ installedExe, candidateExe, sourceRoot, baselineFile }) {
  for (const value of [installedExe, candidateExe, sourceRoot, baselineFile]) assert.ok(path.isAbsolute(value), 'Absolute paths required')
  const baseline = JSON.parse(await fs.readFile(baselineFile, 'utf8'))
  assert.equal(path.resolve(baseline.target), path.dirname(path.resolve(installedExe)), 'Target differs from reviewed installation')
  const pointer = baseline.formalPointer.path
  const before = await fs.readFile(pointer), beforeStat = await fs.stat(pointer, { bigint: true })
  assert.equal(sha(before), baseline.formalPointer.sha256, 'Formal pointer bytes differ from the installation baseline')
  assert.equal(beforeStat.mtimeNs.toString(), baseline.formalPointer.mtimeNs, 'Formal pointer timestamp differs from baseline')
  const candidateRoot = path.dirname(candidateExe), installedRoot = path.dirname(installedExe)
  const archive = path.join(installedRoot, 'resources', 'app.asar')
  const audit = await auditPiPackage(archive, { sourceRoot, compareArchive: path.join(candidateRoot, 'resources', 'app.asar') })
  const [candidate, installed] = await Promise.all([inspectProgram(candidateExe), inspectProgram(installedExe)])
  assert.equal(candidate.version, installed.version)
  assert.equal(candidate.exeSha256, installed.exeSha256, 'Installed executable differs from candidate')
  const assets = []
  const candidateFiles = await applicationFiles(candidateRoot)
  const installedFiles = await applicationFiles(installedRoot)
  const candidateSet = new Set(candidateFiles)
  const installerOnlyFiles = installedFiles.filter(file => !candidateSet.has(file))
  assert.deepEqual(installerOnlyFiles.sort(), ['Uninstall 黑猫.exe', 'uninstallerIcon.ico'].sort(), 'Unexpected installed files outside the candidate application')
  const installerAssets = await Promise.all(installerOnlyFiles.map(async file => {
    const bytes = await fs.readFile(path.join(installedRoot, file))
    assert.ok(bytes.length > 0, `Empty installer asset: ${file}`)
    return { file, bytes: bytes.length, sha256: sha(bytes) }
  }))
  for (const file of candidateFiles) {
    const [expected, actual] = await Promise.all([fs.readFile(path.join(candidateRoot, file)), fs.readFile(path.join(installedRoot, file))])
    assert.equal(sha(actual), sha(expected), `Installed runtime asset differs: ${file}`)
    assets.push({ file: file.replaceAll('\\', '/'), bytes: actual.length, sha256: sha(actual) })
  }
  let normalPath
  try {
    normalPath = resolveInstalledDataRoot(extractFile(archive, path.normalize('out/main/index.js')).toString('utf8'),
      { exe: installedExe, appData: path.dirname(path.dirname(pointer)), pointer, pointerBytes: before })
  } finally { uncache(archive) }
  assert.equal(path.resolve(normalPath.resolved), path.resolve(baseline.normalDataRoot), 'Normal data root changed')
  const after = await fs.readFile(pointer), afterStat = await fs.stat(pointer, { bigint: true })
  assert.ok(before.equals(after), 'Verification changed formal pointer bytes')
  assert.equal(afterStat.mtimeNs, beforeStat.mtimeNs, 'Verification changed formal pointer timestamp')
  return { status: 'pass', verifiedAt: new Date().toISOString(), installedExe, candidateExe, baselineFile,
    version: installed.version, program: installed, audit, assets, installerAssets,
    formalPointer: { path: pointer, sha256: sha(after), size: after.length, mtimeNs: afterStat.mtimeNs.toString(), bytesUnchanged: true, timestampUnchanged: true },
    normalPath, previousProgramBackup: baseline.programBackup, realModelRequests: 0,
    limitations: ['Normal path is checked with extracted installed resolver; no startup against business data is performed.', 'Packaged process smoke and program rollback require their separate actual-process evidence.'] }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [installedExe, candidateExe, sourceRoot, baselineFile, ...extra] = process.argv.slice(2)
  assert.equal(extra.length, 0)
  console.log(JSON.stringify(await verifyInstalledDelivery({ installedExe, candidateExe, sourceRoot, baselineFile }), null, 2))
}
