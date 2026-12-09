import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { register } from './helpers/ts-loader.mjs'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-config-secrets-'))
process.env.XUESHU_DATA_ROOT = path.join(tmp, 'data')
process.env.XUESHU_DATA_DIR = process.env.XUESHU_DATA_ROOT
process.env.APPDATA = path.join(tmp, 'appdata')
register()
// Both Electron and the machine identity are isolated. The test cannot inspect
// production pointers/legacy roots or depend on the host's registry/key vault.
const electronSource = `
  import path from 'node:path';
  import { createCipheriv, createDecipheriv } from 'node:crypto';
  const root = ${JSON.stringify(tmp)};
  const key = Buffer.alloc(32, 7);
  export const app = { isPackaged: false, getAppPath: () => path.join(root, 'install'), getPath: (name) => path.join(root, name) };
  export const safeStorage = {
    available: true,
    isEncryptionAvailable() { return this.available },
    encryptString(text) { const cipher = createCipheriv('aes-256-gcm', key, Buffer.alloc(12, 3)); const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]); return Buffer.concat([cipher.getAuthTag(), body]) },
    decryptString(raw) { const cipher = createDecipheriv('aes-256-gcm', key, Buffer.alloc(12, 3)); cipher.setAuthTag(raw.subarray(0, 16)); return Buffer.concat([cipher.update(raw.subarray(16)), cipher.final()]).toString('utf8') }
  };
`
const electronUrl = `data:text/javascript,${encodeURIComponent(electronSource)}`
const childUrl = `data:text/javascript,${encodeURIComponent('export const execFileSync = () => { throw new Error("isolated machine identity unavailable") }')}`
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'electron') return { url: electronUrl, shortCircuit: true }
    if (specifier === 'child_process') return { url: childUrl, shortCircuit: true }
    return next(specifier, context)
  }
})
const { safeStorage } = await import('electron')
const { setDataRoot } = await import('../src/main/paths.ts')
const { saveConfig, loadConfig, ensureDataDir, configPath, DEFAULT_CONFIG, openKey } = await import('../src/main/config.ts')
after(() => fs.rm(tmp, { recursive: true, force: true }))

let sequence = 0
async function freshRoot() {
  const root = path.join(tmp, `case-${++sequence}`)
  await fs.mkdir(root, { recursive: true })
  setDataRoot(root)
  return root
}
const secret = (label) => `test-only-${label}-credential-avoid-logging`
function provider(apiKey, id = 'test-provider') {
  return { id, name: 'test provider', baseUrl: 'https://example.invalid/v1', apiKey, enabled: true, models: [{ id: 'test-chat', enabled: true, kind: 'chat' }] }
}
function storedConfig(apiKey) {
  return { ...structuredClone(DEFAULT_CONFIG), workspaceMigrated: true, providers: [provider(apiKey)], activeModel: { providerId: 'test-provider', modelId: 'test-chat' } }
}
async function put(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value))
}
async function filesUnder(root) {
  const out = []
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name)
    if (entry.isDirectory()) out.push(...await filesUnder(file))
    else if (entry.isFile()) out.push(file)
  }
  return out
}
async function assertNoPlaintext(root, values) {
  for (const file of await filesUnder(root)) {
    const raw = await fs.readFile(file, 'utf8')
    assert.ok(values.every((value) => !raw.includes(value)), `plaintext found in ${path.relative(root, file)}`)
  }
}

