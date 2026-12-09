// H01-only harness: mutate isolated production source, require the exact business
// assertion to fail, and restore/re-run the same snapshot before deleting it.
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { sourceRoot, cloneForSensitivity, mutateExactly, runTarget, outputOf, assertTargetPass, assertTargetKilled } from './contextSensitivity.mjs'

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

async function fingerprint(root, testFile) {
  const hash = createHash('sha256')
  async function visit(relative) {
    const full = path.join(root, relative)
    const stat = await fs.stat(full)
    if (stat.isDirectory()) {
      for (const name of (await fs.readdir(full)).sort()) await visit(path.join(relative, name))
    } else {
      hash.update(relative.replaceAll('\\', '/')).update('\0').update(await fs.readFile(full)).update('\0')
    }
  }
  for (const relative of ['src', 'tests/helpers', testFile]) await visit(relative)
  return hash.digest('hex')
}

function reportRun(scenario, phase, run) {
  const output = outputOf(run)
  const counts = Object.fromEntries([...output.matchAll(/^# (tests|pass|fail|skipped) (\d+)\s*$/gm)].map((match) => [match[1], Number(match[2])]))
  console.log(`H01 ${JSON.stringify({ mutant: scenario.name, phase, status: run.status, ...counts })}`)
}

function assertBusinessFailure(run, scenario, assertionLine) {
  assertTargetKilled(run, scenario.pattern)
  const output = outputOf(run)
  for (const [key, expected] of [['tests', 1], ['pass', 0], ['fail', 1], ['cancelled', 0], ['skipped', 0]]) {
    assert.match(output, new RegExp(`^# ${key} ${expected}\\s*$`, 'm'), `H01 mutant must execute exactly its intended target: ${output}`)
  }
  assert.match(output, new RegExp(`operator: ['"]${escapeRegExp(scenario.operator)}['"]`), output)
  // A named test failing during harness/AST setup does not count. Its stack must
  // point at the intended disk/UI assertion in the unchanged production regression.
  assert.match(output, new RegExp(`${escapeRegExp(path.basename(scenario.testFile))}:${assertionLine}:\\d+`), output)
  assert.match(output, scenario.diagnostic, output)
  assert.doesNotMatch(output, /SyntaxError|ReferenceError|TypeError|ERR_MODULE_NOT_FOUND|fixture.*(?:missing|failed)|AST.*(?:missing|failed)|mutation anchor|assertion anchor|timed out/i)
}

export async function runH01Sensitivity(scenario) {
  const beforeCopy = await fingerprint(sourceRoot, scenario.testFile)
  const clone = await cloneForSensitivity(scenario.testFile)
  try {
    const afterCopy = await fingerprint(sourceRoot, scenario.testFile)
    const copied = await fingerprint(clone, scenario.testFile)
    assert.equal(afterCopy, beforeCopy, 'H01 source changed while copying; retry after source freeze (not a mutant kill)')
    assert.equal(copied, beforeCopy, 'H01 copied source differs from its baseline (not a mutant kill)')
    const source = await fs.readFile(path.join(clone, scenario.file), 'utf8')
    const targetSource = await fs.readFile(path.join(clone, scenario.testFile), 'utf8')
    assert.equal(targetSource.split(scenario.assertion).length - 1, 1, 'H01 assertion anchor must match exactly once')
    const assertionLine = targetSource.slice(0, targetSource.indexOf(scenario.assertion)).split('\n').length
    console.log(`H01 ${scenario.name} snapshot=${copied} cwd=${clone}`)
    console.log(`H01 command: ${JSON.stringify(process.execPath)} --experimental-strip-types --test --test-name-pattern ${JSON.stringify(scenario.pattern)} ${scenario.testFile}`)
    const baseline = runTarget(clone, scenario.testFile, scenario.pattern)
    reportRun(scenario, 'baseline', baseline)
    assertTargetPass(baseline, scenario.pattern)
    const newline = source.includes('\r\n') ? '\r\n' : '\n'
    await mutateExactly(clone, scenario.file, scenario.before.replaceAll('\n', newline), scenario.after.replaceAll('\n', newline))
    try {
      const mutant = runTarget(clone, scenario.testFile, scenario.pattern)
      reportRun(scenario, 'mutant', mutant)
      assertBusinessFailure(mutant, scenario, assertionLine)
      console.log(`H01 ${scenario.name} killed at ${scenario.testFile}:${assertionLine}; operator=${scenario.operator}; assertion=${scenario.assertion}`)
    } finally {
      await fs.writeFile(path.join(clone, scenario.file), source)
      assert.equal(await fingerprint(clone, scenario.testFile), copied, 'H01 restoration must restore the exact snapshot')
      const restored = runTarget(clone, scenario.testFile, scenario.pattern)
      reportRun(scenario, 'restored', restored)
      assertTargetPass(restored, scenario.pattern)
      console.log(`H01 ${scenario.name} isolatedSnapshotRestored=true`)
    }
  } finally {
    try {
      const atFinish = await fingerprint(sourceRoot, scenario.testFile)
      console.log(`H01 ${scenario.name} sourceStable=${atFinish === beforeCopy} sourceAtSnapshot=${beforeCopy} sourceAtFinish=${atFinish}`)
    } finally {
      await fs.rm(clone, { recursive: true, force: true })
    }
  }
}
