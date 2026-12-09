import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { register, srcUrl, srcPath, mock } from './helpers/ts-loader.mjs'
register()
// Mutants live only in the loader's in-memory source; never alter production files.
if (process.env.PI_POLICY_MUTATION) {
  const mutation = process.env.PI_POLICY_MUTATION
  const file = srcPath('pi', 'codemode.ts')
  const original = await fs.readFile(file, 'utf8')
  const changed = mutation === 'nested-policy'
    ? original.replace('res = await host.execute(t.name, (args ?? {}) as Record<string, unknown>, ctx.signal, id)', 'res = await applyPolicyToolContract(t).execute(id, (args ?? {}) as never, ctx.signal)')
    : mutation === 'failed-store'
      ? original.replace('if (ok && result.ok)', 'if (result.ok)')
      : mutation === 'readonly-whitelist'
        ? original.replace(" && isReadonlyTool(t)", '')
        : original
  assert.notEqual(changed, original, 'the requested in-memory mutant must match the current implementation')
  mock(file, changed)
}
const { createRunCodeTool } = await import(srcUrl('pi', 'codemode.ts'))
const { executePolicyToolCall, applyPolicyToolContract, ApprovalSnapshots, snapshotToolArguments, isReadonlyTool } = await import(srcUrl('engine', 'toolExecutor.ts'))
const { createTaskResources, parseTaskResourceMarkdown } = await import(srcUrl('main', 'taskResources.ts'))
const { registerTaskResourceIpc } = await import(srcUrl('main', 'taskResourceIpc.ts'))
const { createTaskResourcesApi } = await import(srcUrl('shared', 'taskResources.ts'))
const { describeChange, confirmPreviewPage } = await import(srcUrl('shared', 'confirmPreview.ts'))
const text = (result) => result.content.filter((item) => item.type === 'text').map((item) => item.text).join('\n')
const ok = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], details: value })
const schema = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false }
const tool = (name, execute, extra = {}) => ({ name, label: name, description: name, replay: 'safe', parameters: schema, execute, ...extra })
const call = (name, args, id = 'call-1') => ({ type: 'toolCall', id, name, arguments: args })
function options(tools, extra = {}) {
  return { tools, assistantMessage: { role: 'assistant', content: [] }, context: { messages: [], tools }, ...extra }
}
async function isolated(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-policy-resources-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const workspace = path.join(root, 'workspace'), userRoot = path.join(root, 'user'), internalRoot = path.join(root, 'internal')
  await Promise.all([workspace, userRoot, internalRoot].map((dir) => fs.mkdir(dir, { recursive: true })))
  const write = async (relative, value) => { const file = path.join(root, relative); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, value); return file }
  return { root, workspace, userRoot, internalRoot, write }
}
const md = (name, body, description = 'resource description') => `---\nname: ${name}\ndescription: ${description}\n---\n${body}`

test('A-05 exact marker, empty writes, binary and long command previews do not promise a post-write review', () => {
  const marker = 'PENDING-CONTENT-UNIQUE-671'
  assert.ok(describeChange('write_file', { path: 'a', content: marker }).lines.some((line) => line.text.includes(marker)))
  assert.match(describeChange('write_file', { path: 'a', content: '' }).summary, /清空/)
  const binary = describeChange('write_file', { path: 'a', content: 'abc\0def' })
  assert.ok(binary.lines.every((line) => line.sign !== '+'))
  assert.match(binary.lines[0].text, /二进制/)
  const long = describeChange('edit_file', { old_string: 'old', new_string: 'x'.repeat(50000) + marker })
  assert.equal(long.truncated, true)
  assert.doesNotMatch(long.lines.map((line) => line.text).join('\n'), /完整.*见工具结果/)
  const full = long.blocks.find((block) => block.sign === '+').text
  const pages = Array.from({ length: Math.ceil(full.length / 12000) }, (_, index) => confirmPreviewPage(full, index).text)
  assert.equal(pages.join(''), full)
  assert.match(pages.at(-1), /PENDING-CONTENT-UNIQUE-671/)
  assert.equal(describeChange('run_command', { command: 'x'.repeat(5000) }).truncated, true)
  assert.match(describeChange('move_file', { from: 'a', to: 'b' }).summary, /不是文本差异/)
})

