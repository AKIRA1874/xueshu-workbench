import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { MATRIX, SCHEMA, checkKey, testNamePattern, plan, options, parseEvents, evaluateTests, evaluateDisk, summarize, childEnvironment, runProcess, loadMerge } from '../scripts/pi-migration-matrix.mjs'

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const runner = path.join(repository, 'scripts/pi-migration-matrix.mjs')
const sha = (value) => createHash('sha256').update(value).digest('hex')
const guard = { installed: true, mode: 'all-network-denied', blockedNetworkOperations: [] }
const exited = { code: 0, signal: null, timedOut: false, error: null }
const sample = { kind: 'tests', file: 'fixture.test.mjs', names: ['selected assertion'], contract: 'fixture only' }
const event = (name, status = 'pass', extra = {}) => JSON.stringify({ type: status === 'fail' ? 'test:fail' : 'test:pass', data: { name, details: { duration_ms: 1 }, ...extra } }) + '\n'
async function temporary(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-matrix-runner-test-'))
  // Retain real reporter/guard/Job output for negative controls and unexpected failures.
  t.diagnostic(`retained matrix runner evidence: ${root}`)
  return root
}

// Dynamic selectors require both the exact source loop values and name template.
// A file or name prefix alone must never grant an exception to selector validation.
const dynamicSelectors = {
  'tests/piSessionUsageCompatibility.test.mjs': [
    {
      loop: 'for (const partialInactive of [false, true])',
      separator: ' {\n  ',
      template: "${partialInactive ? 'partial inactive history fallback' : 'complete official SDK statistics'} includes every charged entry across branches and compaction",
      names: [false, true].map((partial) => `${partial ? 'partial inactive history fallback' : 'complete official SDK statistics'} includes every charged entry across branches and compaction`)
    },
    {
      loop: "for (const missing of ['usage', 'cost'])",
      separator: ' {\n  ',
      template: 'valid legacy import missing assistant ${missing} reopens with finite totals and unchanged history bytes',
      names: ['usage', 'cost'].map((missing) => `valid legacy import missing assistant ${missing} reopens with finite totals and unchanged history bytes`)
    }
  ],
  'tests/transcriptUiConsistency.test.mjs': [{
    loop: 'for (const hasCanonicalUsage of [true, false])',
    template: "C15 canonical alignment replaces stale cached usage when SDK usage is ${hasCanonicalUsage ? 'present' : 'absent'}",
    names: [true, false].map((present) => `C15 canonical alignment replaces stale cached usage when SDK usage is ${present ? 'present' : 'absent'}`)
  }],
  'tests/rendererTaskControls.test.mjs': [
    {
      loop: "for (const scenario of ['timeout-close', 'abort-close', 'user-reply', 'foreign-session', 'foreign-task', 'failed-response', 'rejected-response'])",
      separator: ' {\n  ',
      template: 'C13 resume approval ownership and cleanup: ${scenario}',
      names: ['timeout-close', 'abort-close', 'user-reply', 'foreign-session', 'foreign-task', 'failed-response', 'rejected-response'].map((scenario) => `C13 resume approval ownership and cleanup: ${scenario}`)
    }
  ],
  'tests/mcpResourcesPolicy.test.mjs': [
    {
      loop: "for (const operation of ['ensure', 'closeAll', 'reconnect'])",
      template: 'E05 real MCP close rejection stays visible and retryable through ${operation}',
      names: ['ensure', 'closeAll', 'reconnect'].map(operation => `E05 real MCP close rejection stays visible and retryable through ${operation}`)
    },
    {
      loop: "for (const mode of ['normal', 'ignore-stdin'])",
      template: 'E05 production stdio ${mode} handshake, resource, reconnect and close leave no live server process',
      names: ['normal', 'ignore-stdin'].map(mode => `E05 production stdio ${mode} handshake, resource, reconnect and close leave no live server process`)
    }
  ],
  'tests/documentJobsViews.test.mjs': [
    {
      loop: "for (const timing of ['immediate unmount', 'delayed debounce', 'timer before render'])",
      separator: ' {\n  ',
      template: 'E-03 committed TranslateView output is not saved again (${timing})',
      names: [
        'E-03 committed TranslateView output is not saved again (immediate unmount)',
        'E-03 committed TranslateView output is not saved again (delayed debounce)',
        'E-03 committed TranslateView output is not saved again (timer before render)'
      ]
    }
  ],
  'tests/sessionMetadataIpc.test.mjs': [
    {
      loop: 'for (const switchModel of [false, true])',
      template: "metadata actual IPC/factory: first-turn automatic title → ${switchModel ? 'bridge-a to bridge-b → ' : ''}second send persists without CAS conflict",
      names: [false, true].map((switchModel) => `metadata actual IPC/factory: first-turn automatic title → ${switchModel ? 'bridge-a to bridge-b → ' : ''}second send persists without CAS conflict`)
    }
  ],
  'tests/piRuntimeAuth.test.mjs': [
    {
      loop: 'for (const stored of [false, true])',
      template: 'A05 real ModelRuntime missing host key never dispatches another account (stored credential=${stored})',
      names: [false, true].map((stored) => `A05 real ModelRuntime missing host key never dispatches another account (stored credential=${stored})`)
    }
  ],
  'tests/taskResourceProjection.test.mjs': [
    {
      loop: "for (const route of ['native', 'tool']) for (const change of ['disable', 'delete', 'edit', 'workspace'])",
      separator: ' {\n  ',
      template: 'C06 ${route} source stays out of requests after fresh process reopen and ${change}',
      names: [
        'C06 native source stays out of requests after fresh process reopen and disable',
        'C06 native source stays out of requests after fresh process reopen and delete',
        'C06 native source stays out of requests after fresh process reopen and edit',
        'C06 native source stays out of requests after fresh process reopen and workspace',
        'C06 tool source stays out of requests after fresh process reopen and disable',
        'C06 tool source stays out of requests after fresh process reopen and delete',
        'C06 tool source stays out of requests after fresh process reopen and edit',
        'C06 tool source stays out of requests after fresh process reopen and workspace'
      ]
    },
    {
      loop: "for (const route of ['native', 'load-tool'])",
      template: 'E02/C06 real SDK ${route} disabled resource leaves next request but remains in canonical history',
      names: ['native', 'load-tool'].map((route) => `E02/C06 real SDK ${route} disabled resource leaves next request but remains in canonical history`)
    },
    {
      loop: "for (const route of ['native', 'load-tool'])",
      template: 'C06 real SDK ${route} history cannot leak a loaded source into another workspace',
      names: ['native', 'load-tool'].map((route) => `C06 real SDK ${route} history cannot leak a loaded source into another workspace`)
    },
    {
      loop: "for (const policy of ['disabled', 'plan'])",
      template: 'E02 malicious native skill cannot reauthorize ${policy} write tools',
      names: ['disabled', 'plan'].map((policy) => `E02 malicious native skill cannot reauthorize ${policy} write tools`)
    },
    {
      loop: "for (const route of ['service', 'tool'])",
      template: 'C06 ${route} load rejects a generation change after reading the source',
      names: ['service', 'tool'].map((route) => `C06 ${route} load rejects a generation change after reading the source`)
    }
  ],
  'tests/taskHostComposition.test.mjs': [
    {
      loop: "for (const failure of ['construction', 'ready', 'event'])",
      template: 'A02 actual production factory ${failure} failure releases the SDK writer without legacy replay',
      names: ['construction', 'ready', 'event'].map((failure) => `A02 actual production factory ${failure} failure releases the SDK writer without legacy replay`)
    }
  ],
  'tests/piStreamSafety.test.mjs': [
    {
      loop: "for (const mode of ['available budget', 'exhausted budget', 'cancelled', 'disposed'])",
      template: 'C03 legacy cacheWarming=true has no background dispatch after ${mode}',
      names: ['available budget', 'exhausted budget', 'cancelled', 'disposed'].map(mode => `C03 legacy cacheWarming=true has no background dispatch after ${mode}`)
    },
    {
      loop: "for (const kind of ['error', 'throw'])",
      template: 'A05 provider ${kind} is clean before SDK history, UI, TaskRun, logs, trace and disk reopen',
      names: ['error', 'throw'].map(kind => `A05 provider ${kind} is clean before SDK history, UI, TaskRun, logs, trace and disk reopen`)
    }
  ],
  'tests/piSessionMigration.test.mjs': [
    {
      loop: "for (const level of [undefined, 'info', 'warn', 'error'])",
      template: "M12 legacy role notice ${level ?? 'default'} maps to official custom, preserves original hashes/input fingerprint, exports readable notice and safely rolls back",
      names: ['default', 'info', 'warn', 'error'].map((level) => `M12 legacy role notice ${level} maps to official custom, preserves original hashes/input fingerprint, exports readable notice and safely rolls back`)
    },
    {
      loop: "for (const patch of [{ content: {} }, { level: 'fatal' }, { timestamp: '102' }, { timestamp: null }, { timestamp: undefined }])",
      template: 'M12 malformed legacy notice ${JSON.stringify(patch)} refuses before import without changing source',
      names: [{ content: {} }, { level: 'fatal' }, { timestamp: '102' }, { timestamp: null }, { timestamp: undefined }].map((patch) => `M12 malformed legacy notice ${JSON.stringify(patch)} refuses before import without changing source`)
    },
    {
      loop: "for (const damage of ['truncated-object', 'trailing-partial-record'])",
      template: 'M12 damaged legacy tail ${damage} refuses conversion without backup replay and exports exact raw host',
      names: ['truncated-object', 'trailing-partial-record'].map((damage) => `M12 damaged legacy tail ${damage} refuses conversion without backup replay and exports exact raw host`)
    }
  ],
  'tests/piSessionRollback.test.mjs': [
    {
      loop: "for (const field of ['hostRev', 'hostSha256', 'sdkSha256', 'originalSha256'])",
      template: 'B07 rollback refuses stale reviewed ${field} without changing history',
      names: ['hostRev', 'hostSha256', 'sdkSha256', 'originalSha256'].map((field) => `B07 rollback refuses stale reviewed ${field} without changing history`)
    },
    {
      loop: "for (const mode of ['message', 'inactive-branch', 'branch-only', 'crash-suffix'])",
      template: 'B07 rollback refuses SDK ${mode}, even with a freshly exported matching hash',
      names: ['message', 'inactive-branch', 'branch-only', 'crash-suffix'].map((mode) => `B07 rollback refuses SDK ${mode}, even with a freshly exported matching hash`)
    },
    {
      loop: "for (const stage of ['preservation', 'host-stage', 'host-rename', 'after-rename'])",
      template: 'B07 rollback ${stage} fault is recoverable and reports durable commit honestly',
      names: ['preservation', 'host-stage', 'host-rename', 'after-rename'].map((stage) => `B07 rollback ${stage} fault is recoverable and reports durable commit honestly`)
    },
    {
      loop: "for (const kind of ['original', 'sdk', 'pending-runtime', 'ui-draft'])",
      template: 'B07 rollback refuses ${kind} corruption or unsupported state and preserves forensic bytes',
      names: ['original', 'sdk', 'pending-runtime', 'ui-draft'].map((kind) => `B07 rollback refuses ${kind} corruption or unsupported state and preserves forensic bytes`)
    }
  ]
}
const dynamicDeclaration = (group) => `${group.loop}${group.separator ?? ' '}test(\`${group.template}\``
const h01Names = ['memory-only rewind skips SDK authority', 'terminal UI projection drops assistant body']
const h01Declaration = 'for (const scenario of h01Cases) {\n  test(`H01 production sensitivity: ${scenario.name}`'
const hasH01Selector = (file, source, name) => file === 'tests/taskRegressionSensitivity.test.mjs' &&
  h01Names.some((value) => name === `H01 production sensitivity: ${value}`) && source.includes(h01Declaration) &&
  JSON.stringify([...source.matchAll(/^    name: '([^'\r\n]+)'/gm)].map((match) => match[1])) === JSON.stringify(h01Names)
const staticSelectors = (source) => [...source.matchAll(/^\s*test\('([^'\r\n]+)'/gm)].map((match) => match[1])
const c05Names = [
  'C05 failed Pi ownership handoff rejects the waiting first send without fallback or provider dispatch',
  'C05 actual Pi permission rebuild holds writer ownership until first-send admission adopts the replacement'
]
const c05Declaration = `for (const fail of [false, true]) test(fail\n  ? '${c05Names[0]}'\n  : '${c05Names[1]}',`
const hasC05Selector = (file, source, name) => file === 'tests/sessionMetadataIpc.test.mjs' &&
  c05Names.includes(name) && source.includes(c05Declaration)
const hasSelector = (file, source, name) => staticSelectors(source).includes(name) || hasH01Selector(file, source, name) || hasC05Selector(file, source, name) ||
  (dynamicSelectors[file] ?? []).some((group) => group.names.includes(name) && source.includes(dynamicDeclaration(group)))

// Reading selector definitions here only prevents typo regressions. It is NOT
// scenario execution evidence, and does not get used by the production runner.
test('matrix declares all 24 inputs, explicit assertion selectors, seven real disk cases and delivery handoffs', async () => {
  assert.deepEqual(MATRIX.map((row) => row.id), Array.from({ length: 24 }, (_, index) => `M-${String(index + 1).padStart(2, '0')}`))
  const diskCases = new Set()
  for (const row of MATRIX) {
    assert.ok(row.input && row.title)
    if (row.handoff) { assert.equal(row.handoff.status, 'pending'); assert.ok(row.handoff.requiredEvidence.length >= 4) }
    else assert.ok(row.checks.length > 0)
    for (const check of row.checks) {
      assert.ok(check.contract)
      if (check.kind === 'disk') { diskCases.add(check.id); continue }
      const source = await fs.readFile(path.join(repository, check.file), 'utf8')
      assert.ok(check.names.length)
      for (const name of check.names) {
        assert.ok(hasSelector(check.file, source, name), `${row.id}: stale or misspelled selector: ${check.file}: ${name}`)
      }
    }
  }
  assert.equal(diskCases.size, 7)
  assert.equal(MATRIX.find((row) => row.id === 'M-23').checks.length, 0)
  assert.ok(MATRIX.find((row) => row.id === 'M-24').handoff.reason.includes('程序回退'))
})

test('dynamic selectors require the exact source template and enumerated values, never a file-wide exception', async () => {
  for (const [file, groups] of Object.entries(dynamicSelectors)) {
    const source = await fs.readFile(path.join(repository, file), 'utf8')
    for (const group of groups) {
      const declaration = dynamicDeclaration(group)
      assert.ok(source.includes(declaration), `${file}: dynamic declaration changed: ${declaration}`)
      const changedTemplate = source.replace(declaration, declaration.replace(group.template, `${group.template} changed`))
      const changedValues = source.replace(declaration, declaration.replace(group.loop, group.loop.replace(/ of \[.*\]/, ' of []')))
      for (const name of group.names) {
        assert.equal(hasSelector(file, source, name), true, `${file}: ${name}`)
        assert.equal(hasSelector(file, changedTemplate, name), false, 'template drift must invalidate the selector')
        assert.equal(hasSelector(file, changedValues, name), false, 'enumeration drift must invalidate the selector')
        assert.equal(hasSelector(file, source, `${name} misspelled`), false)
        assert.equal(hasSelector('tests/unrelated.test.mjs', source, name), false)
      }
      const unknownValue = group.template.replace(/\$\{[^}]+\}/, 'unlisted-value')
      assert.equal(hasSelector(file, source, unknownValue), false, 'unlisted values must not pass by prefix')
      for (const [literal] of group.loop.matchAll(/'[^']+'/g)) {
        const changedValue = source.replace(declaration, declaration.replace(group.loop, group.loop.replace(literal, "'unlisted-value'")))
        assert.ok(group.names.every((name) => !hasSelector(file, changedValue, name)), `${file}: changed value ${literal} must invalidate the group`)
      }
    }
    assert.equal(hasSelector(file, source, 'nonexistent selector in an otherwise supported file'), false)
  }
})

test('C05 conditional selectors require the exact boolean loop and both literal branches', async () => {
  const file = 'tests/sessionMetadataIpc.test.mjs', source = await fs.readFile(path.join(repository, file), 'utf8')
  assert.ok(source.includes(c05Declaration))
  for (const name of c05Names) {
    assert.equal(hasSelector(file, source, name), true)
    assert.equal(hasSelector(file, source, name + ' stale'), false)
    assert.equal(hasSelector('tests/unrelated.test.mjs', source, name), false)
    for (const altered of [c05Declaration.replace('[false, true]', '[false]'), c05Declaration.replace('test(fail', 'test(!fail'),
      ...c05Names.map(branch => c05Declaration.replace(branch, branch + ' changed'))]) {
      assert.equal(hasSelector(file, source.replace(c05Declaration, altered), name), false)
    }
  }
  const expected = [...c05Names, ...staticSelectors(source).filter(name => name.startsWith('C05 '))]
  const row = MATRIX.find(row => row.id === 'M-10')
  const metadata = row.checks.find(check => check.file === file)
  assert.equal(expected.length, 6)
  assert.deepEqual([...metadata.names].sort(), expected.sort())
  const lifecycle = row.checks.find(check => check.file === 'tests/sessionLifecycle.test.mjs')
  assert.deepEqual(lifecycle.names, ['main deferred migration observes a new round and retries with its latest history',
    'C05 pending configuration handoff holds continue admission until replacement publication'])
  assert.equal(lifecycle.modelKind, 'tool-only')
  for (const check of [metadata, lifecycle]) for (const name of check.names) {
    assert.deepEqual(MATRIX.filter(item => item.checks.some(entry => entry.file === check.file && entry.names.includes(name))).map(item => item.id), ['M-10'])
  }
})

test('matrix selects rewind and navigation disk failures, all D05 contracts, 18 view tests, production MCP and host composition contracts and 23 rollback tests', async () => {
  const check = (id, file) => {
    const matches = MATRIX.find((row) => row.id === id).checks.filter((entry) => entry.file === `tests/${file}.test.mjs`)
    assert.equal(matches.length, 1, `${id}: expected one ${file} contract`)
    return matches[0]
  }
  const c13File = 'tests/rendererTaskControls.test.mjs', c13Source = await fs.readFile(path.join(repository, c13File), 'utf8')
  const c13Names = [...staticSelectors(c13Source).filter((name) => name.startsWith('C13 ')), ...dynamicSelectors[c13File].flatMap((group) => group.names)]
  assert.equal(c13Names.length, 8)
  const resume = check('M-22', 'rendererTaskControls')
  const c15SidebarNames = staticSelectors(c13Source).filter((name) => name.startsWith('C15 App Sidebar '))
  assert.equal(c15SidebarNames.length, 5)
  assert.deepEqual([...resume.names].sort(), ['E-02 恢复期间done/run终态先到不丢结果，返回后不复活busy且保持原TaskRun', ...c13Names, ...c15SidebarNames].sort())
  assert.equal(MATRIX.find((row) => row.id === 'M-22').checks.length, 5, 'C13 extends the existing renderer check without adding a check group')
  assert.equal(resume.modelKind, 'tool-only')
  for (const name of c13Names) assert.deepEqual(MATRIX.filter((row) => row.checks.some((entry) => entry.file === c13File && entry.names.includes(name))).map((row) => row.id), ['M-22'])
  assert.ok(check('M-02', 'piRequestBudgetIntegration').names.includes('M02 production rewind restores SDK leaf, JSONL and host state after partial disk append failure'))
  assert.ok(check('M-03', 'piRequestBudgetIntegration').names.includes('B05 SDK append failure rolls back both pure navigation and a validated summary before writer commit'))
  const summarySource = await fs.readFile(path.join(repository, 'tests/academicSummaryContract.test.mjs'), 'utf8')
  const d05 = staticSelectors(summarySource).filter((name) => name.startsWith('D05 '))
  assert.equal(d05.length, 4)
  assert.ok(d05.includes('D05 cancellation rejects a late successful provider reply before the SDK can switch nodes'))
  const m03 = check('M-03', 'academicSummaryContract'), m05 = check('M-05', 'academicSummaryContract')
  for (const selected of [m03, m05]) assert.deepEqual([...selected.names].sort(), [...d05].sort())
  assert.equal(checkKey(m03), checkKey(m05), 'M03/M05 must reuse the same D05 check')
  assert.equal(plan(['M-03', 'M-05']).checks.filter((entry) => entry.file === m03.file).length, 1)
  const deadline04 = check('M-04', 'sdkCompactionDeadline'), deadline05 = check('M-05', 'sdkCompactionDeadline')
  const deadlineNames = staticSelectors(await fs.readFile(path.join(repository, deadline04.file), 'utf8'))
  assert.deepEqual(deadlineNames, ['D01 real SDK compaction provider deadline preserves disk history and reopens without replay or a false checkpoint'])
  for (const selected of [deadline04, deadline05]) {
    assert.deepEqual(selected.names, deadlineNames)
    assert.equal(selected.modelKind, 'fakeModel-stream-substitute')
  }
  assert.equal(checkKey(deadline04), checkKey(deadline05))
  assert.equal(plan(['M-04', 'M-05']).checks.filter((entry) => entry.file === deadline04.file).length, 1)

  for (const [id, file, count, modelKind] of [['M-21', 'documentJobsViews', 18, 'fakeModel-stream-substitute'], ['M-17', 'mcpResourceTools', 3, 'tool-only'], ['M-24', 'piSessionRollback', 23, 'tool-only']]) {
    const selected = check(id, file), source = await fs.readFile(path.join(repository, selected.file), 'utf8')
    const expected = [...staticSelectors(source), ...(dynamicSelectors[selected.file] ?? []).flatMap((group) => group.names)]
    assert.equal(expected.length, count)
    assert.equal(selected.names.length, count)
    assert.equal(new Set(selected.names).size, count)
    assert.deepEqual([...selected.names].sort(), expected.sort())
    assert.equal(selected.modelKind, modelKind)
  }
  const views = check('M-21', 'documentJobsViews')
  assert.equal(views.names.filter((name) => name.startsWith('M21/F-04 component + real service:')).length, 3)
  assert.match(views.contract, /未做原生Electron GUI点验/)
  assert.match(views.contract, /模型替身/)
  const mcp = check('M-17', 'mcpResourceTools')
  assert.match(mcp.contract, /生产createMcpResourceTools/)
  assert.match(mcp.contract, /内存JSON-RPC替身/)
  assert.match(check('M-17', 'piMigrationMatrix.integration').contract, /生产createMcpResourceTools.*内存JSON-RPC替身/)
  const hostFile = 'tests/taskHostComposition.test.mjs'
  const factoryFailures = dynamicSelectors[hostFile]
  assert.equal(factoryFailures.length, 1)
  assert.equal(factoryFailures[0].names.length, 3)
  const m01 = check('M-01', 'taskHostComposition'), m15 = check('M-15', 'taskHostComposition')
  assert.deepEqual(m01.names, factoryFailures[0].names)
  const hostSource = await fs.readFile(path.join(repository, hostFile), 'utf8')
  const workspaceSwitch = staticSelectors(hostSource).filter((name) => name.startsWith('E03 production workspace switch '))
  assert.equal(workspaceSwitch.length, 1)
  assert.deepEqual(m15.names, workspaceSwitch)
  assert.equal(new Set([...m01.names, ...m15.names]).size, 4)
  for (const selected of [m01, m15]) assert.equal(selected.modelKind, 'fakeModel-stream-substitute')
  assert.equal(dynamicSelectors['tests/piSessionRollback.test.mjs'].length, 4)
  const allPass = plan().checks.map((entry) => ({ key: checkKey(entry), status: 'pass' }))
  const [m21, m24] = summarize(['M-21', 'M-24'], allPass)
  assert.deepEqual(m21.gaps, [])
  assert.equal(m21.status, 'pass')
  assert.equal(m21.executionStatus, 'pass')
  assert.equal(m21.coverage, 'verified')
  assert.equal(m24.handoff.status, 'pending')
  assert.ok(m24.handoff.reason.includes('实际程序回退'))
  assert.equal(m24.status, 'skip')
  assert.equal(m24.executionStatus, 'pass')
  assert.equal(m24.coverage, 'pending-delivery')
})

test('matrix binds metadata, account identity, UI identity, activation recovery, resource provenance and both H01 production defects by exact names', async () => {
  for (const [file, ids, count, modelKind] of [
    ['sessionMetadataIpc', ['M-01', 'M-03', 'M-10', 'M-13'], 14, 'fakeModel-stream-substitute'],
    ['piRuntimeAuth', ['M-01'], 8, 'inline-stream-substitute'],
    ['piUiIdentity', ['M-13'], 4, 'tool-only'],
    ['piSessionRequestRecovery', ['M-05', 'M-09', 'M-13', 'M-14', 'M-19'], 10, 'fakeModel-stream-substitute'],
    ['taskResourceProjection', ['M-07', 'M-15'], 23, 'fakeModel-stream-substitute']
  ]) {
    const testFile = `tests/${file}.test.mjs`, source = await fs.readFile(path.join(repository, testFile), 'utf8')
    const expected = [...staticSelectors(source), ...(dynamicSelectors[testFile] ?? []).flatMap((group) => group.names),
      ...(file === 'sessionMetadataIpc' ? c05Names : [])]
    const checks = MATRIX.flatMap((row) => row.checks.filter((check) => check.file === testFile).map((check) => ({ id: row.id, check })))
    assert.deepEqual(checks.map(({ id }) => id), ids, file)
    assert.equal(expected.length, count, file)
    assert.deepEqual(checks.flatMap(({ check }) => check.names).sort(), expected.sort(), `${file}: every actual name must be bound once`)
    assert.ok(checks.every(({ check }) => check.modelKind === modelKind), file)
  }
  const provenance = MATRIX.find((row) => row.id === 'M-19').checks.find((check) => check.file === 'tests/academicSession.integration.test.mjs')
  assert.deepEqual(provenance.names, ['C02/F02/B01 real SDK, persisted TaskRun and domain receipts share exact provenance across restart without duplicate commits'])
  const file = 'tests/taskRegressionSensitivity.test.mjs', source = await fs.readFile(path.join(repository, file), 'utf8')
  for (const [index, id] of ['M-02', 'M-01'].entries()) {
    const selected = MATRIX.find((row) => row.id === id).checks.find((check) => check.file === file)
    const name = `H01 production sensitivity: ${h01Names[index]}`
    assert.deepEqual(selected.names, [name])
    assert.equal(hasSelector(file, source, name), true)
    assert.equal(hasSelector(file, source.replace(h01Declaration, h01Declaration.replace('production sensitivity:', 'production sensitivity changed:')), name), false)
    for (const value of h01Names) assert.equal(hasSelector(file, source.replace(`name: '${value}'`, "name: 'unknown-defect'"), name), false)
    assert.equal(hasSelector(file, source, name + ' misspelled'), false)
    assert.equal(hasSelector('tests/unrelated.test.mjs', source, name), false)
  }
})

test('M09 estimate recovery, all six M21 autosave cases and eight M15 fresh-process resource cases bind only their scenario', () => {
  const check = (id, file) => MATRIX.find((row) => row.id === id).checks.find((entry) => entry.file === `tests/${file}.test.mjs`)
  const recovery = check('M-09', 'piSessionRequestRecovery')
  assert.deepEqual(recovery.names, [
    'P0 activation recovers pending intents and authoritative ledger-before-receipt before continue; second activation is idempotent',
    'C03 recovery keeps estimated receipts separate from provider token columns across disk reopen',
    'P0 activation recovers a settled receipt even if the previous recovery crashed before saving the task budget',
    'P0 recovery storage failure explicitly rejects ready, prompt and continue without provider dispatch'
  ])
  const autosave = [
    ...dynamicSelectors['tests/documentJobsViews.test.mjs'][0].names,
    'E-03 author edits during a background job save against its committed revision, once',
    'E-03 accepting completed output keeps unrelated author metadata dirty',
    'E-03 unmount shares an author autosave still awaiting its IPC response'
  ]
  assert.equal(autosave.length, 6)
  const fresh = dynamicSelectors['tests/taskResourceProjection.test.mjs'][0].names
  assert.equal(fresh.length, 8)
  const provenance = [
    'E02/C06 native body delimiters cannot evade provenance or disabled request projection',
    'C06 provenance binds only explicit SDK command messages, never matching literal user quotes',
    'C06 changed expansion bytes fail closed and preserve canonical source plus user images',
    'C06 engine queue keeps raw /skill commands as ordinary unexpanded user input'
  ]
  for (const [id, file, names] of [
    ['M-09', 'piSessionRequestRecovery', [recovery.names[1]]],
    ['M-21', 'documentJobsViews', autosave],
    ['M-15', 'taskResourceProjection', [...fresh, ...provenance]]
  ]) {
    const selected = check(id, file)
    for (const name of names) {
      assert.equal(selected.names.filter((value) => value === name).length, 1, `${id}: ${name}`)
      const owners = MATRIX.filter((row) => row.checks.some((entry) => entry.file === selected.file && entry.names.includes(name))).map((row) => row.id)
      assert.deepEqual(owners, [id], `scenario ownership: ${name}`)
    }
  }
  assert.equal(check('M-15', 'taskResourceProjection').names.length, 20)
  assert.equal(check('M-07', 'taskResourceProjection').names.length, 3)
})

test('A05 error redaction and C03 disabled warming bind all thirteen stream contracts only to M01 and M05', async () => {
  const file = 'tests/piStreamSafety.test.mjs', source = await fs.readFile(path.join(repository, file), 'utf8')
  const actual = [...staticSelectors(source), ...dynamicSelectors[file].flatMap(group => group.names)]
  assert.equal(actual.length, 13)
  for (const [id, prefix, count] of [['M-01', 'A05 ', 8], ['M-05', 'C03 ', 5]]) {
    const selected = MATRIX.find(row => row.id === id).checks.filter(check => check.file === file)
    assert.equal(selected.length, 1)
    assert.equal(selected[0].modelKind, 'inline-stream-substitute')
    const expected = actual.filter(name => name.startsWith(prefix))
    assert.equal(expected.length, count)
    assert.deepEqual([...selected[0].names].sort(), expected.sort())
    for (const name of expected) {
      assert.deepEqual(MATRIX.filter(row => row.checks.some(check => check.file === file && check.names.includes(name))).map(row => row.id), [id])
    }
  }
})

test('catalog selectors bind current declarations exactly and reject stale, missing, duplicate and broadened executions', async () => {
  for (const check of plan().checks.filter((entry) => entry.kind === 'tests')) {
    const source = await fs.readFile(path.join(repository, check.file), 'utf8')
    assert.equal(new Set(check.names).size, check.names.length, `${check.file}: duplicate selectors`)
    const pattern = new RegExp(testNamePattern(check.names))
    const currentEvents = check.names.map((name) => event(name)).join('')
    assert.equal(evaluateTests(check, currentEvents, exited, guard).status, 'pass', check.file)
    for (const name of check.names) {
      assert.equal(hasSelector(check.file, source, name), true, `${check.file}: ${name}`)
      assert.equal(pattern.test(name), true)
      for (const stale of [`${name} stale`, `prefix ${name}`, `${name}\n`]) {
        assert.equal(hasSelector(check.file, source, stale), false, `${check.file}: stale declaration ${stale}`)
        assert.equal(pattern.test(stale), false, `${check.file}: broadened pattern ${stale}`)
        const renamed = currentEvents.replace(event(name), event(stale))
        assert.equal(evaluateTests(check, renamed, exited, guard).status, 'fail', 'a renamed test must not satisfy an old selector')
      }
      assert.equal(evaluateTests(check, currentEvents.replace(event(name), ''), exited, guard).status, 'fail', 'every selected assertion is required')
      assert.equal(evaluateTests(check, currentEvents + event(name), exited, guard).status, 'fail', 'duplicate assertions must not inflate coverage')
      assert.equal(evaluateTests(check, currentEvents.replace(event(name), event(name, 'fail')), exited, guard).status, 'fail', 'each selected assertion retains failure sensitivity')
    }
    assert.equal(evaluateTests(check, currentEvents + event('unselected test'), exited, guard).status, 'fail', 'a file-wide run is not exact selector evidence')
    assert.equal(evaluateTests(check, currentEvents + event('unselected test', 'pass', { skip: 'test name does not match pattern' }), exited, guard).status, 'pass', 'reporters may emit skips for unselected tests')
  }
  const resourceFile = 'tests/taskResourceProjection.test.mjs'
  const resourceSource = await fs.readFile(path.join(repository, resourceFile), 'utf8')
  const actual = [...staticSelectors(resourceSource), ...dynamicSelectors[resourceFile].flatMap((group) => group.names)]
  for (const id of ['M-07', 'M-15']) {
    const selected = MATRIX.find((row) => row.id === id).checks.find((check) => check.file === resourceFile)
    const expected = actual.filter((name) => name.startsWith('E02 malicious ') === (id === 'M-07'))
    assert.deepEqual([...selected.names].sort(), expected.sort(), `${id}: policy and provenance contracts must bind to their own rows`)
  }
})

test('CLI defaults to a plan; validates explicit selections, unknown args, output and timeout values', () => {
  assert.deepEqual(options([]).ids, [])
  assert.deepEqual(options(['--scenario', 'M-08,M-17', '--scenario', 'M-08']).ids, ['M-08', 'M-17'])
  assert.equal(options(['--all']).all, true)
  assert.deepEqual(options(['--merge', 'one.json', '--merge', 'two.json']).merges, ['one.json', 'two.json'])
  for (const args of [['--scenario', 'M-99'], ['--timeout-ms', 'NaN'], ['--timeout-ms', '99'], ['--scenario'], ['--out', 'a', '--out', 'b'], ['--all', '--scenario', 'M-08'], ['--unknown']]) assert.throws(() => options(args))
  assert.throws(() => plan(['M-99']))
})

test('test acceptance rejects empty matches, invalid output, child failure, missing guard and attempted network', () => {
  assert.equal(evaluateTests(sample, event('selected assertion'), exited, guard).status, 'pass')
  assert.equal(evaluateTests(sample, event('other assertion'), exited, guard).status, 'fail')
  assert.equal(evaluateTests(sample, '', exited, guard).status, 'fail')
  assert.equal(evaluateTests(sample, 'old text log: PASS\n', exited, guard).status, 'fail')
  assert.equal(evaluateTests(sample, event('selected assertion'), { ...exited, code: 1 }, guard).status, 'fail')
  assert.equal(evaluateTests(sample, event('selected assertion'), { ...exited, timedOut: true }, guard).status, 'fail')
  assert.equal(evaluateTests(sample, event('selected assertion', 'fail'), exited, guard).status, 'fail')
  assert.equal(evaluateTests(sample, event('selected assertion'), exited, null).status, 'fail')
  assert.equal(evaluateTests(sample, event('selected assertion'), exited, { ...guard, blockedNetworkOperations: ['fetch'] }).status, 'fail')
  assert.equal(evaluateTests(sample, event('selected assertion', 'pass', { skip: 'not available' }), exited, guard).status, 'skip')
  assert.equal(evaluateTests(sample, event('selected assertion', 'pass', { todo: true }), exited, guard).status, 'skip')
})

test('nested acceptance requires real ancestry and never confuses top-level selectors with same-name children', () => {
  const file = 'fixture.test.mjs'
  const start = (name, nesting = 0, source = file) => JSON.stringify({ type: 'test:start', data: { name, nesting, file: source } }) + '\n'
  const finish = (name, nesting = 0, extra = {}, status = 'pass') => event(name, status, { nesting, file, ...extra })
  const parent = sample.names[0]
  const children = start('branch', 1) + start(parent, 2) + finish(parent, 2) + finish('branch', 1) +
    start('branch', 1) + finish('branch', 1)
  const current = start(parent) + children + finish(parent)
  const assess = (text, check = sample) => evaluateTests(check, text, exited, guard)
  assert.equal(assess(current).status, 'pass', 'real nested same-name children are not duplicate top-level results')
  const parsed = parseEvents(current).tests
  assert.deepEqual(parsed[0].namePath, [parent, 'branch', parent])
  assert.equal(parsed[0].fullName, `${parent} branch ${parent}`)
  assert.equal(parsed[0].parentFullName, `${parent} branch`)
  assert.equal(assess(current.replace(finish(parent, 2), finish(parent, 2, {}, 'fail'))).status, 'fail', 'a child failure cannot hide behind a passing parent')
  assert.equal(assess(current.replace(finish(parent, 2), finish(parent, 2, { skip: 'fixture skip' }))).status, 'skip')
  assert.equal(assess(current.replace(finish(parent, 2), finish(parent, 2, { todo: true }))).status, 'skip')
  for (const name of ['branch', `${parent} branch`, 'unrelated top-level']) {
    assert.equal(assess(current + start(name) + finish(name)).status, 'fail', `external top-level: ${name}`)
  }
  const impostor = start('unselected parent') + start(parent, 1) + finish(parent, 1) + finish('unselected parent')
  const rejected = assess(impostor)
  assert.equal(rejected.status, 'fail')
  assert.deepEqual(rejected.missing, [parent], 'a child leaf matching the selector never supplies the missing root')
  assert.equal(assess(current + impostor).status, 'fail', 'a selected root does not authorize same-name children of another root')
  assert.equal(assess(current, { ...sample, names: [parent, 'branch'] }).status, 'fail', 'a full path leaf cannot satisfy another top-level selector')
  assert.equal(assess(current + finish('orphan', 1)).status, 'fail', 'a completed parent cannot adopt an orphan result')
  assert.equal(assess(start(parent) + finish('orphan', 1) + finish(parent)).status, 'fail', 'nesting alone without a matching start is insufficient')
  const foreign = start(parent) + start('foreign child', 1, 'other.test.mjs') + finish('foreign child', 1, { file: 'other.test.mjs' }) + finish(parent)
  assert.equal(assess(foreign).status, 'fail', 'ancestry cannot cross files')
  const forged = start('outside') + finish('outside', 0, { fullName: `${parent} outside`, parentFullName: parent })
  assert.equal(assess(current + forged).status, 'fail', 'caller-supplied full names cannot turn an outside root into a child')
  const forgedChild = start('unselected parent') + start(parent, 1) +
    finish(parent, 1, { fullName: parent, parentFullName: null }) + finish('unselected parent')
  assert.equal(assess(forgedChild).status, 'fail', 'forged child full name cannot impersonate the root')
})

test('disk acceptance requires fresh structured SDK/isolation evidence and the exact negative-control assertion', () => {
  const check = { kind: 'disk', id: 'cross-module-delivery', negative: false }
  const child = { id: check.id, status: 'passed', assertions: [{ label: 'body readback', passed: true }], requestCount: 8, reportedUsage: { input: 12, output: 4 } }
  const report = { status: 'passed', sourceEvidence: { stableDuringRun: true }, isolation: { realModelRequests: 0 }, scenarios: [child] }
  assert.equal(evaluateDisk(check, report, exited).status, 'pass')
  assert.equal(evaluateDisk(check, undefined, exited).status, 'fail')
  for (const patch of [{ assertions: [] }, { assertions: [{ label: 'body readback', passed: false }] }, { assertions: [{ label: 'body readback', passed: 'true' }] }, { failure: { message: 'unrelated error' } }, { fixtureFailures: ['fixture mismatch'] }, { failureReasons: [{ kind: 'unexpected' }] }]) {
    assert.equal(evaluateDisk(check, { ...report, scenarios: [{ ...child, ...patch }] }, exited).status, 'fail', JSON.stringify(patch))
  }
  for (const [id, kind] of [['budget-store-recovery', 'budget-paused'], ['tool-failure-recovery', 'tool-error'], ['cancel-terminal', 'user-cancelled']]) {
    const disposition = { ...child, id, failureReasons: [{ kind, expectedInScenario: true }] }
    assert.equal(evaluateDisk({ ...check, id }, { ...report, scenarios: [disposition] }, exited).status, 'pass')
    assert.equal(evaluateDisk({ ...check, id }, { ...report, scenarios: [{ ...disposition, failureReasons: [{ kind, expectedInScenario: false }] }] }, exited).status, 'fail')
    assert.equal(evaluateDisk({ ...check, id }, { ...report, scenarios: [{ ...disposition, failureReasons: [{ kind: 'unexpected', expectedInScenario: true }] }] }, exited).status, 'fail')
  }
  assert.equal(evaluateDisk(check, { ...report, sourceEvidence: { stableDuringRun: false } }, exited).status, 'fail')
  assert.equal(evaluateDisk(check, { ...report, isolation: { realModelRequests: 1 } }, exited).status, 'fail')
  const negative = { ...check, negative: true }
  assert.equal(evaluateDisk(negative, report, exited).status, 'fail')
  const failed = { ...report, status: 'failed', scenarios: [{ ...child, status: 'failed', negativeControl: 'artifact-content',
    assertions: [{ label: 'native export passed actual content verification', passed: false }],
    failure: { message: 'native export passed actual content verification' },
    failureReasons: [{ kind: 'artifact-content-verification' }], outputs: [{ kind: 'rejected-docx' }] }] }
  assert.equal(evaluateDisk(negative, failed, { ...exited, code: 1 }).status, 'pass')
  assert.equal(evaluateDisk(negative, failed, { ...exited, code: 1, timedOut: true }).status, 'fail')
  assert.equal(evaluateDisk(negative, { ...failed, scenarios: [{ ...failed.scenarios[0], failure: { message: 'SDK could not load' } }] }, { ...exited, code: 1 }).status, 'fail')
  assert.equal(evaluateDisk(negative, { ...failed, scenarios: [{ ...failed.scenarios[0], outputs: [] }] }, { ...exited, code: 1 }).status, 'fail')
  for (const patch of [{ assertions: [...failed.scenarios[0].assertions, { label: 'unrelated disk failure', passed: false }] }, { fixtureFailures: ['fixture mismatch'] }, { failureReasons: [{ kind: 'artifact-content-verification' }, { kind: 'unexpected' }] }]) {
    assert.equal(evaluateDisk(negative, { ...failed, scenarios: [{ ...failed.scenarios[0], ...patch }] }, { ...exited, code: 1 }).status, 'fail', JSON.stringify(patch))
  }
})

test('scenario statuses keep partial coverage and M23/M24 pending even when all local selectors pass', () => {
  const allPass = plan().checks.map((check) => ({ key: checkKey(check), status: 'pass' }))
  const rows = summarize(undefined, allPass)
  assert.equal(rows.length, 24)
  assert.equal(rows.find((row) => row.id === 'M-04').status, 'pass')
  const firstRow = MATRIX[0]
  firstRow.gaps.push('fixture incomplete input combination')
  try {
    const partial = summarize([firstRow.id], allPass)[0]
    assert.equal(partial.status, 'skip')
    assert.equal(partial.executionStatus, 'pass')
  } finally { firstRow.gaps.pop() }
  for (const id of ['M-23', 'M-24']) { assert.equal(rows.find((row) => row.id === id).status, 'skip'); assert.equal(rows.find((row) => row.id === id).coverage, 'pending-delivery') }
  assert.equal(summarize(['M-08'], [])[0].status, 'skip')
  const first = MATRIX.find((row) => row.id === 'M-08').checks[0]
  assert.equal(summarize(['M-08'], [{ key: checkKey(first), status: 'fail' }])[0].status, 'fail')
})

async function fixtureRun(t, source, timeoutMs = 10000, names) {
  const root = await temporary(t), file = path.join(root, 'fixture.test.mjs')
  await fs.writeFile(file, source)
  const env = childEnvironment(root)
  const command = [process.execPath, '--import', pathToFileURL(runner).href, '--test', `--test-reporter=${pathToFileURL(runner).href}`,
    ...(names ? [`--test-name-pattern=${testNamePattern(names)}`] : []), file]
  const stdoutFile = path.join(root, 'stdout.jsonl'), stderrFile = path.join(root, 'stderr.log')
  const processResult = await runProcess(command, { cwd: repository, env, timeoutMs, stdoutFile, stderrFile })
  const records = await Promise.all((await fs.readdir(root)).filter((name) => /^guard\.json\.\d+\.json$/.test(name)).map(async (name) => JSON.parse(await fs.readFile(path.join(root, name), 'utf8'))))
  return { root, processResult, text: await fs.readFile(stdoutFile, 'utf8'), stderr: await fs.readFile(stderrFile, 'utf8'), guard: { installed: records.some((row) => row.pid === processResult.pid) && records.some((row) => row.pid !== processResult.pid), mode: 'all-network-denied', blockedNetworkOperations: records.flatMap((row) => row.blockedNetworkOperations), processes: records } }
}

test('actual child environment isolates OS home and configuration paths and strips credentials and launch injection', async (t) => {
  const root = await temporary(t)
  const previous = {}
  const injected = { OPENAI_API_KEY: 'fixture-secret-never-forward', HTTP_PROXY: 'http://fixture.invalid', NODE_OPTIONS: '--invalid-fixture-option', ELECTRON_RUN_AS_NODE: '1' }
  let env
  try {
    for (const [name, value] of Object.entries(injected)) { previous[name] = process.env[name]; process.env[name] = value }
    env = childEnvironment(root)
  } finally {
    for (const name of Object.keys(injected)) { if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name] }
  }
  delete env.PI_MATRIX_MODE
  const stdoutFile = path.join(root, 'environment.out'), stderrFile = path.join(root, 'environment.err')
  const command = [process.execPath, '-e', `const os=require('node:os'); console.log(JSON.stringify({home:os.homedir(), env:Object.fromEntries(${JSON.stringify([...Object.keys(injected), 'XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA', 'PI_CODING_AGENT_DIR', 'XUESHU_DATA_ROOT'])}.map(name=>[name,process.env[name]??null]))}))`]
  const result = await runProcess(command, { cwd: repository, env, timeoutMs: 10000, stdoutFile, stderrFile })
  assert.equal(result.code, 0, await fs.readFile(stderrFile, 'utf8'))
  const observed = JSON.parse(await fs.readFile(stdoutFile, 'utf8'))
  assert.equal(observed.home, path.join(root, 'profile'))
  for (const name of Object.keys(injected)) assert.equal(observed.env[name], null, name)
  for (const name of ['XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA', 'PI_CODING_AGENT_DIR', 'XUESHU_DATA_ROOT']) {
    const relative = path.relative(root, observed.env[name])
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), name)
  }
})

