import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { cloneForSensitivity, mutateExactly, runTarget, outputOf, assertTargetPass, assertTargetKilled } from './helpers/contextSensitivity.mjs'
import { runH01Sensitivity } from './helpers/h01Sensitivity.mjs'

const cases = [
  { name: 'A-01 budget guard', file: 'src/engine/session.ts',
    before: 'return Boolean(this.budgetStop || (this.taskBudget && (this.taskBudget.requests >= this.cfg.runtime.maxTurns || budgetTokens(this.taskBudget) >= this.cfg.runtime.tokenBudget)))',
    after: 'return false', testFile: 'tests/taskRuntimeIntegration.test.mjs', pattern: 'A-01 real request settlement stops a long tool task' },
  { name: 'A-07 mutable active owner', file: 'src/main/index.ts',
    before: 'const res = await writeSession({ ...next, rev: owner.rev }, owner.rev)',
    after: 'const res = await writeSession({ ...next, messages: session.messages, rev: owner.rev }, owner.rev)',
    testFile: 'tests/sessionOwnership.test.mjs', pattern: 'A-07 queued writes capture' },
  { name: 'A-04 stale queue mode closure', file: 'src/renderer/src/App.tsx',
    before: '[input, busy, queueMode, attachments, title, ensureSession, mentionRefs, snippets, beginProjectionTurn]',
    after: '[input, busy, attachments, title, ensureSession, mentionRefs, snippets, beginProjectionTurn]',
    testFile: 'tests/taskControls.test.mjs', pattern: 'A-04 actual App send callback observes mode change' }
]

test('F-02 task regressions reject isolated budget, owner and stale-mode defect injections', { timeout: 300000 }, async () => {
  for (const scenario of cases) {
    const clone = await cloneForSensitivity(scenario.testFile)
    try {
      assertTargetPass(runTarget(clone, scenario.testFile, scenario.pattern), scenario.pattern)
      await mutateExactly(clone, scenario.file, scenario.before, scenario.after)
      const mutant = runTarget(clone, scenario.testFile, scenario.pattern)
      assertTargetKilled(mutant, scenario.pattern)
      assert.doesNotMatch(outputOf(mutant), /ReferenceError|TypeError/, 'a missing fixture dependency must not count as a business regression kill')
      if (scenario.name === 'A-04 stale queue mode closure') {
        assert.match(outputOf(mutant), /operator: ['"]deepStrictEqual['"]/, 'stale queue mode must fail at the actual API call assertion')
        assert.match(outputOf(mutant), /steer/)
        assert.match(outputOf(mutant), /follow/)
      }
      console.log(`SENSITIVITY ${scenario.name}: positive control passed; target defect killed`)
    } finally {
      await fs.rm(clone, { recursive: true, force: true })
    }
  }
})

const h01Cases = [
  {
    name: 'memory-only rewind skips SDK authority',
    file: 'src/engine/session.ts',
    before: '    persistPiBranch(this.historyManager, target.parentId)\n    if (this.high) this.high.rebuildContext()\n    else this.agent.state.messages = this.historyManager.buildSessionContext().messages',
    after: '    this.agent.state.messages = msgs.slice(0, cut) as typeof this.agent.state.messages',
    testFile: 'tests/taskMainIpc.test.mjs',
    pattern: 'Pi actual rewind commits a durable branch before UI, retains abandoned entries and sends only the selected prefix',
    assertion: 'assert.doesNotMatch(JSON.stringify(rewound.messages), /PI_TWO_|PI_THREE_/)',
    operator: 'doesNotMatch',
    diagnostic: /expected to not match the regular expression \/PI_TWO_\|PI_THREE_\//
  },
  {
    name: 'terminal UI projection drops assistant body',
    file: 'src/shared/transcriptUi.ts',
    before: '        content: textOfContent(m.content),\n        tools: calls.map',
    after: "        content: '',\n        tools: calls.map",
    testFile: 'tests/taskMainIpc.test.mjs',
    pattern: 'Pi actual new/send/activate uses durable SDK history and a single metadata-only Store projection',
    assertion: "assert.match(JSON.stringify(raw.ui), /PI_MAIN_FINAL/, 'IPC completion must publish the final UI after SDK history commits')",
    operator: 'match',
    diagnostic: /IPC completion must publish the final UI after SDK history commits/
  }
]

for (const scenario of h01Cases) {
  test(`H01 production sensitivity: ${scenario.name}`, { timeout: 180000 }, async () => {
    // No fixture mutation or alternate implementation: both controls and the
    // mutant execute the same existing production regression in a source copy.
    await runH01Sensitivity(scenario)
  })
}
