import test from 'node:test'
import assert from 'node:assert/strict'
import { uiConsistentWith, uiFromTranscript } from '../src/shared/transcriptUi.ts'

const canonicalUsage = { input: 113, output: 29, cacheRead: 17, cacheWrite: 7, totalTokens: 166,
  cost: { input: 0.011, output: 0.007, cacheRead: 0.003, cacheWrite: 0.005, total: 0.026 } }

test('C15 canonical assistant projection retains exact SDK usage including cache and reported cost', () => {
  const messages = [{ role: 'user', entryId: 'usage-user', content: 'usage question' },
    { role: 'assistant', entryId: 'usage-answer', content: 'usage answer', stopReason: 'stop', usage: structuredClone(canonicalUsage) }]
  const before = structuredClone(messages)
  const projected = uiFromTranscript(messages)
  assert.deepEqual(projected[1].usage, canonicalUsage, 'projection must retain per-message SDK usage for recovery')
  projected[1].usage.input = 9999
  projected[1].usage.cost.total = 999
  assert.deepEqual(messages, before, 'mutating the UI usage projection never changes canonical tokens or nested cost')
})

for (const hasCanonicalUsage of [true, false]) test(`C15 canonical alignment replaces stale cached usage when SDK usage is ${hasCanonicalUsage ? 'present' : 'absent'}`, () => {
  const messages = [{ role: 'user', entryId: 'usage-user', content: 'usage question' },
    { role: 'assistant', entryId: 'usage-answer', content: 'usage answer', stopReason: 'stop',
      ...(hasCanonicalUsage ? { usage: structuredClone(canonicalUsage) } : {}) }]
  const stale = uiFromTranscript(messages)
  stale[1].usage = { input: 9999, output: 8888, cacheRead: 7777, cacheWrite: 6666, cost: { total: 999 } }
  stale[1].elapsedMs = 321
  const before = structuredClone(stale), transcriptBefore = structuredClone(messages)
  const aligned = uiConsistentWith(stale, messages)
  assert.deepEqual(aligned[1].usage, hasCanonicalUsage ? canonicalUsage : undefined, 'matching text and IDs must not preserve fabricated cache usage')
  assert.equal(aligned[1].elapsedMs, 321, 'unrelated renderer annotation remains available')
  assert.deepEqual(stale, before, 'alignment never mutates submitted UI cache')
  assert.deepEqual(messages, transcriptBefore, 'alignment never mutates SDK history')
})

const call = { type: 'toolCall', id: 'write-1', name: 'save_document', arguments: { text: 'receipt' } }
const started = [
  { role: 'user', content: 'save the document' },
  { role: 'assistant', content: [call], stopReason: 'toolUse' }
]
const completed = [...started, {
  role: 'toolResult', toolCallId: call.id, toolName: call.name,
  content: [{ type: 'text', text: 'UNIQUE_COMMITTED_RECEIPT' }], isError: false
}]

test('A-07 equal user turns do not retain a running tool after its committed transcript result', () => {
  const ui = uiFromTranscript(started)
  ui[0].id = 'stable-user'
  ui[1].id = 'stable-assistant'
  ui[1].streaming = true
  const aligned = uiConsistentWith(ui, completed)
  assert.equal(aligned[1].tools[0].status, 'done')
  assert.equal(aligned[1].tools[0].preview, 'UNIQUE_COMMITTED_RECEIPT')
  assert.equal(aligned[0].id, 'stable-user')
  assert.equal(aligned[1].id, 'stable-assistant')
  assert.notEqual(aligned[1].streaming, true)
  assert.equal(ui[1].tools[0].status, 'running', 'alignment must not mutate a submitted UI snapshot')
})

test('A-07 same-turn final assistant and failure are recovered without dropping stable user metadata', () => {
  const ui = uiFromTranscript(started)
  ui[0] = { ...ui[0], id: 'stable-user', attachments: ['isolated-image.png'] }
  const messages = [...completed, { role: 'assistant', content: 'Saved and checked.', stopReason: 'error', errorMessage: 'final check failed' }]
  const aligned = uiConsistentWith(ui, messages)
  assert.equal(aligned.length, 3)
  assert.equal(aligned[0].id, 'stable-user')
  assert.deepEqual(aligned[0].attachments, ['isolated-image.png'])
  assert.equal(aligned[2].content, 'Saved and checked.')
  assert.equal(aligned[2].error, 'final check failed')
})