// Assertions deliberately compare booleans so even a failed baseline run never
// prints credential text in the test runner's actual/expected diff.
test('C03 persisted legacy cache settings keep normal cache retention across partial save and reload', async () => {
  await freshRoot()
  await saveConfig({
    ...structuredClone(DEFAULT_CONFIG), workspaceMigrated: true, providers: [],
    runtime: { ...DEFAULT_CONFIG.runtime, cacheWarming: true, cacheRetention: 'long' }
  }, DEFAULT_CONFIG)
  const first = await loadConfig()
  const disk = JSON.parse(await fs.readFile(configPath(), 'utf8'))
  assert.equal(first.runtime.cacheWarming, true, 'old persisted flags remain readable while dispatch is disabled')
  assert.equal(disk.runtime.cacheWarming, true)
  assert.equal(first.runtime.cacheRetention, 'long')
  assert.equal(disk.runtime.cacheRetention, 'long')
  await saveConfig({ runtime: { cacheRetention: 'none' } })
  const reloaded = await loadConfig()
  assert.equal(reloaded.runtime.cacheRetention, 'none', 'normal request caching stays independently configurable')
  assert.equal(reloaded.runtime.cacheWarming, true)
  assert.equal(JSON.parse(await fs.readFile(configPath(), 'utf8')).runtime.cacheRetention, 'none')
})

test('E-01 save omits derived llm.apiKey, encrypts providers and survives a partial save/reload', async () => {
  const root = await freshRoot()
  const key = secret('save')
  const saved = await saveConfig(storedConfig(key), DEFAULT_CONFIG)
  assert.ok(saved.llm.apiKey === key, 'runtime snapshot keeps its usable credential')
  let disk = JSON.parse(await fs.readFile(configPath(), 'utf8'))
  assert.ok(!Object.hasOwn(disk.llm, 'apiKey'), 'derived credential must be absent on disk')
  assert.match(disk.providers[0].apiKey, /^(menc|enc):/)
  await saveConfig({ ui: { ...saved.ui, sidebarWidth: 300 } })
  const loaded = await loadConfig()
  assert.ok(loaded.llm.apiKey === key && loaded.providers[0].apiKey === key, 'encrypted credential round-trips')
  disk = JSON.parse(await fs.readFile(configPath(), 'utf8'))
  assert.ok(!Object.hasOwn(disk.llm, 'apiKey'))
  await assertNoPlaintext(root, [key])
})

test('E-01 startup migration scrubs plaintext providers, derived snapshots and every historical config backup', async () => {
  const root = await freshRoot()
  const keys = ['current', 'bak', 'restore', 'daily', 'broken'].map(secret)
  const current = storedConfig(keys[0])
  current.llm.apiKey = keys[0]
  await put(configPath(), current)
  await put(`${configPath()}.bak`, storedConfig(`plain:${keys[1]}`))
  await put(`${configPath()}.bak-before-model-restore`, storedConfig(keys[2]))
  await put(path.join(root, 'backups', 'auto-2000-01-01', 'config.json'), storedConfig(keys[3]))
  await put(`${configPath()}.broken-old`, `{ "llm": { "apiKey": "${keys[4]}" }, broken`)
  await ensureDataDir()
  const loaded = await loadConfig()
  assert.ok(loaded.llm.apiKey === keys[0], 'migration retains the current credential')
  await assertNoPlaintext(root, keys)
  const disk = JSON.parse(await fs.readFile(configPath(), 'utf8'))
  assert.ok(!Object.hasOwn(disk.llm, 'apiKey'))
  const backup = JSON.parse(await fs.readFile(`${configPath()}.bak`, 'utf8'))
  assert.ok(openKey(backup.providers[0].apiKey) === keys[1], 'each backup retains its own credential')
})

test('E-01 load alone migrates an old llm-only config without losing the usable key or leaking its bak', async () => {
  const root = await freshRoot()
  const key = secret('llm-only')
  await put(configPath(), { llm: { baseUrl: 'https://example.invalid', model: 'test-chat', apiKey: key }, workspaceMigrated: true })
  const loaded = await loadConfig()
  assert.ok(loaded.llm.apiKey === key, 'legacy endpoint is retained')
  assert.equal(loaded.providers.length, 1)
  const disk = JSON.parse(await fs.readFile(configPath(), 'utf8'))
  assert.ok(!Object.hasOwn(disk.llm, 'apiKey'))
  await assertNoPlaintext(root, [key])
})

