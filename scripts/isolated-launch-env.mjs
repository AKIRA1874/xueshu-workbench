import path from 'node:path'

const WINDOWS_BASE_ENV = ['SystemRoot', 'WINDIR', 'COMSPEC', 'PATH', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE']

export function createIsolatedLaunchEnv({ data, appData, localAppData, profile, system = process.env }) {
  const env = Object.fromEntries(WINDOWS_BASE_ENV.filter((name) => system[name]).map((name) => [name, system[name]]))
  Object.assign(env, {
    XUESHU_DATA_ROOT: data,
    XUESHU_DATA_DIR: data,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    HOME: profile,
    USERPROFILE: profile,
    HOMEDRIVE: path.parse(profile).root.slice(0, 2),
    HOMEPATH: profile.slice(2),
    XDG_CONFIG_HOME: path.join(profile, '.config'),
    XDG_DATA_HOME: path.join(profile, '.local', 'share'),
    XDG_CACHE_HOME: path.join(profile, '.cache'),
    PI_CODING_AGENT_DIR: path.join(profile, '.pi', 'agent'),
    ELECTRON_ENABLE_LOGGING: '0'
  })
  return env
}
