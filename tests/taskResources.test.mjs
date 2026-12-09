import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createTaskResources, parseTaskResourceMarkdown, substituteTaskPrompt } from '../src/main/taskResources.ts'

const md = (name, body = 'SECRET_SKILL_BODY', description = `Description ${name}`) => `---\nname: ${name}\ndescription: ${description}\n---\n${body}`
async function fixture(t, overrides = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'task-resources-test-'))
  t.after(() => fs.rm(base, { recursive: true, force: true }))
  const workspace = path.join(base, 'workspace')
  const userRoot = path.join(base, 'user')
  const internalRoot = path.join(base, 'internal')
  const options = { workspaceRoots: [workspace], userRoot, internalRoot, ...overrides }
  const put = async (relative, text) => {
    const file = path.join(base, relative)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, text)
    return file
  }
  const skill = (name, body, scope = 'workspace/.agents') => put(`${scope}/skills/${name}/SKILL.md`, md(name, body))
  const extension = async (name, code, version = '1.0.0') => {
    const folder = `workspace/.agents/extensions/${name}`
    await put(`${folder}/extension.json`, JSON.stringify({ name, version, description: `Extension ${name}`, entry: 'index.mjs' }))
    return put(`${folder}/index.mjs`, code)
  }
  return { base, workspace, userRoot, internalRoot, options, put, skill, extension, create: () => createTaskResources(options) }
}
const trustOf = (row) => ({ id: row.id, entry: row.entry, version: row.version, sha256: row.sha256 })
const toolCode = (name, text = 'ok') => `export function activate({ registerTool }) { registerTool({ name: ${JSON.stringify(name)}, label: 'Test', description: 'Test tool', parameters: { type: 'object', properties: {}, additionalProperties: false }, execute: async () => ({ content: [{ type: 'text', text: ${JSON.stringify(text)} }], details: {} }) }); }`

// Every test explicitly injects roots: no config.ts, paths.ts, home-directory resolver, or credentials imports.
test('metadata-only discovery; workspace .agents > workspace .pi > user; disabled winner falls back', async (t) => {
  const f = await fixture(t)
  await f.skill('review', 'workspace body')
  await f.skill('review', 'pi body', 'workspace/.pi')
  await f.skill('review', 'user body', 'user')
  const service = await f.create()
  const snapshot = service.snapshot()
  assert.equal(snapshot.resources.length, 3)
  assert.equal(snapshot.resources.filter((row) => row.selected).length, 1)
  assert.equal(snapshot.issues.filter((row) => row.stage === 'conflict').length, 2)
  assert.doesNotMatch(JSON.stringify(snapshot), /workspace body|pi body|user body/)
  assert.doesNotMatch(service.advertisement(), /workspace body|pi body|user body/)
  assert.match((await service.loadSkill('review')).text, /workspace body/)
  const winner = snapshot.resources.find((row) => row.selected)
  await service.setEnabled(winner.id, false)
  assert.match((await service.loadSkill('review')).text, /pi body/)
  const persisted = await f.create()
  assert.match((await persisted.loadSkill('review')).text, /pi body/)
})

test('load_skill reads on demand, validates input, supports abort and explicit skill expansion', async (t) => {
  const f = await fixture(t)
  const file = await f.skill('review')
  const service = await f.create()
  const tools = await service.createAgentTools()
  assert.deepEqual(tools.map((tool) => tool.name), ['load_skill'])
  await fs.writeFile(file, md('review', 'FRESH_BODY'))
  const result = await tools[0].execute('call', { name: 'review' })
  assert.match(result.content[0].text, /FRESH_BODY/)
  assert.match((await service.expandCommand('/skill:review check it')).text, /FRESH_BODY[\s\S]*check it/)
  assert.match((await service.expandCommand('/skill review spaced syntax')).text, /FRESH_BODY[\s\S]*spaced syntax/)
  await assert.rejects(tools[0].execute('call', { name: 42 }), /name/)
  const controller = new AbortController(); controller.abort()
  await assert.rejects(tools[0].execute('call', { name: 'review' }, controller.signal), /abort/i)
  await assert.rejects(service.loadSkill('../review'), /未发现/)
  await fs.rm(file)
  await assert.rejects(service.loadSkill('review'), /ENOENT/)
  assert.ok(service.snapshot().issues.some((issue) => issue.stage === 'load'))
})

