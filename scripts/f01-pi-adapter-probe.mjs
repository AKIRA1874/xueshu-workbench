// Run from the trusted project cwd; packages live in a separate, newly created temp directory.
// node scripts/f01-pi-adapter-probe.mjs [--sdk-dir <previous isolated install>]
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
if (path.resolve(process.cwd()) !== root) throw new Error('Run the probe with the project as cwd')
const args = process.argv.slice(2)
if (args.length && (args.length !== 2 || args[0] !== '--sdk-dir')) throw new Error('Usage: node scripts/f01-pi-adapter-probe.mjs [--sdk-dir <isolated install>]')
const name = '@earendil-works/pi-coding-agent'
const version = '1.7.0'
const registry = 'https://registry.npmjs.org'
const evidencePath = path.join(root, 'tests', 'f01-pi-adapter.evidence.json')
const hash = async (file) => createHash('sha256').update(await fs.readFile(file)).digest('hex')
const before = Object.fromEntries(await Promise.all(['package.json', 'package-lock.json'].map(async (file) => [file, await hash(path.join(root, file))])))
const localRequire = createRequire(import.meta.url)
let localPackage
try { localPackage = localRequire.resolve(`${name}/package.json`) } catch (error) { if (error.code !== 'MODULE_NOT_FOUND' && error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error }
const evidence = { schema: 1, check: 'F-01', at: new Date().toISOString(), node: process.version, package: `${name}@${version}`, localPackage: localPackage ?? null, registry, acquisition: {}, execution: { status: 'not-run', highLevelExecuted: false } }
evidence.probeFiles = Object.fromEntries(await Promise.all(['scripts/f01-pi-adapter-probe.mjs', 'tests/f01PiHighLevelProbe.test.mjs'].map(async (file) => [file, await hash(path.join(root, file))])))
const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'f01-probe-home-'))
// Deliberate allowlist: never pass credentials, provider keys, NODE_OPTIONS or real Pi paths.
const env = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'windir', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP'].filter((key) => process.env[key]).map((key) => [key, process.env[key]]))
Object.assign(env, { HOME: sandbox, USERPROFILE: sandbox, APPDATA: path.join(sandbox, 'appdata'), LOCALAPPDATA: path.join(sandbox, 'localappdata'), PI_CODING_AGENT_DIR: path.join(sandbox, 'pi'), CI: '1', DO_NOT_TRACK: '1', NO_COLOR: '1', npm_config_userconfig: path.join(sandbox, 'empty.npmrc'), npm_config_globalconfig: path.join(sandbox, 'empty-global.npmrc') })
await fs.writeFile(env.npm_config_userconfig, '')
await fs.writeFile(env.npm_config_globalconfig, '')
const npm = (argv) => spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', argv, { cwd: root, env, shell: process.platform === 'win32', encoding: 'utf8', timeout: 240000, maxBuffer: 8 * 1024 * 1024 })
let exitCode = 1
try {
  let sdkDir = args[1] && path.resolve(args[1])
  if (!sdkDir && localPackage) sdkDir = path.resolve(path.dirname(localPackage), '..', '..', '..')
  if (!sdkDir) {
    const view = npm(['view', `${name}@${version}`, 'version', 'dist.integrity', 'dist.tarball', '--json', `--registry=${registry}`])
    evidence.acquisition.metadata = { status: view.status, stdout: view.stdout, stderr: view.stderr, error: view.error?.message }
    if (view.status !== 0) throw new Error('Public package metadata unavailable; no high-level execution claimed')
    sdkDir = await fs.mkdtemp(path.join(os.tmpdir(), 'f01-coding-agent-1.7.0-'))
    const install = npm(['install', '--prefix', sdkDir, '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false', '--save-exact', `--registry=${registry}`, `${name}@${version}`])
    evidence.acquisition.install = { status: install.status, stdout: install.stdout, stderr: install.stderr, error: install.error?.message, ignoreScripts: true, cwd: root }
    if (install.status !== 0) throw new Error('Isolated package installation failed; no high-level execution claimed')
  } else evidence.acquisition.reusedExplicitOrLocalPackage = true
  sdkDir = await fs.realpath(sdkDir)
  const sdkPackage = path.join(sdkDir, 'node_modules', ...name.split('/'), 'package.json')
  const metadata = JSON.parse(await fs.readFile(sdkPackage, 'utf8'))
  if (metadata.name !== name || metadata.version !== version) throw new Error('SDK package identity/version mismatch')
  evidence.acquisition.sdkDir = sdkDir
  evidence.acquisition.packageJsonSha256 = await hash(sdkPackage)
  const detail = path.join(sandbox, 'result.json')
  const run = spawnSync(process.execPath, ['--experimental-strip-types', '--test', '--test-concurrency=1', 'tests/f01PiHighLevelProbe.test.mjs'], { cwd: root, env: { ...env, F01_SDK_DIR: sdkDir, F01_PROBE_RESULT: detail }, encoding: 'utf8', timeout: 90000, maxBuffer: 8 * 1024 * 1024 })
  process.stdout.write(run.stdout ?? '')
  process.stderr.write(run.stderr ?? '')
  evidence.execution = { status: run.status === 0 ? 'passed' : 'failed', exitCode: run.status, highLevelExecuted: false, error: run.error?.message, stdout: run.stdout, stderr: run.stderr }
  try { Object.assign(evidence.execution, JSON.parse(await fs.readFile(detail, 'utf8'))) } catch { /* Missing evidence is a failure, never a successful SDK claim. */ }
  if (!evidence.execution.highLevelExecuted) throw new Error('High-level completion evidence missing')
  exitCode = run.status === 0 ? 0 : 1
} catch (error) {
  evidence.error = error.message
  process.stderr.write(`${error.message}\n`)
} finally {
  evidence.projectDependencyFiles = { before, after: Object.fromEntries(await Promise.all(Object.keys(before).map(async (file) => [file, await hash(path.join(root, file))]))) }
  evidence.projectDependencyFiles.unchanged = JSON.stringify(evidence.projectDependencyFiles.before) === JSON.stringify(evidence.projectDependencyFiles.after)
  if (!evidence.projectDependencyFiles.unchanged) exitCode = 1
  await fs.writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`)
  await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  process.stdout.write(`F01_EVIDENCE ${evidencePath}\n`)
}
process.exitCode = exitCode