test('E-01 first-run load writes defaults without recursively reloading a missing file', async () => {
  await freshRoot()
  const loaded = await loadConfig()
  assert.equal(loaded.providers.length, 0)
  const disk = JSON.parse(await fs.readFile(configPath(), 'utf8'))
  assert.ok(!Object.hasOwn(disk.llm, 'apiKey'))
})

test('default data and workspace paths use portable system locations with explicit overrides', async () => {
  const previousDataRoot = process.env.XUESHU_DEFAULT_DATA_ROOT
  const previousWorkspaceRoot = process.env.XUESHU_DEFAULT_WORKSPACE_ROOT
  try {
    delete process.env.XUESHU_DEFAULT_DATA_ROOT
    delete process.env.XUESHU_DEFAULT_WORKSPACE_ROOT
    const paths = await import('../src/main/paths.ts')
    const { app } = await import('electron')
    assert.equal(paths.defaultDataRoot(), path.join(process.env.LOCALAPPDATA, '黑猫', 'data'))
    assert.equal(paths.defaultWorkspaceRoot(), path.join(app.getPath('documents'), '黑猫工作区'))
    const customDataRoot = path.join(tmp, 'custom-data')
    const customWorkspaceRoot = path.join(tmp, 'custom-workspace')
    process.env.XUESHU_DEFAULT_DATA_ROOT = customDataRoot
    process.env.XUESHU_DEFAULT_WORKSPACE_ROOT = customWorkspaceRoot
    assert.equal(paths.defaultDataRoot(), customDataRoot)
    assert.equal(paths.defaultWorkspaceRoot(), customWorkspaceRoot)

    const selectedWorkspace = path.join(tmp, 'selected-workspace')
    await saveConfig({
      workspace: { defaultRoot: selectedWorkspace, roots: [selectedWorkspace] },
      project: selectedWorkspace
    }, DEFAULT_CONFIG)
    delete process.env.XUESHU_DEFAULT_WORKSPACE_ROOT
    const reset = await saveConfig({ workspace: { defaultRoot: '', roots: [] } })
    assert.equal(reset.workspace.defaultRoot, path.join(app.getPath('documents'), '黑猫工作区'))
    assert.equal(reset.project, reset.workspace.defaultRoot)
  } finally {
    if (previousDataRoot === undefined) delete process.env.XUESHU_DEFAULT_DATA_ROOT
    else process.env.XUESHU_DEFAULT_DATA_ROOT = previousDataRoot
    if (previousWorkspaceRoot === undefined) delete process.env.XUESHU_DEFAULT_WORKSPACE_ROOT
    else process.env.XUESHU_DEFAULT_WORKSPACE_ROOT = previousWorkspaceRoot
  }
})

test('legacy workspace migration requires an explicit matching root and leaves files in place', async () => {
  const previousLegacyRoot = process.env.XUESHU_LEGACY_WORKSPACE_ROOT
  const previousDefaultRoot = process.env.XUESHU_DEFAULT_WORKSPACE_ROOT
  const legacyRoot = path.join(tmp, 'legacy-workspace')
  const nextRoot = path.join(tmp, 'portable-workspace')
  const stored = {
    ...structuredClone(DEFAULT_CONFIG),
    workspaceMigrated: false,
    workspace: { defaultRoot: legacyRoot, roots: [legacyRoot] },
    project: legacyRoot,
    providers: []
  }
  try {
    delete process.env.XUESHU_LEGACY_WORKSPACE_ROOT
    process.env.XUESHU_DEFAULT_WORKSPACE_ROOT = nextRoot
    await fs.mkdir(legacyRoot, { recursive: true })
    const marker = path.join(legacyRoot, 'keep.txt')
    await fs.writeFile(marker, 'keep')
    await freshRoot()
    await put(configPath(), stored)
    const preserved = await loadConfig()
    assert.equal(preserved.workspace.defaultRoot, legacyRoot)
    assert.equal(preserved.project, legacyRoot)
    assert.equal(preserved.workspaceMigrated, false)

    process.env.XUESHU_LEGACY_WORKSPACE_ROOT = legacyRoot
    await freshRoot()
    await put(configPath(), stored)
    const migrated = await loadConfig()
    assert.equal(migrated.workspace.defaultRoot, nextRoot)
    assert.deepEqual(migrated.workspace.roots, [nextRoot])
    assert.equal(migrated.project, nextRoot)
    assert.equal(migrated.workspaceMigrated, true)
    assert.equal(await fs.readFile(marker, 'utf8'), 'keep')
    await assert.rejects(() => fs.access(path.join(nextRoot, 'keep.txt')), { code: 'ENOENT' })
  } finally {
    if (previousLegacyRoot === undefined) delete process.env.XUESHU_LEGACY_WORKSPACE_ROOT
    else process.env.XUESHU_LEGACY_WORKSPACE_ROOT = previousLegacyRoot
    if (previousDefaultRoot === undefined) delete process.env.XUESHU_DEFAULT_WORKSPACE_ROOT
    else process.env.XUESHU_DEFAULT_WORKSPACE_ROOT = previousDefaultRoot
  }
})

