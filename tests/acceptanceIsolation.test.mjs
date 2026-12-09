import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { prepareV11Isolation, prepareV11Launch } from '../scripts/v11-acceptance.mjs'

const ENV_NAMES = ['E2E_DATA_DIR', 'E2E_APPDATA_DIR', 'E2E_E01_WORKSPACE_DIR', 'E2E_B04_WORKSPACE_DIR', 'E2E_WORKSPACE_DIR']
const MANIFEST = '.v11-acceptance-isolation.json'

async function withLaunch(run) {
  const saved = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]))
  for (const name of ENV_NAMES) delete process.env[name]
  let launch
  try {
    launch = await prepareV11Launch()
    Object.assign(process.env, launch.launchEnv)
    const appInfo = { dataDir: launch.dataRoot, configPath: path.join(launch.dataRoot, 'config.json'), installRoot: launch.installRoot }
    await run({ launch, appInfo, validate: (files = [], workspace = 'E2E_E01_WORKSPACE_DIR') => prepareV11Isolation(appInfo, files, workspace) })
  } finally {
    for (const name of ENV_NAMES) {
      if (saved[name] === undefined) delete process.env[name]
      else process.env[name] = saved[name]
    }
    if (launch) {
      for (const dir of [launch.dataRoot, launch.appDataRoot, ...Object.values(launch.workspaceRoots)]) {
        await fs.rm(dir, { recursive: true, force: true })
      }
    }
  }
}

test('H-02/H-04 隔离准备可直接用于验收，两个工作目录与数据目录独立', async () => {
  await withLaunch(async ({ launch, validate }) => {
    assert.deepEqual(await validate(), { dataRoot: await fs.realpath(launch.dataRoot), workspaceRoot: await fs.realpath(launch.workspaceRoots.e01) })
    assert.deepEqual(await validate([], 'E2E_B04_WORKSPACE_DIR'), { dataRoot: await fs.realpath(launch.dataRoot), workspaceRoot: await fs.realpath(launch.workspaceRoots.b04) })
    assert.equal((await fs.readdir(path.join(launch.dataRoot, '.legacy-merged'))).length, launch.sourceMarkers.length)
  })
})

test('H-02/H-04 Chromium 更新 Local State 的其他字段后，仍能验证预置哨兵', async () => {
  await withLaunch(async ({ launch, validate }) => {
    const file = path.join(launch.userDataRoot, 'Local State')
    const state = JSON.parse(await fs.readFile(file, 'utf8'))
    state.os_crypt = { audit_enabled: true }
    await fs.writeFile(file, JSON.stringify(state), 'utf8')
    await validate()
  })
})

test('H-02/H-04 缺失、被替换或损坏的 Local State 都拒绝验收', async () => {
  await withLaunch(async ({ launch, validate }) => {
    const file = path.join(launch.userDataRoot, 'Local State')
    for (const state of ['{"unrelated":"long-enough-to-pass-the-old-length-check"}', '{"v11-acceptance":"wrong-sentinel-value"}', 'invalid-json-with-more-than-sixteen-bytes']) {
      await fs.writeFile(file, state, 'utf8')
      await assert.rejects(validate(), /Local State 哨兵/)
    }
    await fs.unlink(file)
    await assert.rejects(validate(), /Local State 哨兵/)
  })
})

test('H-02/H-04 清单不能把哨兵路径重定向到另一个目录', async () => {
  await withLaunch(async ({ launch, validate }) => {
    const file = path.join(launch.dataRoot, MANIFEST)
    const manifest = JSON.parse(await fs.readFile(file, 'utf8'))
    manifest.userDataRoot = launch.appDataRoot
    await fs.writeFile(file, JSON.stringify(manifest), 'utf8')
    await assert.rejects(validate(), /userData/)
  })
})

test('H-02/H-04 缺少迁移屏蔽标记时拒绝验收', async () => {
  await withLaunch(async ({ launch, validate }) => {
    await fs.unlink(path.join(launch.dataRoot, '.legacy-merged', launch.sourceMarkers[0]))
    await assert.rejects(validate(), /旧数据迁移标记/)
  })
})

test('H-02/H-04 只接受本轮工作目录及显式列出的验收产物', async () => {
  await withLaunch(async ({ launch, validate }) => {
    await fs.writeFile(path.join(launch.workspaceRoots.e01, 'result.json'), '{}', 'utf8')
    await assert.rejects(validate(), /工作目录不是空目录/)
    await validate(['result.json'])
    process.env.E2E_E01_WORKSPACE_DIR = launch.workspaceRoots.b04
    await assert.rejects(validate(), /工作目录与预启动隔离清单不一致/)
    process.env.E2E_E01_WORKSPACE_DIR = launch.dataRoot
    await assert.rejects(validate(), /互不包含/)
  })
})