test('actual Node reporter and per-process offline preload preserve pass/fail/skip and error detail', async (t) => {
  const result = await fixtureRun(t, `import test from 'node:test'; import assert from 'node:assert/strict';
    test('actual pass', () => assert.equal(2 + 2, 4));
    test('actual skipped', { skip: 'fixture skip' }, () => {});
    test('actual fail', () => assert.equal('bad', 'expected'));
  `)
  assert.equal(result.processResult.code, 1, result.stderr)
  assert.equal(result.guard.installed, true)
  assert.ok(result.guard.processes.filter(row => row.pid === result.processResult.pid).length === 1, 'Actual root Node must install exactly one guard')
  assert.ok(result.guard.processes.some(row => row.pid !== result.processResult.pid), 'Node test worker must have its own guard')
  if (process.platform === 'win32') {
    assert.equal(result.processResult.pid, result.processResult.process.pid)
    assert.equal(result.processResult.exit.activeProcesses, 0)
    assert.equal(result.processResult.jobDrain.natural, true)
  }
  assert.deepEqual(result.guard.blockedNetworkOperations, [])
  const actual = parseEvents(result.text).tests
  assert.equal(actual.find((row) => row.name === 'actual pass').status, 'pass')
  assert.equal(actual.find((row) => row.name === 'actual skipped').status, 'skip')
  const failed = actual.find((row) => row.name === 'actual fail')
  assert.equal(failed.status, 'fail')
  assert.match(JSON.stringify(failed.reason), /expected|bad/)
})

