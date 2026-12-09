import test from 'node:test'
import assert from 'node:assert/strict'
import { deriveContext, summarizeEvidence, toolMessageGroups, estimateTokens, compactMessages } from '../src/pi/context.ts'

const user = (text) => ({ role: 'user', content: text, timestamp: 1 })
const assistant = (content) => ({ role: 'assistant', content, timestamp: 2 })
const result = (id, text, isError = false) => ({ role: 'toolResult', toolCallId: id, toolName: id, content: [{ type: 'text', text }], isError, timestamp: 3 })
const call = (id) => ({ type: 'toolCall', id, name: 'write_file', arguments: { path: `${id}.md`, content: 'unique committed text' } })

test('B01 offline projection retains early constraints, typed artifact evidence, failed attempts and immutable raw source', () => {
  const history = [user('唯一约束：只改临时目录；禁止重复写入。'), assistant([call('written'), call('failed')]),
    { ...result('written', 'saved successfully'), details: { refs: [{ type: 'paper', id: 'same-id', rev: 4 }] } }, result('failed', 'permission denied', true)]
  for (let i = 0; i < 12; i++) history.push(assistant([{ type: 'text', text: `analysis-${i} ` + 'x'.repeat(4000) }]))
  history.push(user('继续验证已经保存的文稿。'))
  const original = structuredClone(history)
  const derived = deriveContext(history, 6000, { outputTokens: 512, systemPrompt: 'system', tools: [{ name: 'write_file' }] })
  assert.ok(derived.state.summary)
  assert.equal(derived.state.summary.goalsAndConstraints[0].text, history[0].content)
  assert.deepEqual(derived.state.summary.operations.map((op) => op.status), ['done', 'failed'])
  assert.deepEqual(derived.state.summary.operations[0].artifactAndVersion.refs[0], { type: 'paper', id: 'same-id', rev: 4 })
  assert.ok(derived.state.afterTokens < derived.state.beforeTokens)
  assert.equal(derived.state.summaryCost, 0)
  assert.equal(derived.messages.at(-1).content, history.at(-1).content)
  assert.deepEqual(history, original)
  assert.deepEqual(JSON.parse(JSON.stringify(derived.state)), derived.state, 'derived metadata survives JSON persistence')
  const changed = structuredClone(history); changed[0].content += 'changed'
  assert.notEqual(summarizeEvidence(changed, derived.state.summary.source.to).source.hash, derived.state.summary.source.hash)
})

test('B02 whole multi-tool batches retain errors/images and discard orphan or incomplete calls', () => {
  const image = { type: 'image', data: 'AA==', mimeType: 'image/png' }
  const history = [user('read'), assistant([call('a'), call('b')]), result('a', 'ok'), { ...result('b', 'failed', true), content: [image, { type: 'text', text: 'failed' }] }, result('orphan', 'must never reach provider'), assistant([call('missing')]), user('continue')]
  const groups = toolMessageGroups(history)
  assert.equal(groups.length, 3)
  assert.deepEqual(groups[1].messages.map((message) => message.role), ['assistant', 'toolResult', 'toolResult'])
  const derived = deriveContext(history, 32000, { outputTokens: 1024 })
  assert.equal(derived.messages.some((message) => message.toolCallId === 'orphan'), false)
  assert.equal(derived.messages.some((message) => message.content?.some?.((block) => block.id === 'missing')), false)
  assert.ok(derived.messages.find((message) => message.toolCallId === 'b').isError)
  assert.ok(estimateTokens([{ ...user('image'), content: [image] }]) >= 6000)
})

test('B01 summary failure preserves previous projection and originals instead of silently losing history', () => {
  const history = [user('constraint'), ...Array.from({ length: 8 }, () => assistant([{ type: 'text', text: 'x'.repeat(5000) }])), user('next')]
  const previous = deriveContext(history, 4000).state
  const original = structuredClone(history)
  const failed = deriveContext(history, 3000, { previous, summarize: () => { throw new Error('injected summary failure') } })
  assert.match(failed.error, /injected summary failure/)
  assert.deepEqual(failed.messages, history)
  assert.deepEqual(failed.state, previous)
  assert.deepEqual(history, original)
})

