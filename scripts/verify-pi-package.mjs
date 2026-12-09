import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { extractFile, listPackage, statFile, uncache } from '@electron/asar'

const SDK_VERSION = '1.7.0'
const SDK_PACKAGES = ['pi-ai', 'pi-agent-core', 'pi-coding-agent']
const REQUIRED_ASSETS = [
  'out/main/index.js', 'out/main/utility/codemode.js', 'out/preload/index.mjs', 'out/renderer/index.html',
  'node_modules/@earendil-works/pi-coding-agent/dist/index.js',
  'node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js',
  'node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js',
  'node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js',
  'node_modules/@earendil-works/pi-coding-agent/dist/core/resource-loader.js',
  'node_modules/@earendil-works/pi-coding-agent/dist/core/export-html/template.html',
  'node_modules/@earendil-works/pi-codemode/dist/runtime/worker.js',
  'node_modules/quickjs-wasi/quickjs.wasm',
]
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** Reads archive metadata and bytes only; no packaged module or script is evaluated. */
export async function auditPiPackage(archive, { sourceRoot, compareArchive } = {}) {
  assert.ok(path.isAbsolute(archive), 'Provide an absolute app.asar path')
  if (sourceRoot) assert.ok(path.isAbsolute(sourceRoot), 'Provide an absolute source root')
  if (compareArchive) assert.ok(path.isAbsolute(compareArchive), 'Provide an absolute comparison archive')
  uncache(archive)
  try {
    const entries = listPackage(archive).map((entry) => entry.replaceAll('\\', '/').replace(/^\/+/, ''))
    const files = new Set(entries)
    for (const entry of entries) {
      assert.ok(entry === 'package.json' || entry === 'out' || entry.startsWith('out/') ||
        entry === 'node_modules' || entry.startsWith('node_modules/'), `Unexpected application content in package: ${entry}`)
    }
    const info = (file) => statFile(archive, path.join(...file.split('/')), false)
    const read = (file) => {
      assert.ok(files.has(file), `Missing packaged asset: ${file}`)
      const entry = info(file)
      assert.ok(!('link' in entry) && !('files' in entry), `Packaged asset is not a regular file: ${file}`)
      const bytes = extractFile(archive, path.join(...file.split('/')), false)
      assert.ok(bytes.length > 0, `Empty packaged asset: ${file}`)
      return bytes
    }
    const metadata = JSON.parse(read('package.json').toString('utf8'))
    assert.equal(metadata.name, 'xueshu-workbench', 'Unexpected packaged application')
    assert.equal(metadata.main, './out/main/index.js', 'Unexpected packaged main entry')
    const dependencies = {}
    for (const name of SDK_PACKAGES) {
      const fullName = `@earendil-works/${name}`
      assert.equal(metadata.dependencies?.[fullName], SDK_VERSION, `Unpinned packaged dependency: ${fullName}`)
      const locations = entries.filter((entry) => entry.endsWith(`/@earendil-works/${name}/package.json`))
      assert.equal(locations.length, 1, `Expected exactly one packaged ${fullName}; found ${locations.length}`)
      const dependency = JSON.parse(read(locations[0]).toString('utf8'))
      assert.equal(dependency.name, fullName)
      assert.equal(dependency.version, SDK_VERSION, `Packaged SDK version mismatch: ${fullName}`)
      dependencies[fullName] = dependency.version
    }
    const assets = Object.fromEntries(REQUIRED_ASSETS.map((file) => [file, digest(read(file))]))
    const builtFiles = entries.filter((entry) => entry.startsWith('out/') && !('files' in info(entry)))
    for (const file of builtFiles) {
      assert.ok(/^out\/(?:main|preload|renderer)\//.test(file) &&
        /\.(?:js|mjs|css|html|wasm|png|jpe?g|gif|svg|ico|woff2?|ttf)$/.test(file) &&
        !/(?:^|\/)(?:data|sessions|\.zcode|\.env)(?:\/|$)/.test(file), `Unexpected application content in package: ${file}`)
      read(file)
    }
    assert.ok(builtFiles.some((file) => /^out\/renderer\/assets\/index-.*\.js$/.test(file)), 'Missing renderer bundle')
    assert.ok(builtFiles.some((file) => /^out\/renderer\/assets\/index-.*\.css$/.test(file)), 'Missing renderer stylesheet')
    if (sourceRoot) {
      const sourcePackage = JSON.parse(await fs.readFile(path.join(sourceRoot, 'package.json'), 'utf8'))
      assert.equal(metadata.version, sourcePackage.version, 'Candidate version differs from source')
      const sourceFiles = []
      async function collect(relative) {
        for (const entry of await fs.readdir(path.join(sourceRoot, relative), { withFileTypes: true })) {
          const file = `${relative}/${entry.name}`
          assert.ok(!entry.isSymbolicLink(), `Linked source output: ${file}`)
          if (entry.isDirectory()) await collect(file)
          else if (entry.isFile() && !file.endsWith('.map')) sourceFiles.push(file)
          else assert.ok(entry.isFile(), `Unexpected source output: ${file}`)
        }
      }
      await collect('out')
      assert.deepEqual([...builtFiles].sort(), sourceFiles.sort(), 'Packaged build file set differs from source output')
      for (const file of builtFiles) {
        const expected = await fs.readFile(path.join(sourceRoot, ...file.split('/')))
        assert.equal(digest(read(file)), digest(expected), `Packaged build differs from source output: ${file}`)
      }
    }
    const archiveHash = digest(await fs.readFile(archive))
    if (compareArchive) assert.equal(digest(await fs.readFile(compareArchive)), archiveHash, 'Installed and candidate archives differ')
    return {
      ok: true, archive, version: metadata.version, sha256: archiveHash, dependencies,
      assets, buildFiles: builtFiles.length, sourceOutputMatches: sourceRoot ? true : null,
      comparisonMatches: compareArchive ? true : null, unexpectedApplicationContent: 0,
      realModelRequests: 0,
    }
  } finally { uncache(archive) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [archive, sourceRoot, compareArchive] = process.argv.slice(2)
  if (!archive) throw new Error('Usage: node scripts/verify-pi-package.mjs <absolute app.asar> [absolute source root] [absolute installed app.asar]')
  console.log(JSON.stringify(await auditPiPackage(archive, { sourceRoot, compareArchive }), null, 2))
}
