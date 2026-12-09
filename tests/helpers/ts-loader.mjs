/**
 * 测试加载器：让主进程与渲染进程的 TypeScript 源码可以直接在 node:test 里加载。
 *
 * 项目测试跑在纯 Node 上（node --experimental-strip-types --test），而源码有三个障碍：
 * 1. 主进程模块 import 'electron'；
 * 2. 相对导入不带后缀（'./config'、'./PaperView'），Node 的 ESM 解析不认；
 * 3. 渲染进程是 .tsx，还有参数属性等 strip-only 模式不支持的语法。
 *
 * 这里用 module.registerHooks 在加载前接管：
 * - electron → 内置桩（只提供数据目录、密钥加密这类纯逻辑需要的东西）；
 * - 不带后缀的相对导入 → 依次尝试 .ts / .tsx / /index.ts(x) / .mjs / .js / .json；
 * - .ts / .tsx → 用项目自带的 typescript 转译成 ESM；
 * - 图片、样式 → 空桩。
 *
 * 用法：测试文件顶部 `import { register } from './helpers/ts-loader.mjs'`，然后 `register()`，
 * 之后一律用动态 import 加载源码。需要替换某个模块（例如假的模型流）时用 `mock(urlPart, source)`，
 * 它必须在第一次 import 目标模块之前调用。
 */
import { registerHooks } from 'node:module'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const ROOT = path.resolve(HERE, '..', '..')
export const SRC = path.join(ROOT, 'src')
const TESTS = path.join(ROOT, 'tests')
const STUB = 'heimao-test-stub:'
const stubs = new Map()
const mocks = new Map()

function stub(name, source) {
  const url = `${STUB}${name}`
  stubs.set(url, source)
  return url
}

const stubUrl = (name) => `${STUB}${name}`

/** 登记一个模块替换：urlPart 是目标文件绝对路径的任意一段（唯一即可），source 是 ESM 源码 */
export function mock(urlPart, source) {
  mocks.set(urlPart, source)
}