test('B02 budget reserves output, system prompt, schemas and images', () => {
  const history = [user('constraint'), ...Array.from({ length: 9 }, () => assistant([{ type: 'text', text: 'x'.repeat(3000) }])), user('next')]
  const first = deriveContext(history, 6000, { outputTokens: 500 })
  const reserved = deriveContext(history, 6000, { outputTokens: 500, systemPrompt: 's'.repeat(2000), tools: [{ schema: 't'.repeat(2000) }] })
  assert.ok(reserved.state.reservedTokens > first.state.reservedTokens + 900)
  assert.ok(reserved.state.afterTokens <= first.state.afterTokens)
})

test('B01 40k historical constraint is a bounded source reference and the final request fits a 4000 window', () => {
  const history = [user('EARLY-UNIQUE-CONSTRAINT ' + 'x'.repeat(40000) + ' TAIL-CONSTRAINT'),
    ...Array.from({ length: 8 }, () => assistant([{ type: 'text', text: 'analysis '.repeat(5000) }])), user('continue safely')]
  const original = structuredClone(history)
  const derived = deriveContext(history, 4000, { outputTokens: 512 })
  assert.equal(derived.error, undefined)
  assert.equal(derived.overflow, undefined)
  assert.ok(derived.state.afterTokens + derived.state.reservedTokens <= 4000)
  assert.match(derived.state.summary.text, /EARLY-UNIQUE-CONSTRAINT/)
  assert.match(derived.state.summary.text, /TAIL-CONSTRAINT/)
  const constraint = derived.state.summary.goalsAndConstraints[0]
  assert.ok(constraint.text.length < 2000)
  assert.equal(constraint.source, 0)
  assert.equal(constraint.reference.chars, history[0].content.length)
  assert.match(constraint.reference.sha256, /^[a-f0-9]{64}$/)
  assert.deepEqual(history, original)
})

test('B01 nested 60k details and arguments cannot make evidence summaries grow beyond their source', () => {
  const history = [user('preserve the receipt'), assistant([{ ...call('saved'), arguments: { path: 'saved.md', nested: { items: [{ payload: 'a'.repeat(60000) }] } } }]),
    { ...result('saved', 'SUCCESS-COMMITTED'), details: { refs: [{ type: 'paper', id: 'receipt-id', rev: 9 }], nested: { rows: [{ payload: 'd'.repeat(60000) }] } } },
    ...Array.from({ length: 8 }, () => assistant([{ type: 'text', text: 'x'.repeat(5000) }])), user('verify without writing again')]
  const original = structuredClone(history)
  const summary = summarizeEvidence(history, history.length - 1)
  assert.ok(JSON.stringify(summary.operations[0].arguments).length < 6000)
  assert.ok(JSON.stringify(summary.operations[0].artifactAndVersion).length < 6000)
  assert.match(JSON.stringify(summary.operations[0].artifactAndVersion), /fullSource/)
  const derived = deriveContext(history, 4000, { outputTokens: 512 })
  assert.equal(derived.error, undefined)
  assert.ok(derived.state.afterTokens < derived.state.beforeTokens)
  assert.ok(derived.state.afterTokens + derived.state.reservedTokens <= 4000)
  assert.equal(derived.state.summary.operations[0].status, 'done')
  assert.match(derived.state.summary.operations[0].evidence, /SUCCESS-COMMITTED/)
  assert.deepEqual(history, original)
})

test('B02 a partial multi-tool batch preserves committed and uncertain effects on the normal path', () => {
  const history = [user('write both once'), assistant([call('saved'), call('uncertain')]), result('saved', 'SUCCESS-COMMITTED'), user('continue by checking uncertain effects')]
  const original = structuredClone(history)
  const derived = deriveContext(history, 32000, { outputTokens: 512 })
  assert.equal(derived.error, undefined)
  assert.ok(derived.state.summary, 'filtered batches must produce evidence even below the compression threshold')
  assert.equal(derived.state.summary.operations.find((op) => op.id === 'saved').status, 'done')
  assert.equal(derived.state.summary.operations.find((op) => op.id === 'uncertain').status, 'unknown')
  assert.equal(derived.state.summary.operations.find((op) => op.id === 'saved').resultSource, 2)
  assert.match(JSON.stringify(derived.messages), /SUCCESS-COMMITTED/)
  assert.match(derived.state.summary.limitations, /unknown.*verif/i)
  assert.deepEqual(toolMessageGroups(derived.messages).flatMap((group) => group.messages), derived.messages)
  assert.deepEqual(history, original)
})

