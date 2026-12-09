import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPackage } from '@electron/asar'
import { auditPiPackage } from '../scripts/verify-pi-package.mjs'

async function fixture(t, change = async () => {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-pi-package-audit-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }))
  const source = path.join(root, 'source'), archive = path.join(root, 'app.asar')
  const put = async (file, text = 'isolated asset fixture\n') => {
    const target = path.join(source, file)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, text)
  }
  const metadata = { name: 'xueshu-workbench', version: '0.9.37', main: './out/main/index.js', dependencies: {} }
  for (const name of ['pi-ai', 'pi-agent-core', 'pi-coding-agent']) {
    const full = `@earendil-works/${name}`
    metadata.dependencies[full] = '1.7.0'
    await put(`node_modules/${full}/package.json`, JSON.stringify({ name: full, version: '1.7.0' }))
  }
  for (const file of [
    'out/main/index.js', 'out/main/utility/codemode.js', 'out/preload/index.mjs', 'out/renderer/index.html',
    'out/renderer/assets/index-fixture.js', 'out/renderer/assets/index-fixture.css',
    'node_modules/@earendil-works/pi-coding-agent/dist/index.js',
    'node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js',
    'node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js',
    'node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js',
    'node_modules/@earendil-works/pi-coding-agent/dist/core/resource-loader.js',
    'node_modules/@earendil-works/pi-coding-agent/dist/core/export-html/template.html',
    'node_modules/@earendil-works/pi-codemode/dist/runtime/worker.js', 'node_modules/quickjs-wasi/quickjs.wasm',
  ]) await put(file)
  await put('package.json', JSON.stringify(metadata))
  await change({ source, metadata, put })
  await createPackage(source, archive)
  return { root, source, archive, put }
}

test('Pi package audit reads real archive bytes and matches all built renderer/main/preload outputs', async (t) => {
  const { source, archive } = await fixture(t)
  const result = await auditPiPackage(archive, { sourceRoot: source, compareArchive: archive })
  assert.equal(result.ok, true)
  assert.equal(result.version, '0.9.37')
  assert.equal(result.buildFiles, 6)
  assert.equal(result.sourceOutputMatches, true)
  assert.equal(result.comparisonMatches, true)
  assert.equal(result.unexpectedApplicationContent, 0)
  assert.equal(result.realModelRequests, 0)
  assert.match(result.sha256, /^[a-f0-9]{64}$/)
})

test('Pi package audit rejects a missing SDK dependency instead of accepting build success', async (t) => {
  const { archive } = await fixture(t, ({ source }) => fs.rm(path.join(source, 'node_modules/@earendil-works/pi-coding-agent'), { recursive: true }))
  await assert.rejects(auditPiPackage(archive), /Expected exactly one packaged @earendil-works\/pi-coding-agent; found 0/)
})

test('Pi package audit rejects missing QuickJS runtime asset', async (t) => {
  const { archive } = await fixture(t, ({ source }) => fs.rm(path.join(source, 'node_modules/quickjs-wasi/quickjs.wasm')))
  await assert.rejects(auditPiPackage(archive), /Missing packaged asset: node_modules\/quickjs-wasi\/quickjs.wasm/)
})

test('Pi package audit rejects mismatched and duplicate SDK versions', async (t) => {
  const wrong = await fixture(t, ({ put }) => put('node_modules/@earendil-works/pi-ai/package.json', JSON.stringify({ name: '@earendil-works/pi-ai', version: '1.8.0' })))
  await assert.rejects(auditPiPackage(wrong.archive), /Packaged SDK version mismatch/)
  const duplicate = await fixture(t, ({ put }) => put('node_modules/other/node_modules/@earendil-works/pi-ai/package.json', JSON.stringify({ name: '@earendil-works/pi-ai', version: '1.7.0' })))
  await assert.rejects(auditPiPackage(duplicate.archive), /Expected exactly one packaged @earendil-works\/pi-ai; found 2/)
})

test('Pi package audit rejects application data and test configuration included in an archive', async (t) => {
  for (const file of ['data/config.json', 'tests/fixture-config.json', '.zcode/settings.json', '.env', 'out/renderer/config.json', 'out/main/data/session.js']) {
    const { archive } = await fixture(t, ({ put }) => put(file, '{"fixture":"never publish"}'))
    await assert.rejects(auditPiPackage(archive), /Unexpected application content in package/)
  }
})

test('Pi package audit rejects missing output files from source', async (t) => {
  const { source, archive, put } = await fixture(t)
  await put('out/renderer/assets/lazy-chunk.js', 'lazy chunk fixture\n')
  await assert.rejects(auditPiPackage(archive, { sourceRoot: source }), /Packaged build file set differs from source output/)
  const missing = await fixture(t)
  await missing.put('out/renderer/assets/lazy-chunk.js', 'lazy chunk fixture\n')
  const archiveEntries = await (await import('@electron/asar')).listPackage(missing.archive)
  assert.ok(!archiveEntries.includes('out/renderer/assets/lazy-chunk.js'))
  await assert.rejects(auditPiPackage(missing.archive, { sourceRoot: missing.source }), /Packaged build file set differs from source output/)
})
test('Pi package audit rejects stale source outputs and unequal installed archive bytes', async (t) => {
  const { source, archive, put } = await fixture(t)
  await put('out/main/index.js', 'different main output')
  await assert.rejects(auditPiPackage(archive, { sourceRoot: source }), /Packaged build differs from source output: out\/main\/index.js/)
  const binary = await fixture(t, ({ put }) => put('out/renderer/assets/font.woff2', 'original font fixture'))
  await binary.put('out/renderer/assets/font.woff2', 'changed font fixture')
  await assert.rejects(auditPiPackage(binary.archive, { sourceRoot: binary.source }), /Packaged build differs from source output: out\/renderer\/assets\/font.woff2/)
  const other = await fixture(t, ({ put }) => put('out/renderer/assets/index-fixture.js', 'different installed renderer'))
  await assert.rejects(auditPiPackage(archive, { compareArchive: other.archive }), /Installed and candidate archives differ/)
})