test('actual Node name filtering executes only literal selectors and stale names cannot pass an empty successful child', async (t) => {
  const name = 'exact [resource] (native|tool) + reload? $ end'
  const check = { ...sample, names: [name] }
  const declaration = (value, body) => `test(${JSON.stringify(value)}, () => { ${body} });`
  const header = "import test from 'node:test'; import assert from 'node:assert/strict';\n"
  const source = header + declaration(name, 'assert.equal(2 + 2, 4)') +
    [`prefix ${name}`, `${name} stale`, 'unrelated assertion'].map((value) => declaration(value, "assert.fail('must not execute an unselected name')")).join('\n')
  const result = await fixtureRun(t, source, 10000, check.names)
  assert.equal(result.processResult.code, 0, result.stderr + result.text)
  assert.equal(evaluateTests(check, result.text, result.processResult, result.guard).status, 'pass')
  assert.deepEqual(parseEvents(result.text).tests.filter((row) => row.status !== 'skip').map((row) => row.name), [name])
  const stale = await fixtureRun(t, header + declaration(`${name} renamed`, ''), 10000, check.names)
  assert.equal(stale.processResult.code, 0, 'Node itself succeeds when the pattern matches no tests')
  const assessment = evaluateTests(check, stale.text, stale.processResult, stale.guard)
  assert.equal(assessment.status, 'fail')
  assert.deepEqual(assessment.missing, [name])
  // Node can normalize whitespace while filtering full names. Acceptance must still
  // reject the raw reporter name instead of treating a broader execution as coverage.
  const normalized = await fixtureRun(t, header + declaration(`${name}\n`, ''), 10000, check.names)
  assert.equal(normalized.processResult.code, 0)
  assert.equal(evaluateTests(check, normalized.text, normalized.processResult, normalized.guard).status, 'fail')
  const failed = await fixtureRun(t, header + declaration(name, "assert.fail('selected business assertion still fails')"), 10000, check.names)
  assert.equal(failed.processResult.code, 1)
  assert.equal(evaluateTests(check, failed.text, failed.processResult, failed.guard).status, 'fail')
})