test('A-05 approval snapshots deep freeze, bind exact arguments, reject mutation/name/id reuse', () => {
  const approvals = new ApprovalSnapshots()
  const args = { content: 'REVIEWED', nested: { flag: true } }
  const shown = snapshotToolArguments(args)
  assert.ok(Object.isFrozen(shown.nested))
  approvals.approve('id', 'write_file', shown)
  args.content = 'REPLACED'
  assert.throws(() => approvals.consume('id', 'write_file', args), /重新确认/)
  assert.throws(() => approvals.consume('id', 'write_file', shown), /重新确认/)
  approvals.approve('id2', 'write_file', shown)
  assert.equal(approvals.consume('id2', 'write_file', shown).content, 'REVIEWED')
  assert.throws(() => approvals.consume('id2', 'write_file', shown), /重新确认/)
  approvals.approve('id3', 'write_file', shown)
  assert.throws(() => approvals.consume('id3', 'edit_file', shown), /重新确认/)
})

test('A-06/F-01 actual Pi runToolCall adapter validates, shares hooks, preserves authoritative errors and audit', async () => {
  const events = [], hooks = []; let executions = 0
  const read = tool('read_file', async () => { executions++; return ok('source') })
  const base = options([read], {
    beforeToolCall: async ({ toolCall }) => { hooks.push(`before:${toolCall.name}`); return { block: true, reason: 'disabled' } },
    afterToolCall: async () => { hooks.push('after') },
    onResult: (entry, result) => events.push({ id: entry.id, error: result.isError })
  })
  const denied = await executePolicyToolCall(call('read_file', { path: 'a' }), base)
  assert.equal(denied.isError, true); assert.equal(executions, 0); assert.match(text(denied), /disabled/)
  assert.deepEqual(hooks, ['before:read_file']); assert.equal(events[0].error, true)
  const invalid = await executePolicyToolCall(call('read_file', {}), base)
  assert.equal(invalid.isError, true); assert.equal(executions, 0); assert.equal(hooks.length, 1)
  const modified = await executePolicyToolCall(call('read_file', { path: 'a' }), options([read], { afterToolCall: async () => ({ isError: true }) }))
  assert.equal(modified.isError, true); assert.equal(executions, 1)
  const controller = new AbortController(); controller.abort()
  assert.equal((await executePolicyToolCall(call('read_file', { path: 'a' }), { ...base, signal: controller.signal })).isError, true)
  assert.equal(hooks.length, 1)
})

test('A-06 cancellation stops waiting and read retries; write failures never replay', async () => {
  let reads = 0, writes = 0
  const read = applyPolicyToolContract(tool('read_file', async () => { reads++; return reads === 1 ? { ...ok('transient'), isError: true } : ok('done') }))
  assert.equal((await read.execute('r', { path: 'a' })).isError, undefined)
  assert.equal(reads, 2)
  const write = applyPolicyToolContract(tool('write_file', async () => { writes++; throw new Error('committed but response failed') }, { replay: 'never' }))
  assert.equal((await write.execute('w', { path: 'a' })).isError, true); assert.equal(writes, 1)
  const controller = new AbortController(); let waiting = 0
  const hanging = applyPolicyToolContract(tool('read_file', async (_id, _args, signal) => { waiting++; assert.equal(signal.aborted, false); return new Promise(() => {}) }))
  const work = hanging.execute('r2', { path: 'a' }, controller.signal)
  await new Promise((resolve) => setImmediate(resolve)); controller.abort()
  assert.equal((await work).isError, true); assert.equal(waiting, 1)
  let timeouts = 0
  const timeout = applyPolicyToolContract(tool('read_file', async () => { timeouts++; return new Promise(() => {}) }), { timeoutMs: 5, retries: 1, idempotent: true, sideEffect: false })
  assert.equal((await timeout.execute('t', { path: 'a' })).isError, true); assert.equal(timeouts, 2)
})

