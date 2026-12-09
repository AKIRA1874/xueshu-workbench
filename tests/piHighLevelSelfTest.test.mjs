import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { VERSION } from '@earendil-works/pi-coding-agent'
import { register, mock, srcPath } from './helpers/ts-loader.mjs'

register()
mock(srcPath('main', 'config.ts'), 'throw new Error("Self-test must never import host config")')
const { runHighLevelSelfTest } = await import('../src/pi/highLevelSelfTest.ts')
const { HighLevelSession } = await import('../src/pi/highLevelSession.ts')
const { PiSessionHandle } = await import('../src/main/piSessionStore.ts')

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-pi-high-level-self-test-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }))
  const sentinel = path.join(root, 'existing-user-data.json')
  const original = '{"fixture":"preserve exact existing bytes"}\n'
  await fs.writeFile(sentinel, original)
  return { root, sentinel, original }
}
const denyNetwork = (t) => {
  let attempts = 0
  const blocked = () => { attempts++; throw new Error('Self-test attempted real networking') }
  for (const [object, key] of [[globalThis, 'fetch'], [http, 'request'], [https, 'request'], [net.Socket.prototype, 'connect']]) t.mock.method(object, key, blocked)
  return () => assert.equal(attempts, 0)
}

test('production high-level self-test verifies local SDK disk lifecycle and controlled tools, then disposes and removes only its child', { timeout: 20000 }, async (t) => {
  const { root, sentinel, original } = await fixture(t)
  const checkNetwork = denyNetwork(t)
  let disposals = 0, closes = 0
  const dispose = HighLevelSession.prototype.dispose
  const close = PiSessionHandle.prototype.close
  t.mock.method(HighLevelSession.prototype, 'dispose', function () { disposals++; return dispose.call(this) })
  t.mock.method(PiSessionHandle.prototype, 'close', function () { closes++; return close.call(this) })
  const result = await runHighLevelSelfTest(root)
  assert.deepEqual(result, { ok: true, backend: 'pi-session-manager', sdkVersion: VERSION, requests: 6, toolExecutions: 1, realModelRequests: 0 })
  assert.ok(disposals >= 3, 'Source, resumed and fork AgentSessions must be disposed')
  assert.ok(closes >= 3, 'Disk handle generations must close')
  assert.deepEqual(await fs.readdir(root), [path.basename(sentinel)])
  assert.equal(await fs.readFile(sentinel, 'utf8'), original)
  checkNetwork()
})

test('concurrent production self-tests use independent temporary children and preserve existing data', { timeout: 20000 }, async (t) => {
  const { root, sentinel, original } = await fixture(t)
  const checkNetwork = denyNetwork(t)
  const results = await Promise.all([runHighLevelSelfTest(root), runHighLevelSelfTest(root)])
  for (const result of results) {
    assert.equal(result.ok, true, result.error)
    assert.equal(result.requests, 6)
    assert.equal(result.toolExecutions, 1)
    assert.equal(result.realModelRequests, 0)
  }
  assert.deepEqual(await fs.readdir(root), [path.basename(sentinel)])
  assert.equal(await fs.readFile(sentinel, 'utf8'), original)
  checkNetwork()
})

test('durable prompt checkpoint failure reports false with observed counters and cleans its isolated data', async (t) => {
  const { root, sentinel, original } = await fixture(t)
  const checkNetwork = denyNetwork(t)
  const rename = fs.rename
  let checkpoints = 0
  t.mock.method(fs, 'rename', async (from, to) => {
    if (path.basename(to) === 'manifest.json' && path.basename(path.dirname(to)) === 'source' && ++checkpoints === 2) {
      throw new Error('SELF_TEST_INJECTED_CHECKPOINT_FAILURE')
    }
    return rename(from, to)
  })
  const result = await runHighLevelSelfTest(root)
  assert.equal(result.ok, false)
  assert.match(result.error, /SELF_TEST_INJECTED_CHECKPOINT_FAILURE/)
  assert.equal(result.requests, 2)
  assert.equal(result.toolExecutions, 1)
  assert.equal(result.realModelRequests, 0)
  assert.deepEqual(await fs.readdir(root), [path.basename(sentinel)])
  assert.equal(await fs.readFile(sentinel, 'utf8'), original)
  checkNetwork()
})

test('cleanup errors cannot produce success and invalid roots never create children', async (t) => {
  const { root, sentinel, original } = await fixture(t)
  const rm = fs.rm
  let injected = false
  t.mock.method(fs, 'rm', async (file, options) => {
    if (!injected && path.dirname(file) === root && path.basename(file).startsWith('.pi-high-level-self-test-')) {
      injected = true
      throw new Error('SELF_TEST_INJECTED_CLEANUP_FAILURE')
    }
    return rm(file, options)
  })
  const result = await runHighLevelSelfTest(root)
  assert.equal(result.ok, false)
  assert.match(result.error, /cleanup: SELF_TEST_INJECTED_CLEANUP_FAILURE/)
  assert.equal(result.requests, 6)
  for (const invalid of ['', '.', sentinel, path.join(root, 'does-not-exist')]) {
    const rejected = await runHighLevelSelfTest(invalid)
    assert.equal(rejected.ok, false)
    assert.equal(typeof rejected.error, 'string')
    assert.equal(rejected.requests, 0)
    assert.equal(rejected.toolExecutions, 0)
    assert.equal(rejected.realModelRequests, 0)
  }
  assert.equal(await fs.readFile(sentinel, 'utf8'), original)
  assert.equal(await fs.stat(path.join(root, 'does-not-exist')).catch((error) => error.code), 'ENOENT')
})