test('actual reporter binds nested full names and rejects outside roots and same-name parent-child impersonation', async (t) => {
  const parent = 'selected parent', child = 'shared child'
  const header = "import test from 'node:test'; import assert from 'node:assert/strict';\n"
  const body = `test(${JSON.stringify(parent)}, async (t) => {
    await t.test(${JSON.stringify(child)}, async (t) => {
      await t.test(${JSON.stringify(parent)}, () => assert.equal(2 + 2, 4));
    });
    await t.test(${JSON.stringify(child)}, () => assert.equal(3 + 3, 6));
  });\n`
  const check = { ...sample, names: [parent] }
  const current = await fixtureRun(t, header + body, 10000, check.names)
  assert.equal(current.processResult.code, 0, current.stderr + current.text)
  const assessment = evaluateTests(check, current.text, current.processResult, current.guard)
  assert.equal(assessment.status, 'pass', assessment.reason)
  assert.deepEqual(assessment.tests.filter((entry) => entry.nesting === 0).map((entry) => entry.name), [parent])
  assert.deepEqual(assessment.tests.filter((entry) => entry.nesting > 0).map((entry) => entry.fullName), [
    `${parent} ${child} ${parent}`, `${parent} ${child}`, `${parent} ${child}`
  ])
  const reported = parseEvents(current.text).events.filter((entry) => ['test:pass', 'test:fail'].includes(entry.type))
  assert.deepEqual(reported.map((entry) => entry.data.fullName), assessment.tests.map((entry) => entry.fullName))
  assert.deepEqual(reported.map((entry) => entry.data.parentFullName), assessment.tests.map((entry) => entry.parentFullName))

  const outside = await fixtureRun(t, header + body + `test(${JSON.stringify(`${parent} ${child}`)}, () => {});`)
  assert.equal(outside.processResult.code, 0, outside.stderr)
  assert.equal(evaluateTests(check, outside.text, outside.processResult, outside.guard).status, 'fail', 'a top-level name identical to a child full name is still outside the selectors')
  const impersonation = await fixtureRun(t, header + `test('unselected parent', async (t) => { await t.test(${JSON.stringify(parent)}, () => {}); });`)
  assert.equal(impersonation.processResult.code, 0, impersonation.stderr)
  const rejected = evaluateTests(check, impersonation.text, impersonation.processResult, impersonation.guard)
  assert.equal(rejected.status, 'fail')
  assert.deepEqual(rejected.missing, [parent])
  const failure = await fixtureRun(t, header + body.replace('assert.equal(2 + 2, 4)', "assert.fail('nested business assertion failed')"), 10000, check.names)
  assert.equal(failure.processResult.code, 1)
  assert.equal(evaluateTests(check, failure.text, failure.processResult, failure.guard).status, 'fail')
})