test('A-06/C-04 real QuickJS nested policy denial and caught failures prevent host state commits', async () => {
  let executed = 0, committed = 0
  const source = tool('read_file', async () => { executed++; return ok('data') })
  const run = createRunCodeTool([source], false, {
    execute: (name, args, signal, id) => executePolicyToolCall(call(name, args, id), options([source], { signal, beforeToolCall: async () => ({ block: true, reason: 'TOOL-DISABLED' }) })),
    commitStore: () => { committed++ }
  })
  const result = await run.execute('vm', { code: 'try { await tools.read_file({path:"a"}) } catch(e) { text(String(e)) }; store("wrong", true); return "finished"' })
  assert.equal(result.isError, true); assert.equal(executed, 0); assert.equal(committed, 0)
  assert.match(text(result), /TOOL-DISABLED/)
  assert.equal(result.details.calls[0].status, 'error')
})

test('C-04 real QuickJS batch gives identical source-backed conclusion with much less model context and successful-only state', async () => {
  const docs = Array.from({ length: 12 }, (_, index) => ({ id: `source-${index}`, amount: index + 1, padding: 'raw intermediate '.repeat(200) }))
  const read = tool('read_file', async (_id, args) => ok(docs[Number(args.path)]))
  let state = {}, commits = 0
  const run = createRunCodeTool([read], false, { getStore: () => state, commitStore: (next) => { state = next; commits++ } })
  const plain = await Promise.all(docs.map((_doc, index) => read.execute(`plain-${index}`, { path: String(index) })))
  const expected = { sum: docs.reduce((sum, item) => sum + item.amount, 0), sources: docs.map((item) => item.id) }
  const result = await run.execute('batch', { code: 'let sum=0,sources=[];for(let i=0;i<12;i++){const r=await tools.read_file({path:String(i)});const d=r.details;sum+=d.amount;sources.push(d.id)}store("total",sum);text({sum,sources})' })
  assert.equal(result.isError, false, text(result)); assert.deepEqual(JSON.parse(text(result)), expected)
  const plainChars = plain.map(text).join('').length, batchChars = text(result).length
  assert.ok(batchChars < plainChars / 20, `${batchChars} vs ${plainChars}`)
  assert.equal(state.total, 78); assert.equal(commits, 1)
  const recovered = createRunCodeTool([read], false, { getStore: () => structuredClone(state), commitStore: (next) => { state = next } })
  assert.match(text(await recovered.execute('recover', { code: 'text(load("total"))' })), /78/)
  const failed = await recovered.execute('failed', { code: 'store("total",999);throw new Error("fault injection")' })
  assert.equal(failed.isError, true); assert.equal(state.total, 78)
  const huge = await recovered.execute('large', { code: 'text("X".repeat(50000))' })
  assert.ok(text(huge).length <= 16100); assert.match(text(huge), /截断/)
  const memory = await recovered.execute('memory', { code: 'return "x".repeat(128*1024*1024)' })
  assert.equal(memory.isError, true)
  const noReplay = tool('todo_write', async () => ok('side effect'))
  assert.equal(isReadonlyTool(noReplay), false)
  assert.doesNotMatch(createRunCodeTool([noReplay], false).description, /todo_write/)
  console.log(`C04_CONTEXT_FACTS ordinary=${plainChars} batch=${batchChars} sources=${expected.sources.length} total=${expected.sum}`)
})