test('B02 orphan success is evidence and repeated tool IDs bind only to their own batch', () => {
  const history = [user('once'), assistant([call('same')]), result('same', 'first SUCCESS-COMMITTED'),
    assistant([call('same'), call('missing')]), result('orphan', 'orphan committed receipt'), user('verify')]
  const derived = deriveContext(history, 32000, { outputTokens: 512 })
  assert.equal(derived.error, undefined)
  assert.match(JSON.stringify(derived.messages), /orphan committed receipt/)
  assert.equal(derived.state.summary.operations.find((op) => op.source === 3 && op.id === 'same').status, 'unknown')
  assert.equal(derived.messages.some((message) => message.toolCallId === 'orphan'), false)
})

test('B01 uncompressible current instructions or reserves return explicit overflow and unchanged context', () => {
  for (const [history, options] of [[[user('current '.repeat(5000))], { outputTokens: 512 }],
    [[user('small')], { outputTokens: 5000 }]]) {
    const derived = deriveContext(history, 4000, options)
    assert.equal(derived.messages, history)
    assert.equal(derived.overflow.reason, 'budget_exceeded')
    assert.ok(derived.overflow.tokens + derived.overflow.reservedTokens > derived.overflow.contextWindow)
    assert.match(derived.error, /budget|预算|窗口/i)
  }
})

test('B01 failed or oversized summaries preserve the old state and expose current overflow to the caller', () => {
  const history = [user('old'), ...Array.from({ length: 8 }, () => assistant([{ type: 'text', text: 'x'.repeat(5000) }])), user('current')]
  const previous = deriveContext(history, 4000).state
  for (const summarize of [() => { throw new Error('summary failed') }, (messages, to) => ({ ...summarizeEvidence(messages, to), text: 'x'.repeat(60000) })]) {
    const derived = deriveContext(history, 3000, { previous, summarize })
    assert.equal(derived.messages, history)
    assert.equal(derived.state, previous)
    assert.ok(derived.overflow)
    assert.ok(derived.overflow.tokens + derived.overflow.reservedTokens > 3000)
    assert.ok(derived.error)
  }
})

test('B01 recursive bounds cover wide arrays, object keys and deeply nested fields', () => {
  const wide = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`key-${index}-${'k'.repeat(500)}`, { payload: 'v'.repeat(2000) }]))
  const history = [assistant([{ ...call('bounded'), arguments: { rows: Array.from({ length: 20 }, () => wide) } }]),
    { ...result('bounded', 'committed'), details: { nested: { nested: { nested: { nested: wide } } } } }]
  const original = structuredClone(history)
  const summary = summarizeEvidence(history, history.length)
  assert.ok(JSON.stringify(summary.operations[0].arguments).length < 6000)
  assert.ok(JSON.stringify(summary.operations[0].artifactAndVersion).length < 6000)
  assert.deepEqual(history, original)
})

test('B02 a window too small for all operation receipts fails instead of deleting successful or uncertain effects', () => {
  const history = [user('perform once')]
  for (let index = 0; index < 25; index++) history.push(assistant([call(`done-${index}`), call(`unknown-${index}`)]), result(`done-${index}`, `SUCCESS-COMMITTED-${index}`))
  history.push(user('verify every uncertain effect before doing anything else'))
  const derived = deriveContext(history, 1000, { outputTokens: 128 })
  assert.equal(derived.messages, history)
  assert.equal(derived.overflow.reason, 'budget_exceeded')
  assert.ok(derived.error)
  const summary = summarizeEvidence(history, history.length)
  assert.equal(summary.operations.filter((operation) => operation.status === 'done').length, 25)
  assert.equal(summary.operations.filter((operation) => operation.status === 'unknown').length, 25)
  assert.throws(() => compactMessages([user('x'.repeat(40000))], 1000), (error) => error.code === 'CONTEXT_OVERFLOW' && error.overflow.reason === 'budget_exceeded')
})