test('actual network negative control is recorded in the worker and cannot be hidden by a passing test', async (t) => {
  const result = await fixtureRun(t, `import test from 'node:test'; import assert from 'node:assert/strict'; import net from 'node:net';
    test('network blocked', () => {
      assert.throws(() => fetch('https://example.invalid'), /forbids network/);
      assert.throws(() => net.connect(443, 'example.invalid'), /forbids network/);
    });
  `)
  assert.equal(result.processResult.code, 0, result.stderr)
  assert.equal(result.guard.installed, true)
  assert.ok(result.guard.blockedNetworkOperations.includes('fetch'))
  assert.ok(result.guard.blockedNetworkOperations.includes('node:net.connect'))
  const assessment = evaluateTests({ ...sample, names: ['network blocked'] }, result.text, result.processResult, result.guard)
  assert.equal(assessment.status, 'fail')
  assert.match(assessment.reason, /network/)
})

test('child output preserves reporter byte order with serialized real-file writes under delayed IO', async (t) => {
  const root = await temporary(t), stdoutFile = path.join(root, 'ordered.out'), stderrFile = path.join(root, 'ordered.err')
  const originalOpen = fs.open, pending = new Map(), peak = new Map()
  t.mock.method(fs, 'open', async (file, ...args) => {
    const handle = await originalOpen(file, ...args)
    if (![stdoutFile, stderrFile].includes(file)) return handle
    const delayed = (method) => async (...values) => {
      const count = (pending.get(file) ?? 0) + 1
      pending.set(file, count); peak.set(file, Math.max(peak.get(file) ?? 0, count))
      try {
        await new Promise((resolve) => setTimeout(resolve, 3))
        return await handle[method](...values)
      } finally { pending.set(file, pending.get(file) - 1) }
    }
    return { write: delayed('write'), writeFile: delayed('writeFile'), close: () => handle.close() }
  })
  const chunk = (index) => `${index}:` + 'reporter-byte-order-'.repeat(8192) + '\n'
  const chunks = Array.from({ length: 12 }, (_, index) => chunk(index))
  const source = `for (let index = 0; index < 12; index++) {
    const chunk = index + ':' + 'reporter-byte-order-'.repeat(8192) + '\\n';
    process.stdout.write(chunk); process.stderr.write(chunk);
    await new Promise(setImmediate);
  }`
  const result = await runProcess([process.execPath, '--input-type=module', '-e', source], {
    cwd: repository, env: process.env, timeoutMs: 10000, stdoutFile, stderrFile
  })
  assert.equal(result.code, 0)
  assert.equal(result.error, null)
  for (const file of [stdoutFile, stderrFile]) {
    assert.equal(peak.get(file), 1, 'each real file must have at most one write in flight')
    assert.equal(pending.get(file), 0, 'all queued writes complete before closing evidence')
    assert.equal(await fs.readFile(file, 'utf8'), chunks.join(''))
  }
})

