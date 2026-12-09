import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import ts from 'typescript'
import { resolveInstalledDataRoot } from '../scripts/verify-pi-installed-delivery.mjs'

const source = await readFile(new URL('../src/main/paths.ts', import.meta.url), 'utf8')
const compiled = ts.transpileModule(source.replace(/^import .*$/gm, '').replace(/\bexport /g, ''),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
const appData = path.resolve('build/installed-path-fixture/profile/AppData/Roaming')
const pointer = path.join(appData, '黑猫', 'data-path.txt')
const options = { exe: path.resolve('build/installed-path-fixture/program/黑猫.exe'), appData, pointer,
  pointerBytes: Buffer.from(path.resolve('build/installed-path-fixture/business-data')) }

test('installed normal-path check executes the actual resolver without business data reads or writes', () => {
  const result = resolveInstalledDataRoot(compiled, options)
  assert.equal(result.resolved, options.pointerBytes.toString('utf8'))
  assert.equal(result.pointerReads, 1)
  assert.equal(result.businessDataReads, 0)
  assert.equal(result.filesystemWrites, 0)
})

test('installed normal-path check rejects a resolver that substitutes the default root', () => {
  const changed = compiled.replace('let target = saved;', 'let target = defaultDataRoot();')
  assert.notEqual(changed, compiled)
  assert.throws(() => resolveInstalledDataRoot(changed, options), /Expected values to be strictly equal/)
})

test('installed normal-path check rejects reads outside the formal pointer', () => {
  const changed = compiled.replace('readFileSync(dataPointerPath(),', 'readFileSync(path.join(dataPointerPath(), "config.json"),')
  assert.notEqual(changed, compiled)
  assert.throws(() => resolveInstalledDataRoot(changed, options), /Normal path did not consult|Expected values to be strictly equal/)
})

test('installed normal-path check cannot run pointer writes or application startup', () => {
  const changed = compiled.replace('let target = saved;', 'writeDataPointer(saved); let target = saved;')
  assert.notEqual(changed, compiled)
  assert.throws(() => resolveInstalledDataRoot(changed, options), /writeDataPointer is not defined/)
})