test('C-01 skill discovery precedence, metadata-only advertisement, explicit load and malformed frontmatter', async (t) => {
  const env = await isolated(t)
  await env.write('workspace/.agents/skills/alpha/SKILL.md', md('alpha', 'WORKSPACE-SECRET-BODY'))
  await env.write('user/skills/alpha/SKILL.md', md('alpha', 'USER-SHADOWED'))
  await env.write('user/skills/beta/SKILL.md', md('beta', 'UNSELECTED-BODY-NOT-IN-PROMPT'))
  await env.write('user/skills/broken/SKILL.md', '---\nname: broken\ndescription: !execute\n---\nBAD')
  const resources = await createTaskResources({ workspaceRoots: [env.workspace], userRoot: env.userRoot, internalRoot: env.internalRoot })
  const snapshot = resources.snapshot()
  assert.equal(snapshot.resources.filter((row) => row.name === 'alpha' && row.selected)[0].scope, 'workspace')
  assert.ok(snapshot.issues.some((issue) => issue.stage === 'conflict'))
  assert.ok(snapshot.issues.some((issue) => issue.path.includes('broken')))
  assert.doesNotMatch(resources.advertisement(), /SECRET-BODY|UNSELECTED-BODY|SHADOWED/)
  assert.match((await resources.expandCommand('/skill:alpha continue')).text, /WORKSPACE-SECRET-BODY[\s\S]*continue/)
  await resources.setEnabled(snapshot.resources.find((row) => row.name === 'alpha' && row.selected).id, false)
  assert.match((await resources.loadSkill('alpha')).text, /USER-SHADOWED/)
  assert.throws(() => parseTaskResourceMarkdown('---\nname: bad\ndescription: ok\nfoo: !bad\n---\nbody'), /不支持/)
})

test('C-02 real trusted extension executes only after explicit hash-bound consent, disables old tools, isolates conflict/failure', async (t) => {
  const env = await isolated(t)
  await env.write('user/extensions/local/extension.json', JSON.stringify({ name: 'local', version: '1.0.0', description: 'test extension', entry: 'index.mjs' }))
  const entry = await env.write('user/extensions/local/index.mjs', 'export function activate({registerTool}){registerTool({name:"local_read",label:"local",description:"local",replay:"safe",readOnly:true,parameters:{type:"object",properties:{}},execute:async()=>({content:[{type:"text",text:"LOCAL-EXTENSION-RESULT"}],details:{}})})}')
  const confirmations = []
  const resources = await createTaskResources({ workspaceRoots: [env.workspace], userRoot: env.userRoot, internalRoot: env.internalRoot, confirmTrust: async (req) => { confirmations.push(req); return true } })
  assert.deepEqual((await resources.createAgentTools()).map((item) => item.name), ['load_skill'])
  const row = resources.snapshot().resources[0]
  const identity = { id: row.id, entry: row.entry, version: row.version, sha256: row.sha256 }
  await resources.trustExtension(identity)
  assert.equal(confirmations.length, 1); assert.ok(Object.isFrozen(confirmations[0]))
  const tools = await resources.createAgentTools(), read = tools.find((item) => item.name === 'local_read')
  assert.match(text(await read.execute('ext', {})), /LOCAL-EXTENSION-RESULT/)
  await resources.setEnabled(row.id, false)
  await assert.rejects(() => read.execute('disabled', {}), /状态已改变/)
  await resources.setEnabled(row.id, true)
  assert.deepEqual((await resources.createAgentTools(['local_read'])).map((item) => item.name), ['load_skill'])
  assert.ok(resources.snapshot().issues.some((issue) => /冲突/.test(issue.message)))
  await fs.appendFile(entry, '\n// changed bytes')
  assert.deepEqual((await resources.createAgentTools()).map((item) => item.name), ['load_skill'])
  await assert.rejects(() => resources.trustExtension(identity), /改变/)
})