test('child launch failure and watchdog timeout produce actual failed execution rather than hanging', async (t) => {
  const root = await temporary(t)
  const run = (command, name, timeoutMs) => runProcess(command, { cwd: repository, env: process.env, timeoutMs, stdoutFile: path.join(root, `${name}.out`), stderrFile: path.join(root, `${name}.err`) })
  const missing = await run([path.join(root, 'no-executable-here')], 'missing', 5000)
  assert.ok(missing.error)
  assert.notEqual(missing.code, 0)
  const timeout = await run([process.execPath, '-e', 'setInterval(() => {}, 1000)'], 'timeout', 150)
  assert.equal(timeout.timedOut, true)
  assert.notEqual(timeout.code, 0)
})

test('Windows matrix timeout, orphan and failed-root cleanup drain only their Job and preserve an unrelated identical executable', { skip: process.platform !== 'win32' }, async t => {
  const root = await temporary(t)
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { windowsHide: true, stdio: 'ignore' })
  let unrelatedExited = false
  const closed = new Promise(resolve => unrelated.once('close', () => { unrelatedExited = true; resolve() }))
  try {
    for (const mode of ['timeout', 'orphan', 'failed-root', 'natural']) {
      const heartbeat = path.join(root, `${mode}.heartbeat`)
      const descendant = `const fs=require('node:fs');const f=process.argv[1];fs.writeFileSync(f,String(process.pid));setInterval(()=>fs.appendFileSync(f,'.'),20);${mode === 'natural' ? 'setTimeout(()=>process.exit(0),700)' : ''}`
      const source = `const {spawn}=require('node:child_process');console.log(JSON.stringify({pid:process.pid,mode:${JSON.stringify(mode)}}));console.error('retained child stderr');
        spawn(process.execPath,['-e',${JSON.stringify(descendant)},process.argv[1]],{detached:true,stdio:'ignore'}).unref();
        ${mode === 'timeout' ? 'setInterval(()=>{},1000)' : `setTimeout(()=>process.exit(${mode === 'failed-root' ? 7 : 0}),300)`}`
      const stdoutFile = path.join(root, `${mode}.out`), stderrFile = path.join(root, `${mode}.err`)
      const result = await runProcess([process.execPath, '-e', source, heartbeat], { cwd: repository, env: process.env, timeoutMs: mode === 'natural' ? 5000 : 1200, stdoutFile, stderrFile })
      assert.equal(result.ownership, 'windows-job')
      assert.equal(result.pid, JSON.parse(await fs.readFile(stdoutFile, 'utf8')).pid, 'Must report actual Node PID, not supervisor PID')
      assert.match(await fs.readFile(stderrFile, 'utf8'), /retained child stderr/)
      assert.equal(result.exit.activeProcesses, 0)
      assert.equal(result.exit.creationFileTime, result.process.creationFileTime)
      assert.equal(result.timedOut, mode === 'timeout' || mode === 'orphan')
      if (mode === 'natural') {
        assert.equal(result.error, null)
        assert.equal(result.jobDrain.natural, true)
        assert.ok(result.rootExit.activeProcesses > 0)
        assert.equal(result.stopReason, undefined)
      } else {
        assert.ok(result.error)
        assert.ok(result.cleanupBefore.activeProcesses > 0)
        assert.equal(result.cleanupBefore.running, mode === 'timeout')
        assert.equal(result.cleanupAfter.activeProcesses, 0)
        assert.equal(result.jobDrain, undefined)
        assert.equal(result.code, mode === 'timeout' ? 125 : mode === 'failed-root' ? 7 : 0)
      }
      assert.equal(unrelatedExited, false)
      const before = await fs.readFile(heartbeat)
      await new Promise(resolve => setTimeout(resolve, 100))
      assert.deepEqual(await fs.readFile(heartbeat), before, `${mode}: descendant survived completion`)
      assert.deepEqual(JSON.parse(await fs.readFile(path.join(result.root, 'process-result.json'), 'utf8')), result)
    }
  } finally { unrelated.kill(); await closed }
})

