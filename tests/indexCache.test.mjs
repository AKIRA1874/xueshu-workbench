import test from 'node:test'
import assert from 'node:assert/strict'

const { cachedIndex, invalidateIndex, onIndexInvalidated } = await import('../src/main/indexCache.ts')

test('索引缓存：同一段第二次不再重算', async () => {
  invalidateIndex()
  let calls = 0
  const load = async () => {
    calls += 1
    return [`p${calls}`]
  }
  assert.deepEqual(await cachedIndex('projects', load), ['p1'])
  assert.deepEqual(await cachedIndex('projects', load), ['p1'])
  assert.equal(calls, 1)
})

test('索引缓存：只失效被写入的那一段，其余段保持命中', async () => {
  invalidateIndex()
  let sessions = 0
  let papers = 0
  const loadS = async () => {
    sessions += 1
    return sessions
  }
  const loadP = async () => {
    papers += 1
    return papers
  }
  await cachedIndex('sessions', loadS)
  await cachedIndex('papers', loadP)
  invalidateIndex('sessions')
  await cachedIndex('sessions', loadS)
  await cachedIndex('papers', loadP)
  assert.equal(sessions, 2)
  assert.equal(papers, 1)
})

test('索引缓存：失效时把段名通知出去（界面据此刷新）', async () => {
  const seen = []
  onIndexInvalidated((section) => seen.push(section))
  invalidateIndex('docs')
  invalidateIndex()
  onIndexInvalidated(() => {})
  assert.deepEqual(seen, ['docs', 'all'])
})
