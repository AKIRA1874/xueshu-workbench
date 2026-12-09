// Dedicated harness for the three policy/task/regression sensitivity suites.
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
export const outputOf = (run) => `${run.stdout ?? ''}\n${run.stderr ?? ''}`
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function runTarget(cwd, testFile, pattern, extraEnv = {}) {
  const env = { ...process.env }
  for (const key of ['NODE_TEST_CONTEXT', 'HEIMAO_POLICY_MUTANT', 'PI_POLICY_MUTATION', 'HEIMAO_FINALIZATION_MUTANT']) delete env[key]
  Object.assign(env, extraEnv)
  return spawnSync(process.execPath, ['--experimental-strip-types', '--test', '--test-name-pattern', pattern, testFile], {
    cwd, env, encoding: 'utf8', timeout: 45000, maxBuffer: 16 * 1024 * 1024, windowsHide: true
  })
}

export function assertTargetPass(run, pattern) {
  const output = outputOf(run)
  assert.ifError(run.error)
  assert.equal(run.signal, null, output)
  assert.equal(run.status, 0, `unmutated target failed\n${output}`)
  assert.match(output, new RegExp(`^ok \\d+ - [^\\r\\n]*${escapeRegExp(pattern)}`, 'm'), 'the positive control must execute its intended regression')
  assert.doesNotMatch(output, /^not ok /m)
}

export function assertTargetKilled(run, pattern) {
  const output = outputOf(run)
  assert.ifError(run.error)
  assert.equal(run.signal, null, output)
  assert.equal(run.status, 1, output)
  assert.match(output, new RegExp(`^not ok \\d+ - [^\\r\\n]*${escapeRegExp(pattern)}`, 'm'), output)
  assert.match(output, /(?:ERR_ASSERTION|AssertionError)/)
  assert.doesNotMatch(output, /SyntaxError|ERR_MODULE_NOT_FOUND|not a function|mutation anchor|in-memory mutant must match|timed out/i)
}

export async function cloneForSensitivity(testFile) {
  const clone = await fs.mkdtemp(path.join(sourceRoot, '.context-sensitivity-'))
  try {
    await fs.cp(path.join(sourceRoot, 'src'), path.join(clone, 'src'), { recursive: true })
    await fs.mkdir(path.join(clone, 'tests'))
    await fs.cp(path.join(sourceRoot, 'tests', 'helpers'), path.join(clone, 'tests', 'helpers'), { recursive: true })
    await fs.copyFile(path.join(sourceRoot, testFile), path.join(clone, testFile))
    return clone
  } catch (error) {
    await fs.rm(clone, { recursive: true, force: true })
    throw error
  }
}

export async function mutateExactly(clone, file, before, after) {
  const target = path.join(clone, file)
  const source = await fs.readFile(target, 'utf8')
  assert.equal(source.split(before).length - 1, 1, `mutation anchor must match exactly once: ${file}`)
  await fs.writeFile(target, source.replace(before, after))
}
