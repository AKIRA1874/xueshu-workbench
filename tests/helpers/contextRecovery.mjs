// Dedicated fixtures for SDK context recovery and runtime-finalization regressions.
import { seenText } from './fakeModel.mjs'

export function recoveryHistory(model, constraint = 'Preserve constraints and never repeat completed writes.') {
  return Array.from({ length: 6 }, (_, index) => [
    { role: 'user', content: `Historical constraint ${index}: ${constraint} ${'background '.repeat(350)}`, timestamp: index * 2 + 1 },
    { role: 'assistant', api: model.api, provider: model.provider, model: model.id,
      content: [{ type: 'text', text: `Historical evidence ${index}: ${'archived evidence '.repeat(250)}` }],
      usage: { input: 120, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 160,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop', timestamp: index * 2 + 2 }
  ]).flat()
}

export function isRecoverySummary(context) {
  return seenText({ messages: context.messages }).includes('You are a context summarization assistant.')
}

export function integrationForHandle(handle) {
  return { sessionManager: handle.manager, withWriter: (operation) => handle.withWriter(operation), close: () => handle.close() }
}

export async function persistedRecovery(dataDir, workspace, sid, history) {
  const { PiSessionStore } = await import('../../src/main/piSessionStore.ts')
  const store = new PiSessionStore({ dataDir })
  const handle = await store.create(sid, workspace)
  await handle.withWriter((manager) => { for (const message of history) manager.appendMessage(message) })
  return { store, handle, integration: integrationForHandle(handle) }
}

export async function enableSdkRecovery(session) {
  await session.ready()
  session.high.settingsManager.applyOverrides({
    compaction: { enabled: true, reserveTokens: 2048, keepRecentTokens: 256 },
    retry: { enabled: false }
  })
  const events = []
  session.high.subscribe((event) => events.push(event))
  return events
}