test('official frontmatter reports malformed YAML, mismatched names and missing/non-string descriptions', async (t) => {
  const f = await fixture(t)
  const invalid = ['no frontmatter', '---\nname: bad\n', '---\nname: bad\nname: bad\ndescription: x\n---\nx', md('other'), '---\nname: bad\n---\nx', '---\nname: bad\ndescription: !!js/function x\n---\nx', '---\nname: bad\ndescription: [not, a, string]\n---\nx']
  const files = []
  for (let i = 0; i < invalid.length; i++) files.push(await f.put(`workspace/.agents/skills/bad-${i}/SKILL.md`, invalid[i]))
  const service = await f.create()
  assert.equal(service.snapshot().resources.length, 0)
  for (const file of files) assert.ok(service.snapshot().issues.some((issue) => issue.path === file && issue.stage === 'discover'))
  assert.equal(parseTaskResourceMarkdown('---\nname: good\ndescription: >\n  first\n  second\n---\nbody').description, 'first second')
  assert.equal(parseTaskResourceMarkdown(md('good', 'x', '"escaped \\" text"')).name, 'good')
})

test('managed discovery follows official skill defaults, structured metadata and native template naming/description', async (t) => {
  const f = await fixture(t)
  const skill = await f.put('workspace/.agents/skills/native/SKILL.md', '---\ndescription: Native instructions\ndisable-model-invocation: true\nmetadata:\n  labels: [review, offline]\n---\nNATIVE_BODY')
  const template = await f.put('workspace/.agents/prompts/native.md', 'First line becomes the description\nTopic={{topic}}; position=$1')
  const named = await f.put('workspace/.agents/prompts/filename.md', '---\nname: ignored-by-official-template-parser\ndescription: Native template\nargument-hint: "<topic>"\nmetadata: {review: true}\n---\nTopic={{topic}}')
  const service = await f.create()
  assert.equal(service.snapshot().issues.length, 0)
  assert.deepEqual(service.snapshot().resources.map((row) => [row.kind, row.name, row.description]), [
    ['skill', 'native', 'Native instructions'], ['prompt', 'filename', 'Native template'],
    ['prompt', 'native', 'First line becomes the description']
  ])
  assert.equal(service.snapshot().resources.find((row) => row.path === skill).selected, true)
  assert.equal(service.snapshot().resources.find((row) => row.path === template).selected, true)
  assert.equal(service.snapshot().resources.find((row) => row.path === named).selected, true)
  assert.match((await service.loadSkill('native')).text, /NATIVE_BODY/)
  assert.equal((await service.expandCommand('/prompt:native topic=review')).text, 'First line becomes the description\nTopic=review; position=$1')
  assert.equal((await service.expandCommand('/prompt:filename topic=review')).text, 'Topic=review')
  assert.equal(parseTaskResourceMarkdown('---\nname: native\ndescription: Native\nmetadata: {labels: [review]}\ndisable-model-invocation: true\n---\nbody').body, 'body')
})

test('malformed SDK templates surface official diagnostics without falling back to the legacy parser', async (t) => {
  const f = await fixture(t)
  const file = await f.put('workspace/.agents/prompts/broken.md', '---\ndescription: [unterminated\n---\nTopic={{topic}}')
  const service = await f.create()
  assert.equal(service.snapshot().resources.length, 0)
  assert.ok(service.snapshot().issues.some((issue) => issue.path === file && /YAML|flow|collection|parse/i.test(issue.message)))
  await assert.rejects(service.expandCommand('/prompt:broken topic=review'), /未发现/)
  await fs.writeFile(file, '---\ndescription: Repaired template\nargument-hint: "<topic>"\n---\nTopic={{topic}}')
  await service.reload()
  assert.equal((await service.expandCommand('/prompt:broken topic=review')).text, 'Topic=review')
})