test('E-01 overlapping partial saves retain both patches and keep all backups encrypted', async () => {
  const root = await freshRoot()
  const key = secret('concurrent-config')
  const initial = await saveConfig(storedConfig(key), DEFAULT_CONFIG)
  await Promise.all([
    saveConfig({ ui: { ...initial.ui, sidebarWidth: 333 } }),
    saveConfig({ network: { proxyUrl: 'http://127.0.0.1:19999' } })
  ])
  const current = await loadConfig()
  assert.equal(current.ui.sidebarWidth, 333)
  assert.equal(current.network.proxyUrl, 'http://127.0.0.1:19999')
  await assertNoPlaintext(root, [key])
})

test('E-01 damaged config recovery archives encrypted data and never copies plaintext into bak', async () => {
  const root = await freshRoot()
  const brokenKey = secret('damaged')
  const backupKey = secret('recovery')
  await put(configPath(), `{ "llm": { "apiKey": "${brokenKey}" }, invalid`)
  await put(`${configPath()}.bak`, storedConfig(backupKey))
  const loaded = await loadConfig()
  assert.ok(loaded.llm.apiKey === backupKey, 'the existing good backup is recovered')
  const backup = JSON.parse(await fs.readFile(`${configPath()}.bak`, 'utf8'))
  assert.ok(openKey(backup.providers[0].apiKey) === backupKey, 'recovery must retain the existing good backup')
  await assertNoPlaintext(root, [brokenKey, backupKey])
})

test('E-01 damaged config without a usable backup keeps only encrypted diagnostic archives', async () => {
  const root = await freshRoot()
  const key = secret('unrecoverable')
  await put(configPath(), `{ "llm": { "apiKey": "${key}" }, invalid`)
  await loadConfig()
  await assertNoPlaintext(root, [key])
  assert.ok((await filesUnder(root)).some((file) => file.includes('.broken-')))
})

test('E-01 legacy plain: values are resealed instead of being treated as ciphertext', async () => {
  const root = await freshRoot()
  const key = secret('plain-prefix')
  await saveConfig(storedConfig(`plain:${key}`), DEFAULT_CONFIG)
  await assertNoPlaintext(root, [key])
  const disk = JSON.parse(await fs.readFile(configPath(), 'utf8'))
  assert.match(disk.providers[0].apiKey, /^(menc|enc):/)
  assert.ok(openKey(disk.providers[0].apiKey) === key)
})

test('E-01 unavailable encryption refuses a new credential instead of falling back to plaintext', async () => {
  const root = await freshRoot()
  const key = secret('unavailable')
  safeStorage.available = false
  try {
    await assert.rejects(() => saveConfig(storedConfig(key), DEFAULT_CONFIG), /加密|密钥库/)
    await assertNoPlaintext(root, [key])
  } finally {
    safeStorage.available = true
  }
})
