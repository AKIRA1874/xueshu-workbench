import { promises as fs } from 'node:fs'
import test from 'node:test'
import { cloneForSensitivity, mutateExactly, runTarget, assertTargetPass, assertTargetKilled } from './helpers/contextSensitivity.mjs'

const scenarios = [
  {
    name: 'A-04 partial-undo baseline regression', file: 'src/main/checkpointStore.ts',
    before: 'before: backup,\n        after: next,', after: 'before: current,\n        after: next,',
    testFile: 'tests/checkpoints.test.mjs', pattern: 'A-04 部分撤销后再全部撤销'
  },
  {
    name: 'A-05 binary restore regression', file: 'src/main/checkpointStore.ts',
    before: 'await writeBytesAtomic(change.path, backupBytes, { bak: false })',
    after: "await writeTextAtomic(change.path, backupBytes.toString('utf-8'), { bak: false })",
    testFile: 'tests/checkpoints.test.mjs', pattern: 'A-05 撤销 update 按字节恢复'
  },
  {
    name: 'A-01 appearance-setting session regression', file: 'src/main/sessionLifecycle.ts',
    before: "if (impact === 'keep') return { action: 'keep', session }",
    after: '/* appearance settings incorrectly fall through to the real rebuild path */',
    testFile: 'tests/chatSession.test.mjs', pattern: 'A-01 外观类设置不重建会话'
  },
  {
    name: 'A-03 resumed-text overwrite regression', file: 'src/shared/paperText.ts',
    before: '  if (!a) return cleaned\n  if (!cleaned) return a', after: '  return cleaned\n  if (!cleaned) return a',
    testFile: 'tests/paperWriter.test.mjs', pattern: 'B-02 / A-03 续写：按「还差多少字」规划'
  }
]

test('H-01 sensitivity: regression tests pass on source, then fail on isolated defect mutants', { timeout: 360000 }, async () => {
  for (const scenario of scenarios) {
    const clone = await cloneForSensitivity(scenario.testFile)
    try {
      assertTargetPass(runTarget(clone, scenario.testFile, scenario.pattern), scenario.pattern)
      await mutateExactly(clone, scenario.file, scenario.before, scenario.after)
      assertTargetKilled(runTarget(clone, scenario.testFile, scenario.pattern), scenario.pattern)
      console.log(`SENSITIVITY ${scenario.name}: positive control passed; target defect killed`)
    } finally {
      await fs.rm(clone, { recursive: true, force: true })
    }
  }
})