test('prompt arguments remain strings: no shell, recursive expansion, or implicit unknown command expansion', async (t) => {
  const f = await fixture(t)
  await f.put('user/prompts/summary.md', md('summary', 'Topic={{topic}}; text={{text}}; twice={{text}}'))
  const service = await f.create()
  const marker = path.join(f.base, 'must-not-exist')
  const shell = `$(touch ${marker})`
  const expanded = await service.expandCommand(`/prompt:summary topic="test topic" text=${JSON.stringify(shell)}`)
  assert.equal(expanded.text, `Topic=test topic; text=${shell}; twice=${shell}`)
  assert.equal(await fs.stat(marker).then(() => true, () => false), false)
  assert.equal(substituteTaskPrompt('{{text}}', { text: '{{unresolved}}' }), '{{unresolved}}')
  await assert.rejects(service.expandCommand('/prompt:summary topic=x'), /缺少模板参数/)
  await assert.rejects(service.expandCommand('/prompt:summary topic=x text=y extra=z'), /未知模板参数/)
  await assert.rejects(service.expandCommand('/prompt:summary topic=x topic=y text=z'), /重复模板参数/)
  await assert.rejects(service.expandCommand('/prompt:summary topic="bad'), /参数格式/)
  await assert.rejects(service.expandCommand('/skill'), /使用/)
  assert.deepEqual(await service.expandCommand('/other unchanged'), { text: '/other unchanged' })
})

test('untrusted extension never executes top-level code, even after reload or tool assembly', async (t) => {
  const f = await fixture(t)
  const marker = path.join(f.base, 'executed')
  await f.extension('unsafe', `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'bad'); ${toolCode('unsafe_tool')}`)
  const service = await f.create()
  assert.equal(service.snapshot().resources[0].trusted, false)
  assert.doesNotMatch(JSON.stringify(service.snapshot()), /writeFileSync/)
  await service.createAgentTools()
  await service.reload()
  await service.createAgentTools()
  await assert.rejects(service.trustExtension(trustOf(service.snapshot().resources[0])), /明确确认/)
  assert.equal(await fs.stat(marker).then(() => true, () => false), false)
  assert.equal(await fs.stat(path.join(f.internalRoot, 'task-resources.json')).then(() => true, () => false), false)
})

test('explicit exact trust loads actual host JS; persists atomically; disable and revoke block stale tools', async (t) => {
  const approvals = []
  const f = await fixture(t, { confirmTrust: async (request) => { approvals.push(request); return true } })
  const marker = path.join(f.base, 'executed')
  await f.extension('trusted', `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'yes'); ${toolCode('trusted_tool', 'actual result')}`)
  const service = await f.create()
  const row = service.snapshot().resources[0]
  const trust = trustOf(row)
  await service.trustExtension(trust)
  assert.equal(approvals.length, 1)
  assert.equal(Object.isFrozen(approvals[0]), true)
  assert.equal(await fs.stat(marker).then(() => true, () => false), false, 'trust itself must not execute')
  const tools = await service.createAgentTools()
  const tool = tools.find((item) => item.name === 'trusted_tool')
  assert.equal(await fs.readFile(marker, 'utf8'), 'yes')
  assert.equal((await tool.execute('1', {})).content[0].text, 'actual result')
  assert.deepEqual((await fs.readdir(f.internalRoot)), ['task-resources.json'])
  assert.equal((await f.create()).snapshot().resources[0].trusted, true)
  await service.setEnabled(row.id, false)
  await assert.rejects(tool.execute('2', {}), /状态已改变/)
  assert.deepEqual((await service.createAgentTools()).map((item) => item.name), ['load_skill'])
  await service.setEnabled(row.id, true)
  const fresh = (await service.createAgentTools()).find((item) => item.name === 'trusted_tool')
  await service.revokeExtension(row.id)
  await assert.rejects(fresh.execute('3', {}), /状态已改变/)
  assert.equal((await f.create()).snapshot().resources[0].trusted, false)
})

test('successful trust advances the policy generation and invalidates prior tool handles', async (t) => {
  const f = await fixture(t, { confirmTrust: async () => true })
  await f.skill('review')
  await f.extension('trusted', toolCode('trusted_tool'))
  const service = await f.create()
  const before = service.snapshot()
  const old = (await service.createAgentTools()).find((tool) => tool.name === 'load_skill')
  const result = await service.trustExtension(trustOf(before.resources.find((row) => row.kind === 'extension')))
  assert.equal(result.generation, before.generation + 1, 'the visible policy version must change when trust changes')
  assert.equal(result.catalogId, before.catalogId)
  await assert.rejects(old.execute('old-policy', { name: 'review' }), /代次已改变/)
})