function isFile(file) {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

function firstFile(base, names) {
  for (const name of names) {
    const file = base + name
    if (isFile(file)) return file
  }
  return null
}

/** 给不带后缀的路径补后缀；补不上返回 null（交给默认解析去报原始错误） */
function withExtension(file) {
  if (isFile(file)) return file
  const ext = path.extname(file)
  if (ext && ext !== '.' && /^[a-z0-9]+$/i.test(ext.slice(1))) return null
  return firstFile(file, ['.ts', '.tsx', '.mjs', '.js', '.json']) ?? firstFile(file, ['/index.ts', '/index.tsx', '/index.mjs', '/index.js'])
}

const ELECTRON = stub(
  'electron',
  `import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
// 安装根也必须隔离；只换 XUESHU_DATA_ROOT 仍会从真实工程 data 合并旧配置。
const temp = realpathSync(os.tmpdir())
const ownRoot = mkdtempSync(path.join(temp, 'heimao-test-electron-'))
process.once('exit', () => { try { rmSync(ownRoot, { recursive: true, force: true }) } catch {} })
const inside = (child, parent) => {
  const rel = path.relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
}
const isolatedPath = (raw) => {
  if (!raw || !path.isAbsolute(raw)) throw new Error('测试数据根必须是绝对临时路径')
  const target = path.resolve(raw)
  let ancestor = target
  while (!existsSync(ancestor) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor)
  const actual = realpathSync(ancestor)
  if (!inside(target, temp) || target === temp || !inside(actual, temp)) throw new Error('测试数据根不在系统临时目录或经链接逃逸')
  return target
}
const data = isolatedPath(process.env.XUESHU_DATA_ROOT || path.join(ownRoot, 'data'))
process.env.XUESHU_DATA_ROOT = data
process.env.XUESHU_DATA_DIR = data
delete process.env.XUESHU_DEFAULT_DATA_ROOT
delete process.env.XUESHU_DEFAULT_WORKSPACE_ROOT
delete process.env.XUESHU_LEGACY_WORKSPACE_ROOT
const legacyInstall = path.join(ownRoot, 'legacy-install')
process.env.XUESHU_LEGACY_INSTALL_ROOT = legacyInstall
const home = path.join(ownRoot, 'home')
const appData = path.join(ownRoot, 'appdata')
process.env.APPDATA = appData
process.env.LOCALAPPDATA = path.join(ownRoot, 'localappdata')
const userData = path.join(data, '.cache', 'runtime')
// 两层子目录确保 adoptLegacyCryptoState 的祖父候选仍在本轮 ownRoot 内。
const install = path.join(ownRoot, 'app', 'install')
const dirs = {
  home,
  appData,
  userData,
  documents: path.join(home, 'Documents'),
  exe: path.join(install, 'electron.exe'),
  temp: ownRoot
}
const markers = path.join(data, '.legacy-merged')
mkdirSync(markers, { recursive: true })
const parent = path.dirname(install)
const legacy = new Set([
  path.join(install, 'data'), path.join(parent, '黑猫-data'), path.join(legacyInstall, 'data'),
  path.join(userData, 'data'), path.join(appData, 'xueshu-workbench', 'data'), path.join(appData, '黑猫', 'data')
])
for (const source of legacy) {
  const file = path.join(markers, createHash('sha1').update(source).digest('hex'))
  if (!existsSync(file)) writeFileSync(file, 'heimao-test: legacy disabled\\n', { flag: 'wx' })
}
mkdirSync(userData, { recursive: true })
const state = path.join(userData, 'Local State')
if (!existsSync(state)) writeFileSync(state, '{"heimao-test":"isolated-safe-storage-sentinel"}\\n', { flag: 'wx' })
export const app = {
  getPath: (name) => dirs[name] ?? ownRoot,
  getAppPath: () => install,
  isPackaged: false,
  getVersion: () => '0.0.0-test',
  on() {
    return app
  },
  whenReady: () => Promise.resolve(),
  requestSingleInstanceLock: () => true,
  quit() {},
  setPath() {},
  commandLine: { appendSwitch() {} }
}
export const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from(text, 'utf8'),
  decryptString: (buffer) => Buffer.from(buffer).toString('utf8')
}
export const nativeTheme = { themeSource: 'system' }
// 窗口、IPC、子进程这些在单元测试里不许真的用到：调用就报错，免得测试悄悄依赖了桌面环境
const notInTests = (what) => () => {
  throw new Error('单元测试里不能使用 Electron 的 ' + what)
}
export const utilityProcess = { fork: notInTests('utilityProcess.fork') }
export const ipcMain = { handle: notInTests('ipcMain.handle'), on: notInTests('ipcMain.on') }
export const BrowserWindow = class {
  constructor() {
    throw new Error('单元测试里不能创建 BrowserWindow')
  }
}
export const dialog = { showOpenDialog: notInTests('dialog'), showSaveDialog: notInTests('dialog') }
export const shell = { openPath: notInTests('shell'), showItemInFolder: notInTests('shell') }
export const Menu = { setApplicationMenu: notInTests('Menu') }
export default { app, safeStorage, nativeTheme }
`
)

// 固定盘符是否存在是宿主机状态，不应把默认目录落到真实 D 盘。
// 只给 paths.ts 的盘符探测打桩，其余文件操作仍执行原实现。
const PATH_FS = stub('path-fs', `
export * from 'node:fs'
import { existsSync as actualExistsSync } from 'node:fs'
export const existsSync = (file) => String(file).toLowerCase() === ${JSON.stringify('D:\\'.toLowerCase())} ? false : actualExistsSync(file)
`)
const CONFIG_CHILD = stub('config-child', `
export const execFileSync = () => { throw new Error('测试禁止访问宿主机注册表/机器密钥') }
`)
const EMPTY_ASSET = stub('asset', `export default ''`)

let registered = false

export function register() {
  if (registered) return
  registered = true
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'electron') return { url: ELECTRON, shortCircuit: true }
      if (/\.(css|svg|png|jpg|jpeg|gif|webp|ico)$/i.test(specifier)) return { url: EMPTY_ASSET, shortCircuit: true }
      // 父模块可能是桩（heimao-test-stub:）或 data: URL，这些不是磁盘文件
      const parent = context.parentURL?.startsWith('file:') ? fileURLToPath(context.parentURL) : ''
      if (parent === path.join(SRC, 'main', 'paths.ts') && (specifier === 'fs' || specifier === 'node:fs')) {
        return { url: PATH_FS, shortCircuit: true }
      }
      if (parent === path.join(SRC, 'main', 'config.ts') && (specifier === 'child_process' || specifier === 'node:child_process')) {
        return { url: CONFIG_CHILD, shortCircuit: true }
      }
      const parentDir = parent ? path.dirname(parent) : process.cwd()
      // 渲染进程的别名：@renderer/xxx → src/renderer/src/xxx
      if (specifier.startsWith('@renderer/')) {
        const file = withExtension(path.join(SRC, 'renderer', 'src', specifier.slice('@renderer/'.length)))
        if (file) return { url: pathToFileURL(file).href, shortCircuit: true, format: 'module' }
      }
      // 只给项目自己的源码补后缀；node_modules 里的包自己写全了后缀，
      // 而且 .js 是不是 ESM 得由 Node 按各自的 package.json 判断，这里不能替它下结论
      const isProjectSource = parent.startsWith(SRC) || parent.startsWith(TESTS)
      const isRelative = specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/')
      if (isRelative && isProjectSource) {
        const base = path.resolve(parentDir, specifier)
        // 已经带后缀的照常解析；其余补后缀
        if (isFile(base) || path.extname(base)) return nextResolve(specifier, context)
        const file = withExtension(base)
        if (!file) return nextResolve(specifier, context)
        if (/\.(ts|tsx|mts|cts|mjs)$/.test(file)) return { url: pathToFileURL(file).href, shortCircuit: true, format: 'module' }
        // .js / .json：带上后缀交回默认解析，格式由它判断
        return nextResolve(`${specifier}${path.basename(file).slice(path.basename(base).length)}`, context)
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url.startsWith(STUB)) return { format: 'module', source: stubs.get(url) ?? '', shortCircuit: true }
      // file URL 是百分号编码的（中文路径必然如此），按解码后的真实路径去匹配 mock
      const real = url.startsWith('file:') ? fileURLToPath(url) : url
      for (const [part, source] of mocks) {
        if (real.includes(part) || url.includes(part)) {
          const compiled = /\.(ts|tsx|mts|cts)$/.test(real) ? ts.transpileModule(source, {
            fileName: real,
            compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX }
          }).outputText : source
          return { format: 'module', source: compiled, shortCircuit: true }
        }
      }
      if (!url.startsWith('file:')) return nextLoad(url, context)
      const file = real
      if (!file.startsWith(SRC) || file.includes(`${path.sep}node_modules${path.sep}`)) return nextLoad(url, context)
      if (!/\.(ts|tsx|mts|cts)$/.test(file)) return nextLoad(url, context)
      const source = readFileSync(file, 'utf8')
      const { outputText } = ts.transpileModule(source, {
        fileName: file,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          jsx: ts.JsxEmit.ReactJSX,
          isolatedModules: true,
          verbatimModuleSyntax: false,
          importsNotUsedAsValues: ts.ImportsNotUsedAsValues.Remove
        }
      })
      return { format: 'module', source: outputText, shortCircuit: true }
    }
  })
}

/** 指向某个源码文件的绝对路径（给 mock() 用） */
export function srcPath(...parts) {
  return path.join(SRC, ...parts)
}

/** 指向某个源码文件的 file URL（给动态 import 用；Windows 上绝对路径不能直接 import） */
export function srcUrl(...parts) {
  return pathToFileURL(path.join(SRC, ...parts)).href
}
