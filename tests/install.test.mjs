import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const fixture = fileURLToPath(new URL('./install.test.ps1', import.meta.url))

test('黑猫安装脚本通过 PowerShell 解析与隔离升级测试', { skip: process.platform !== 'win32', timeout: 120_000 }, () => {
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  // Override applies only to this test process; no persistent PowerShell policy is changed.
  const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fixture], {
    encoding: 'utf8', timeout: 110_000, windowsHide: true,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /PASS/)
})