test('failed template expansion records no successful load and provenance hashes exact CRLF bytes', async (t) => {
  const f = await fixture(t)
  const raw = '\uFEFF---\r\nname: summary\r\ndescription: Summary\r\n---\r\nTopic={{topic}}\r\n'
  const file = await f.put('user/prompts/summary.md', raw)
  const service = await f.create()
  await assert.rejects(service.expandCommand('/prompt:summary'), /缺少模板参数/)
  assert.deepEqual(service.snapshot().loaded, [], 'failed expansion cannot be advertised as loaded')
  const expanded = await service.expandCommand('/prompt:summary topic=review')
  assert.equal(expanded.source.sha256, service.snapshot().resources.find((row) => row.path === file).sha256, 'discovery and load hash the same unnormalized bytes')
  assert.equal(service.snapshot().loaded.length, 1)
})

test('changed entry, version, manifest or code requires new exact approval, before any execution', async (t) => {
  let confirmed = 0
  const f = await fixture(t, { confirmTrust: async () => { confirmed++; return true } })
  const entry = await f.extension('changing', toolCode('changing_tool'))
  const service = await f.create()
  const original = trustOf(service.snapshot().resources[0])
  await assert.rejects(service.trustExtension({ ...original, sha256: '0'.repeat(64) }), /已改变/)
  assert.equal(confirmed, 0)
  await service.trustExtension(original)
  const tool = (await service.createAgentTools()).find((item) => item.name === 'changing_tool')
  await fs.appendFile(entry, '\n// content changed')
  await assert.rejects(tool.execute('1', {}), /已改变/)
  assert.deepEqual((await service.createAgentTools()).map((item) => item.name), ['load_skill'])
  await service.reload()
  assert.equal(service.snapshot().resources[0].trusted, false)
  await assert.rejects(service.trustExtension(original), /已改变/)
  await service.trustExtension(trustOf(service.snapshot().resources[0]))
  const manifest = path.join(path.dirname(entry), 'extension.json')
  await fs.writeFile(manifest, JSON.stringify({ name: 'changing', version: '1.0.1', description: 'new', entry: 'index.mjs' }))
  assert.deepEqual((await service.createAgentTools()).map((item) => item.name), ['load_skill'])
  await service.reload()
  assert.equal(service.snapshot().resources[0].trusted, false)
})

test('changing bytes during human confirmation is rejected and never persisted', async (t) => {
  let file
  const f = await fixture(t, { confirmTrust: async () => { await fs.appendFile(file, '\n// changed during confirmation'); return true } })
  file = await f.extension('race', toolCode('race_tool'))
  const service = await f.create()
  await assert.rejects(service.trustExtension(trustOf(service.snapshot().resources[0])), /已改变/)
  assert.equal(service.snapshot().resources[0].trusted, false)
})

for (const change of ['revoke', 'disable-enable', 'reload']) test(`C06 ${change} during trust approval cannot restore stale consent`, async (t) => {
  let show, accept
  const shown = new Promise((resolve) => { show = resolve })
  const answer = new Promise((resolve) => { accept = resolve })
  const f = await fixture(t, { confirmTrust: async () => { show(); return answer } })
  const marker = path.join(f.base, 'must-not-activate')
  await f.extension('trust-race', `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'bad'); ${toolCode('trust_race_tool')}`)
  const service = await f.create(), row = service.snapshot().resources[0]
  const approving = service.trustExtension(trustOf(row))
  const rejected = assert.rejects(approving, /资源状态已改变|重新确认/)
  await shown
  try {
    if (change === 'revoke') await service.revokeExtension(row.id)
    else if (change === 'reload') await service.reload()
    else { await service.setEnabled(row.id, false); await service.setEnabled(row.id, true) }
  } finally { accept(true) }
  await rejected
  assert.equal(service.snapshot().resources[0].trusted, false)
  assert.equal((await f.create()).snapshot().resources[0].trusted, false, 'stale approval is not persisted')
  assert.deepEqual((await service.createAgentTools()).map((tool) => tool.name), ['load_skill'])
  await assert.rejects(fs.stat(marker), { code: 'ENOENT' })
  // A fresh explicit confirmation after the change is still allowed.
  await service.trustExtension(trustOf(service.snapshot().resources[0]))
  assert.equal((await f.create()).snapshot().resources[0].trusted, true)
})

