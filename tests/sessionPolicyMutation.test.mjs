import test from 'node:test'
import { promises as fs } from 'node:fs'
import { cloneForSensitivity, mutateExactly, runTarget, assertTargetPass, assertTargetKilled } from './helpers/contextSensitivity.mjs'

const testFile = 'tests/sessionPolicies.test.mjs'
const cases = [
  { name: 'budget', pattern: 'A01 current message', file: 'src/engine/session.ts',
    before: 'return Boolean(this.budgetStop || (this.taskBudget && (this.taskBudget.requests >= this.cfg.runtime.maxTurns || budgetTokens(this.taskBudget) >= this.cfg.runtime.tokenBudget)))',
    after: 'return this.turns >= this.cfg.runtime.maxTurns || this.totals.input + this.totals.output >= this.cfg.runtime.tokenBudget' },
  { name: 'nested', pattern: 'A06 nested disabled', file: 'src/pi/codemode.ts',
    before: 'if (host.execute) res = await host.execute(', after: 'if (false && host.execute) res = await host.execute(' }
]

for (const scenario of cases) {
  test(`F02 ${scenario.name} old failure mode is killed by the same actual ChatSession regression`, { timeout: 100000 }, async () => {
    const clone = await cloneForSensitivity(testFile)
    try {
      assertTargetPass(runTarget(clone, testFile, scenario.pattern), scenario.pattern)
      await mutateExactly(clone, scenario.file, scenario.before, scenario.after)
      assertTargetKilled(runTarget(clone, testFile, scenario.pattern), scenario.pattern)
    } finally {
      await fs.rm(clone, { recursive: true, force: true })
    }
  })
}