test('Windows matrix retains raw child evidence and reports destination write failure after owned release', { skip: process.platform !== 'win32' }, async t => {
  const root = await temporary(t), stdoutFile = path.join(root, 'write-failure.out'), stderrFile = path.join(root, 'write-failure.err')
  const originalOpen = fs.open
  t.mock.method(fs, 'open', async (file, ...args) => {
    const handle = await originalOpen(file, ...args)
    return file === stdoutFile ? { writeFile: async () => { throw new Error('injected report write failure') }, close: () => handle.close() } : handle
  })
  const result = await runProcess([process.execPath, '-e', 'console.log("preserved raw output")'], { cwd: repository, env: process.env, timeoutMs: 5000, stdoutFile, stderrFile })
  assert.match(result.error.message, /injected report write failure/)
  assert.equal(result.exit.activeProcesses, 0)
  assert.match(await fs.readFile(path.join(result.root, 'stdout.log'), 'utf8'), /preserved raw output/)
  assert.equal(JSON.parse(await fs.readFile(path.join(result.root, 'supervisor.json'), 'utf8')).exitObservation.code, 0)
})

test('merge replays named assertions and evidence hashes and rejects stale, changed, false-pass or legacy logs', async (t) => {
  const root = await temporary(t), check = MATRIX[0].checks[0]
  const stdout = path.join(root, 'stdout.jsonl'), guardFile = path.join(root, 'guard.json')
  await fs.writeFile(stdout, check.names.map((name) => event(name)).join('')); await fs.writeFile(guardFile, JSON.stringify(guard))
  const entries = await Promise.all([stdout, guardFile].map(async (file) => ({ path: file, sha256: sha(await fs.readFile(file)) })))
  const files = [{ file: 'src/fixture.ts', sha256: 'test-source-fingerprint' }]
  const report = { schema: SCHEMA, repository, executions: [{ key: checkKey(check), check, status: 'pass', process: exited, sourceEvidence: { stableDuringRun: true, before: { files, digest: sha(JSON.stringify(files)) }, after: { files, digest: sha(JSON.stringify(files)) } }, isolation: { cleanup: 'pass' }, evidence: entries }] }
  const reportFile = path.join(root, 'report.json')
  const write = (value) => fs.writeFile(reportFile, JSON.stringify(value))
  await write(report)
  assert.equal((await loadMerge(reportFile, { files })).executions.length, 1)
  await assert.rejects(() => loadMerge(reportFile, { files: [{ ...files[0], sha256: 'new-source' }] }), /stale/)
  await fs.appendFile(stdout, 'tampered')
  await assert.rejects(() => loadMerge(reportFile, { files }), /changed/)
  await fs.writeFile(stdout, check.names.map((name) => event(name)).join(''))
  const falsePass = structuredClone(report)
  falsePass.executions[0].status = 'skip'
  await write(falsePass)
  await assert.rejects(() => loadMerge(reportFile, { files }), /status/)
  const unstable = structuredClone(report)
  unstable.executions[0].sourceEvidence.stableDuringRun = false
  await write(unstable)
  await assert.rejects(() => loadMerge(reportFile, { files }), /unstable/)
  await write({ status: 'passed', scenarios: [{ id: 'M-01', status: 'passed' }] })
  await assert.rejects(() => loadMerge(reportFile, { files }), /schema/)
})

test('actual CLI plan performs no tests and refuses to overwrite an earlier evidence directory', async (t) => {
  const root = await temporary(t)
  const run = (args, name) => runProcess([process.execPath, runner, ...args], { cwd: repository, env: { ...process.env, PI_MATRIX_MODE: '', NODE_TEST_CONTEXT: '' }, timeoutMs: 10000, stdoutFile: path.join(root, `${name}.out`), stderrFile: path.join(root, `${name}.err`) })
  const listed = await run(['--list'], 'list')
  assert.equal(listed.code, 0)
  const result = JSON.parse(await fs.readFile(path.join(root, 'list.out'), 'utf8'))
  assert.equal(result.mode, 'plan-only')
  assert.equal(result.status, 'skip')
  assert.equal(result.scenarios.length, 24)
  const old = path.join(root, 'old')
  await fs.mkdir(old); await fs.writeFile(path.join(old, 'sentinel'), 'unchanged')
  const rejected = await run(['--scenario', 'M-23', '--out', old], 'reject')
  assert.equal(rejected.code, 1)
  assert.equal(await fs.readFile(path.join(old, 'sentinel'), 'utf8'), 'unchanged')
})