test('extension failures and collisions discard that extension atomically and keep healthy tools', async (t) => {
  const f = await fixture(t, { confirmTrust: async () => true })
  await f.extension('a-fail', `${toolCode('partial_tool')}\nthrow new Error('isolated failure')`)
  await f.extension('b-collision', toolCode('read_file'))
  await f.extension('c-good', toolCode('custom_tool'))
  await f.extension('d-duplicate', toolCode('custom_tool'))
  await f.extension('e-host', toolCode('mcp_reserved'))
  const service = await f.create()
  for (const row of service.snapshot().resources) await service.trustExtension(trustOf(row))
  const tools = await service.createAgentTools(['mcp_reserved'])
  assert.deepEqual(tools.map((tool) => tool.name), ['load_skill', 'custom_tool'])
  assert.equal(service.snapshot().issues.filter((issue) => issue.stage === 'extension').length, 4)
  await assert.rejects(service.createAgentTools(new Set(['load_skill']).values()), /冲突/)
})

test('invalid bundle, missing activate, runtime error and sibling imports are visible and isolated', async (t) => {
  const f = await fixture(t, { confirmTrust: async () => true })
  await f.extension('bad-syntax', 'this is not javascript')
  await f.extension('missing-activate', 'export const value = 1')
  await f.extension('relative-import', "import './unhashed.mjs'; export function activate() {}")
  await f.extension('runtime-failure', `export function activate({registerTool}) { registerTool({ name: 'throws_tool', label:'Throws', description:'Throws', parameters:{type:'object',properties:{}}, execute:async()=>{ throw new Error('visible runtime failure') } }) }`)
  const service = await f.create()
  for (const row of service.snapshot().resources) await service.trustExtension(trustOf(row))
  const tools = await service.createAgentTools()
  await assert.rejects(tools.find((tool) => tool.name === 'throws_tool').execute('1', {}), /visible runtime failure/)
  assert.equal(service.snapshot().issues.filter((issue) => issue.stage === 'extension').length, 4)
})

test('rejects unsafe roots, manifest entry traversal and symlinks without reading target content', async (t) => {
  const f = await fixture(t)
  await assert.rejects(createTaskResources({ ...f.options, userRoot: 'relative' }), /绝对路径/)
  await assert.rejects(createTaskResources({ ...f.options, internalRoot: f.workspace }), /重叠/)
  await f.put('workspace/.agents/extensions/escape/extension.json', JSON.stringify({ name: 'escape', description: 'bad', version: '1.0.0', entry: '../outside.mjs' }))
  await f.skill('safe')
  await fs.mkdir(path.join(f.userRoot, 'skills'), { recursive: true })
  // Directory junctions work without the Windows symlink privilege.
  await fs.symlink(path.join(f.workspace, '.agents', 'skills', 'safe'), path.join(f.userRoot, 'skills', 'linked'), 'junction')
  const service = await f.create()
  assert.equal(service.snapshot().resources.length, 1)
  assert.equal(service.snapshot().issues.filter((issue) => issue.stage === 'discover').length, 2)
})

test('corrupt or symlinked internal state fails closed; never restores revoked trust from backup', async (t) => {
  const f = await fixture(t, { confirmTrust: async () => true })
  await f.extension('sample', toolCode('sample_tool'))
  let service = await f.create()
  await service.trustExtension(trustOf(service.snapshot().resources[0]))
  const stateFile = path.join(f.internalRoot, 'task-resources.json')
  await fs.copyFile(stateFile, `${stateFile}.bak`)
  await fs.writeFile(stateFile, '{broken')
  service = await f.create()
  assert.ok(service.snapshot().issues.some((issue) => issue.stage === 'state'))
  assert.equal(service.snapshot().resources[0].trusted, false)
  assert.deepEqual((await service.createAgentTools()).map((tool) => tool.name), ['load_skill'])
  await assert.rejects(service.setEnabled(service.snapshot().resources[0].id, false), /状态损坏/)
  assert.equal(await fs.readFile(stateFile, 'utf8'), '{broken')
})

