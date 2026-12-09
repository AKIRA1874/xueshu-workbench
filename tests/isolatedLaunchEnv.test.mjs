import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { createIsolatedLaunchEnv } from '../scripts/isolated-launch-env.mjs'

test('packaged isolation environment uses explicit profile paths and a strict allowlist', () => {
  const env = createIsolatedLaunchEnv({
    data: 'D:/isolated/data', appData: 'D:/isolated/appdata', localAppData: 'D:/isolated/local', profile: 'D:/isolated/profile',
    system: {
      SystemRoot: 'C:/Windows', PATH: 'C:/Windows/System32', APPDATA: 'C:/Users/real/AppData/Roaming',
      USERPROFILE: 'C:/Users/real', HOME: 'C:/Users/real', NODE_OPTIONS: '--require planted.js',
      OPENAI_API_KEY: 'must-not-inherit', PI_CODING_AGENT_DIR: 'C:/Users/real/.pi/agent', XDG_CONFIG_HOME: 'C:/Users/real/.config'
    }
  })
  assert.deepEqual(Object.keys(env).sort(), ['APPDATA', 'ELECTRON_ENABLE_LOGGING', 'HOME', 'HOMEDRIVE', 'HOMEPATH',
    'LOCALAPPDATA', 'PATH', 'PI_CODING_AGENT_DIR', 'SystemRoot', 'USERPROFILE', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME',
    'XDG_DATA_HOME', 'XUESHU_DATA_DIR', 'XUESHU_DATA_ROOT'].sort())
  assert.equal(env.APPDATA, 'D:/isolated/appdata')
  assert.equal(env.USERPROFILE, 'D:/isolated/profile')
  assert.equal(env.PI_CODING_AGENT_DIR, path.join('D:/isolated/profile', '.pi', 'agent'))
  assert.equal(Object.hasOwn(env, 'NODE_OPTIONS'), false)
  assert.equal(Object.hasOwn(env, 'OPENAI_API_KEY'), false)
  assert.equal(Object.hasOwn(env, 'XDG_CONFIG_HOME') && env.XDG_CONFIG_HOME.includes('real'), false)
})
