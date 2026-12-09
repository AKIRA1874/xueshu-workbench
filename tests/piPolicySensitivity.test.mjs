import test from 'node:test'
import { sourceRoot, runTarget, assertTargetPass, assertTargetKilled } from './helpers/contextSensitivity.mjs'

const target = 'tests/piPolicyResources.test.mjs'
for (const [mutation, pattern] of [
  ['nested-policy', 'real QuickJS nested policy denial'],
  ['failed-store', 'real QuickJS nested policy denial'],
  ['readonly-whitelist', 'real QuickJS batch gives identical']
]) {
  test(`F-02 policy regression rejects isolated old-implementation mutant: ${mutation}`, { timeout: 100000 }, () => {
    assertTargetPass(runTarget(sourceRoot, target, pattern), pattern)
    assertTargetKilled(runTarget(sourceRoot, target, pattern, { PI_POLICY_MUTATION: mutation }), pattern)
  })
}