test('internal write guard denies trust persistence; concurrent state mutations retain all changes', async (t) => {
  const f = await fixture(t, { confirmTrust: async () => true })
  await f.skill('one'); await f.skill('two')
  let service = await f.create()
  const [one, two] = service.snapshot().resources
  await Promise.all([service.setEnabled(one.id, false), service.setEnabled(two.id, false)])
  service = await f.create()
  assert.ok(service.snapshot().resources.every((row) => !row.enabled))
  const denied = await createTaskResources({ ...f.options, assertInternalWritable: () => { throw new Error('managed path denied') } })
  assert.ok(denied.snapshot().issues.some((issue) => /managed path denied/.test(issue.message)))
  await assert.rejects(denied.setEnabled(one.id, true), /状态损坏|managed path denied/)
})

test('activation registers all tools transactionally, and explicit denial never activates', async (t) => {
  const f = await fixture(t, { confirmTrust: async () => false })
  await f.extension('partial', `export function activate({registerTool}) { const tool = {name:'partial_tool',label:'Partial',description:'Partial',parameters:{type:'object'},execute:async()=>({content:[],details:{}})}; registerTool(tool); throw new Error('activation failed after registering') }`)
  let service = await f.create()
  await assert.rejects(service.trustExtension(trustOf(service.snapshot().resources[0])), /明确确认/)
  assert.deepEqual((await service.createAgentTools()).map((tool) => tool.name), ['load_skill'])
  service = await createTaskResources({ ...f.options, confirmTrust: async () => true })
  await service.trustExtension(trustOf(service.snapshot().resources[0]))
  assert.deepEqual((await service.createAgentTools()).map((tool) => tool.name), ['load_skill'])
  assert.ok(service.snapshot().issues.some((issue) => /activation failed after registering/.test(issue.message)))
})

test('junctioned internal state directory is rejected before reading or writing any external state', async (t) => {
  const f = await fixture(t)
  await f.skill('safe')
  const outside = path.join(f.base, 'outside')
  await fs.mkdir(outside)
  await fs.writeFile(path.join(outside, 'task-resources.json'), 'DO_NOT_READ_OR_OVERWRITE')
  await fs.symlink(outside, f.internalRoot, 'junction')
  const service = await f.create()
  assert.ok(service.snapshot().issues.some((issue) => issue.stage === 'state' && /联接|链接/.test(issue.message)))
  await assert.rejects(service.setEnabled(service.snapshot().resources[0].id, false), /状态损坏/)
  assert.equal(await fs.readFile(path.join(outside, 'task-resources.json'), 'utf8'), 'DO_NOT_READ_OR_OVERWRITE')
})

test('reload discovers edits and additions, invalidates stale extension handles, and keeps metadata passive', async (t) => {
  const f = await fixture(t, { confirmTrust: async () => true })
  await f.skill('first')
  await f.extension('live', toolCode('live_tool'))
  const service = await f.create()
  const extension = service.snapshot().resources.find((row) => row.kind === 'extension')
  await service.trustExtension(trustOf(extension))
  const tool = (await service.createAgentTools()).find((row) => row.name === 'live_tool')
  await f.skill('second', 'NEW_BODY')
  assert.equal(service.snapshot().resources.some((row) => row.name === 'second'), false)
  await service.reload()
  assert.ok(service.snapshot().resources.some((row) => row.name === 'second'))
  assert.equal(service.snapshot().resources.find((row) => row.id === extension.id).trusted, true, 'unchanged bytes retain exact approval across reload')
  assert.doesNotMatch(service.advertisement(), /NEW_BODY/)
  await assert.rejects(tool.execute('call', {}), /状态已改变/)
  const rebuilt = (await service.createAgentTools()).find((row) => row.name === 'live_tool')
  assert.equal((await rebuilt.execute('fresh', {})).content[0].text, 'ok')
  await service.reload()
  await assert.rejects(rebuilt.execute('stale-after-second-reload', {}), /状态已改变/)
  assert.equal((await (await service.createAgentTools()).find((row) => row.name === 'live_tool').execute('second-fresh', {})).content[0].text, 'ok')
})