test('C-02 async extension activation timeout isolates partial registration and does not block remaining resources', async (t) => {
  const env = await isolated(t)
  for (const name of ['hang', 'healthy']) await env.write(`user/extensions/${name}/extension.json`, JSON.stringify({ name, version: '1.0.0', description: name, entry: 'index.mjs' }))
  await env.write('user/extensions/hang/index.mjs', 'export async function activate({registerTool}){registerTool({name:"partial_tool",label:"partial",description:"partial",parameters:{type:"object"},execute:async()=>({content:[]})});await new Promise(()=>{})}')
  await env.write('user/extensions/healthy/index.mjs', 'export function activate({registerTool}){registerTool({name:"healthy_tool",label:"healthy",description:"healthy",parameters:{type:"object"},execute:async()=>({content:[{type:"text",text:"healthy"}]})})}')
  const resources = await createTaskResources({ workspaceRoots: [env.workspace], userRoot: env.userRoot, internalRoot: env.internalRoot, confirmTrust: async () => true, extensionTimeoutMs: 15 })
  for (const row of resources.snapshot().resources) await resources.trustExtension({ id: row.id, entry: row.entry, version: row.version, sha256: row.sha256 })
  const loaded = await resources.createAgentTools()
  assert.deepEqual(loaded.map((item) => item.name), ['load_skill', 'healthy_tool'])
  assert.ok(resources.snapshot().issues.some((issue) => /超时/.test(issue.message)))
  assert.equal((await resources.reload()).resources.length, 2)
})

test('C-04 real QuickJS cancellation and interrupt budget bound batches without committing speculative state', { timeout: 15000 }, async () => {
  let entered, commits = 0
  const started = new Promise((resolve) => { entered = resolve })
  const read = tool('read_file', async () => { entered(); return new Promise(() => {}) })
  const run = createRunCodeTool([read], false, { commitStore: () => { commits++ } })
  const controller = new AbortController()
  const pending = run.execute('abort-vm', { code: 'store("pending",true);await tools.read_file({path:"hang"});text("unreachable")' }, controller.signal)
  await started; controller.abort()
  assert.equal((await pending).isError, true); assert.equal(commits, 0)
  const interrupted = await run.execute('cpu-bound', { code: 'while(true){}' })
  assert.equal(interrupted.isError, true); assert.match(text(interrupted), /timeout|超时|interrupt/i)
  assert.equal(commits, 0)
})

test('C-01/C-02 IPC rejects untrusted frames; templates remain inert and state corruption fails closed', async (t) => {
  const env = await isolated(t)
  await env.write('user/prompts/summarize.md', md('summarize', 'literal {{value}}'))
  const resources = await createTaskResources({ workspaceRoots: [env.workspace], userRoot: env.userRoot, internalRoot: env.internalRoot })
  const handlers = new Map(), changed = []
  const dispose = registerTaskResourceIpc({ ipc: { handle: (name, fn) => handlers.set(name, fn), removeHandler: (name) => handlers.delete(name) }, resources, authorizeSender: (event) => event.trusted === true, onChanged: () => changed.push(true) })
  const denied = await handlers.get('taskResources:list')({ trusted: false })
  assert.equal(denied.ok, false)
  const api = createTaskResourcesApi((channel, payload) => handlers.get(channel)({ trusted: true }, payload))
  const shellish = '$(not-a-command); process.exit(9) {{recursive}}'
  const expanded = await api.expand(`/prompt:summarize value=${JSON.stringify(shellish)}`)
  assert.equal(expanded.value.text, `literal ${shellish}`)
  await api.reload(); assert.equal(changed.length, 1)
  await env.write('internal/task-resources.json', '{broken')
  await api.reload()
  const row = resources.snapshot().resources[0]
  assert.equal((await api.setEnabled(row.id, false)).ok, false)
  assert.ok(resources.snapshot().issues.some((issue) => issue.stage === 'state'))
  dispose(); assert.equal(handlers.size, 0)
})