test('matching UI retains renderer annotations while a newer user draft is not rewound', () => {
  const ui = uiFromTranscript(completed)
  ui[1].tools[0].change = { path: 'document.md' }
  ui[1].usage = { input: 12, output: 3 }
  assert.equal(uiConsistentWith(ui, completed), ui)
  const legacyWithUsage = structuredClone(completed)
  legacyWithUsage[1].usage = structuredClone(canonicalUsage)
  assert.equal(uiConsistentWith(ui, legacyWithUsage), ui, 'legacy usage annotations retain their original accounting boundary')
  const legacyForkUi = uiFromTranscript(legacyWithUsage)
  assert.equal(legacyForkUi[1].usage, undefined, 'a legacy fork never reintroduces source spend through a renderer projection')
  assert.equal(uiConsistentWith(legacyForkUi, legacyWithUsage), legacyForkUi)
  const ahead = [...ui, { id: 'draft-user', role: 'user', content: 'next', tools: [] }]
  assert.equal(uiConsistentWith(ahead, completed), ahead)
})

test('C19 legacy queue IDs replace stale positional rows and follow the answer across transcript shifts', () => {
  const queueId = 'queue-owner-42'
  const transcript = [
    { role: 'user', content: 'BASE-USER' },
    { role: 'assistant', content: 'BASE-ANSWER', stopReason: 'stop' },
    { role: 'user', content: 'QUEUED-USER', queueId },
    { role: 'toolResult', toolCallId: 'queue-tool', content: [{ type: 'text', text: 'QUEUE-TOOL-RESULT' }] },
    { role: 'assistant', content: 'QUEUED-ANSWER', stopReason: 'stop' }
  ]
  const current = uiFromTranscript(transcript)
  current[0].id = 'legacy-base-user'
  current[1].id = 'legacy-base-assistant'
  current[2].id = 't-2'
  current[2].request = { text: 'STALE-POSITIONAL-REQUEST', images: ['wrong-owner.png'] }
  current[3].id = 't-4'
  current[3].runId = 'STALE-PRIOR-RUN'

  const queueUserId = `q-${encodeURIComponent(queueId)}`
  const queueAssistantId = `qa-${encodeURIComponent(queueId)}-0`
  const aligned = uiConsistentWith(current, transcript)
  assert.equal(aligned[0].id, 'legacy-base-user', 'unrelated legacy user identity remains intact')
  assert.equal(aligned[1].id, 'legacy-base-assistant', 'unrelated legacy answer identity remains intact')
  assert.equal(aligned[2].id, queueUserId, 'the queue ID outranks a stale row at the same position')
  assert.equal(aligned[2].request, undefined, 'a stale request cannot migrate to a new owner')
  assert.equal(aligned[2].images, undefined)
  assert.equal(aligned[3].id, queueAssistantId, 'the assistant turn remains attached to its queue owner')
  assert.equal(aligned[3].runId, undefined, 'a prior row annotation cannot migrate across the queue-owned turn')

  const shifted = uiFromTranscript([{ role: 'system', content: 'RESOURCE_SHIFT' }, ...transcript])
  assert.equal(shifted.find(row => row.content === 'QUEUED-USER')?.id, queueUserId)
  assert.equal(shifted.find(row => row.content === 'QUEUED-ANSWER')?.id, queueAssistantId)
  const reopened = uiConsistentWith(aligned, [{ role: 'system', content: 'RESOURCE_SHIFT' }, ...transcript])
  assert.equal(reopened.find(row => row.content === 'QUEUED-USER')?.id, queueUserId)
  assert.equal(reopened.find(row => row.content === 'QUEUED-ANSWER')?.id, queueAssistantId)
})

for (const userAborted of [true, false, undefined]) {
  test(`terminal projection requires host abort provenance (${userAborted}) and keeps SDK diagnostics and content`, () => {
    for (const stopReason of ['aborted', 'error']) {
      const terminalUsage = { input: 12, output: 3, cacheRead: 2, cacheWrite: 1 }
      const messages = [...completed, { role: 'assistant', entryId: 'terminal-answer', content: 'PARTIAL_ANSWER',
        stopReason, errorMessage: 'Request was aborted', userAborted, usage: terminalUsage }]
      const before = structuredClone(messages)
      const projected = uiFromTranscript(messages)
      const expectedError = userAborted === true && stopReason === 'aborted' ? undefined : 'Request was aborted'
      assert.equal(projected.at(-1).error, expectedError)
      assert.equal(projected.at(-1).interrupted, true)
      assert.equal(projected.at(-1).content, 'PARTIAL_ANSWER')
      projected.at(-1).error = 'STALE_UI_ERROR'
      projected.at(-1).usage = { input: 9999, output: 8888 }
      const aligned = uiConsistentWith(projected, messages)
      assert.equal(aligned.at(-1).error, expectedError)
      assert.deepEqual(aligned.at(-1).usage, terminalUsage, 'terminal diagnostic alignment uses SDK usage, not stale cached totals')
      assert.equal(aligned[1].tools[0].status, 'done')
      assert.equal(aligned[1].tools[0].preview, 'UNIQUE_COMMITTED_RECEIPT')
      assert.equal(projected.at(-1).error, 'STALE_UI_ERROR', 'alignment never mutates caller data')
      assert.deepEqual(messages, before, 'SDK errorMessage and partial answer must not be rewritten')
    }
  })
}
