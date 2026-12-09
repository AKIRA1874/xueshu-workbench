import { lstatSync, readFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import {
  DefaultResourceLoader, SettingsManager, createExtensionRuntime, createSyntheticSourceInfo,
  formatSkillsForPrompt, parseFrontmatter,
  type Extension, type LoadExtensionsResult, type ResourceDiagnostic, type ResourceLoader
} from '@earendil-works/pi-coding-agent'
import type { TaskResources } from './taskResources.ts'
import type { TaskResourceInfo, TaskResourceMessageBinding, TaskResourceSnapshot, TaskResourceSource } from '../shared/taskResources.ts'

export interface PiTaskResourceLoaderOptions {
  /** Trusted host injection only. Its extensions and our tools share exactly this runtime. */
  getExtensions?: () => LoadExtensionsResult
  /** All existing host/MCP tool names; checked before any legacy extension activation. */
  reservedToolNames?: Iterable<string>
  /** Opt in only when resources are NOT already supplied as SDK customTools. Default false. */
  toolsInExtensions?: boolean
}

export interface PiTaskResourceLoader extends ResourceLoader {
  /** Compatibility for hosts still assembling AgentTool arrays themselves. */
  getTools(reservedNames?: Iterable<string>): Promise<AgentTool<any>[]>
  /** The official XML advertisement; contains metadata, never skill bodies. */
  getSkillAdvertisement(): string
  /** Capture BEFORE SDK expansion, then bind only its actual user message before persistence. */
  captureCommandBinding(command: string): TaskResourceMessageBinding | undefined
  bindCommandMessage(message: { role: string; content: unknown }, candidate: TaskResourceMessageBinding | undefined): TaskResourceMessageBinding | undefined
  /** Request-only projection. Never mutates the canonical SDK/host history. */
  projectSystemPrompt(prompt: string): string
  projectRequestContext<T extends { role: string; content: unknown }>(messages: readonly T[]): Promise<T[]>
  /** Existing /skill:name and /prompt:name key=value compatibility. SDK /name is native. */
  expandCommand: TaskResources['expandCommand']
}

type ResourcePaths = Parameters<ResourceLoader['extendResources']>[0]
type ResourceSource = Pick<TaskResources, 'snapshot' | 'reload' | 'createAgentTools' | 'expandCommand' | 'recordLoaded'>
const verifiedAdvertisements = new Set<string>()
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const firstText = (content: unknown): string | undefined => typeof content === 'string' ? content
  : Array.isArray(content) ? content.find((part) => part?.type === 'text' && typeof part.text === 'string')?.text : undefined
const matchesBinding = (text: string | undefined, binding: TaskResourceMessageBinding): boolean =>
  typeof text === 'string' && binding?.version === 1 && Number.isSafeInteger(binding.span?.length) &&
  binding.span.length > 0 && binding.span.length <= MAX_TEXT * 2 && /^[a-f0-9]{64}$/.test(binding.span.sha256) &&
  digest(text.slice(0, binding.span.length)) === binding.span.sha256 &&
  (text.length === binding.span.length || text.slice(binding.span.length).startsWith('\n\n'))
const RESOURCE_EXTENSION = '<inline:task-resources>'
const MAX_TEXT = 1024 * 1024

/** Recheck the service's approved file before the SDK reads it; never pass a directory/glob. */
function checkMarkdownFile(file: string): void {
  if (!path.isAbsolute(file) || file.includes('\0') || !file.endsWith('.md')) throw new Error('SDK resource paths must be explicit absolute Markdown files')
  const root = path.parse(file).root
  let cursor = root
  for (const part of file.slice(root.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part)
    if (lstatSync(cursor).isSymbolicLink()) throw new Error(`SDK resource symlink/junction rejected: ${cursor}`)
  }
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.size > MAX_TEXT) throw new Error('SDK resource must be a regular file no larger than 1 MiB')
}

function selected(snapshot: TaskResourceSnapshot, kind: 'skill' | 'prompt'): TaskResourceInfo[] {
  return snapshot.resources.filter((row) => row.kind === kind && row.selected && row.enabled)
}

function metadata(row: TaskResourceInfo) {
  return {
    source: 'local', scope: row.scope === 'workspace' ? 'project' as const : 'user' as const,
    origin: 'top-level' as const, baseDir: path.dirname(row.path)
  }
}

/**
 * A full pi-coding-agent 1.7 ResourceLoader backed by the existing management/policy service.
 *
 * Official DefaultResourceLoader.extendResources performs skill/frontmatter discovery, prompt
 * parsing, source annotation and SDK diagnostics, with includeDefaults:false internally. We use
 * in-memory settings and NEVER call its reload/loadProjectTrustExtensions: upstream reload also
 * resolves packages and discovers disk extensions even when unrelated resource flags are off.
 * Thus SDK parsing/formatting replaces the narrow loader's synthetic skills/prompts/advertisement;
 * TaskResources remains authoritative for roots, conflict order, enablement, trust hashes, legacy
 * commands and verified activate({registerTool}) execution. No alternate session/config store exists.
 */
export async function createPiTaskResourceLoader(
  resources: ResourceSource,
  options: PiTaskResourceLoaderOptions = {}
): Promise<PiTaskResourceLoader> {
  // These paths are never created or scanned. Neither process.cwd() nor ~/.pi supplies defaults.
  const inertRoot = path.join(os.tmpdir(), `pi-task-loader-${randomUUID()}`)
  const reserved = new Set(options.reservedToolNames ?? [])
  let delegate: DefaultResourceLoader
  let tools: AgentTool<any>[] = []
  let resourceExtension: Extension
  let diagnostics: ResourceDiagnostic[] = []
  // Lazily allocate only when the host did not inject its own extension runtime.
  let standalone: LoadExtensionsResult | undefined
  const hostExtensions = (): LoadExtensionsResult => {
    if (options.getExtensions) return options.getExtensions()
    return standalone ??= { extensions: [], errors: [], runtime: createExtensionRuntime() }
  }
  const hostToolNames = (base: LoadExtensionsResult) => base.extensions.flatMap((extension) => [...extension.tools.keys()])
  const makeDelegate = () => new DefaultResourceLoader({
    cwd: inertRoot, agentDir: inertRoot, settingsManager: SettingsManager.inMemory(),
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true
  })
  const pathsFor = (rows: TaskResourceInfo[]) => rows.flatMap((row) => {
    try {
      checkMarkdownFile(row.path)
      return [{ path: row.path, metadata: metadata(row) }]
    } catch (error) {
      diagnostics.push({ type: 'error', path: row.path, message: error instanceof Error ? error.message : String(error) })
      return []
    }
  })
  let catalogGeneration = -1
  const refreshCatalog = () => {
    const snapshot = resources.snapshot()
    catalogGeneration = snapshot.generation
    diagnostics = snapshot.issues.map((issue) => ({
      type: issue.stage === 'conflict' ? 'collision' : 'warning', path: issue.path, message: issue.message
    }))
    const next = makeDelegate()
    next.extendResources({ skillPaths: pathsFor(selected(snapshot, 'skill')), promptPaths: pathsFor(selected(snapshot, 'prompt')) })
    delegate = next
  }
  const livePaths = (kind: 'skill' | 'prompt') => new Set(selected(resources.snapshot(), kind).flatMap((row) => {
    try {
      // SDK's native /skill command reads the advertised path directly. Recheck before exposing
      // it, so replacing a managed file with a junction/symlink after discovery cannot bypass policy.
      checkMarkdownFile(row.path)
      return [row.path]
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!diagnostics.some((item) => item.path === row.path && item.message === message)) diagnostics.push({ type: 'error', path: row.path, message })
      return []
    }
  }))
  const makeResourceExtension = (): Extension => {
    const sourceInfo = createSyntheticSourceInfo(RESOURCE_EXTENSION, { source: 'inline' })
    return {
      path: RESOURCE_EXTENSION, resolvedPath: RESOURCE_EXTENSION, sourceInfo,
      handlers: new Map(), tools: new Map(tools.map((tool) => [tool.name, {
        // AgentTool's four-argument execute is compatible with SDK's fifth context argument.
        definition: { ...tool, execute: (id, params, signal, update) => tool.execute(id, params, signal, update) },
        sourceInfo
      }])),
      messageRenderers: new Map(), commands: new Map(), flags: new Map(), shortcuts: new Map()
    }
  }
  const initialize = async (reload: boolean) => {
    // AgentSession.reload invalidates the prior runner AND its runtime. A standalone loader
    // owns that runtime and must replace it. An injected host owns its own reload lifecycle.
    if (reload) standalone = undefined
    tools = []
    delegate = makeDelegate()
    resourceExtension = makeResourceExtension()
    if (reload) await resources.reload()
    refreshCatalog()
    const base = hostExtensions()
    // Default production assembly already passes these tools as customTools. Do not activate
    // trusted code twice or register duplicate names through a second SDK route.
    tools = options.toolsInExtensions
      ? await resources.createAgentTools(new Set([...reserved, ...hostToolNames(base)]))
      : []
    resourceExtension = makeResourceExtension()
  }
  const sourceCurrent = (source: TaskResourceSource): boolean => {
    const snapshot = resources.snapshot()
    if (source.catalogId !== snapshot.catalogId || source.generation !== snapshot.generation) return false
    const row = snapshot.resources.find((item) => item.id === source.resourceId && item.path === source.path && item.name === source.name)
    if (!row?.enabled || !row.selected) return false
    try { checkMarkdownFile(row.path); return digest(readFileSync(row.path, 'utf8')) === source.sha256 } catch { return false }
  }
  const loader: PiTaskResourceLoader = {
    captureCommandBinding(command) {
      // The host supplies the actual explicit command, never a guessed <skill> block.
      const match = /^\/skill:([a-z0-9-]+)(?: |$)/.exec(command)
      if (!match) return undefined
      const snapshot = resources.snapshot()
      const skill = loader.getSkills().skills.find((item) => item.name === match[1])
      const row = skill && selected(snapshot, 'skill').find((item) => item.path === skill.filePath)
      if (!skill || !row) return undefined
      try {
        checkMarkdownFile(row.path)
        const raw = readFileSync(row.path, 'utf8')
        const block = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${parseFrontmatter(raw).body.trim()}\n</skill>`
        return { version: 1, source: { catalogId: snapshot.catalogId, generation: snapshot.generation,
          resourceId: row.id, kind: row.kind, name: row.name, scope: row.scope, path: row.path, sha256: digest(raw) },
          span: { length: block.length, sha256: digest(block) } }
      } catch { return undefined }
    },
    bindCommandMessage(message, candidate) {
      if (message.role !== 'user' || !candidate) return undefined
      const text = firstText(message.content)
      if (!matchesBinding(text, candidate) && !text?.startsWith(`<skill name="${candidate.source.name}" location="${candidate.source.path}">\n`)) return undefined
      // An actual expansion that changed after capture retains the binding and fails closed in
      // projection; otherwise its unmarked body could escape a later disable/reload.
      // Invalidated candidates still bind when SDK input was queued before a policy change.
      return structuredClone(candidate)
    },
    projectSystemPrompt(prompt) {
      const advertisement = loader.getSkillAdvertisement()
      // Replace only exact advertisements generated by the managed official formatter.
      return prompt.replace(/<available_skills>[\s\S]*?<\/available_skills>/g, (block) =>
        verifiedAdvertisements.has(block) ? advertisement.match(/<available_skills>[\s\S]*?<\/available_skills>/)?.[0] ?? '' : block)
    },
    async projectRequestContext(messages) {
      return messages.map((message) => {
        const result = message as typeof message & { toolName?: string; details?: { source?: TaskResourceSource }; taskResourceBinding?: TaskResourceMessageBinding }
        const source = result.role === 'toolResult' && result.toolName === 'load_skill' ? result.details?.source : undefined
        if (source && !sourceCurrent(source)) return { ...message, content: [{ type: 'text', text: `[技能资源已失效：${source.name}；请重新加载]` }] }
        if (message.role !== 'user' && message.role !== 'system') return message
        const binding = message.role === 'user' ? result.taskResourceBinding : undefined
        if (binding && (!binding.source || binding.source.kind !== 'skill' || !matchesBinding(firstText(message.content), binding))) {
          throw new Error('技能资源来源绑定损坏；已阻止请求，原始历史未修改')
        }
        const invalid = binding && !sourceCurrent(binding.source)
        if (binding && !invalid) {
          const recorded = resources.snapshot().loaded.find((item) => item.resourceId === binding.source.resourceId)
          if (!recorded || recorded.catalogId !== binding.source.catalogId || recorded.generation !== binding.source.generation || recorded.sha256 !== binding.source.sha256) resources.recordLoaded(binding.source)
        }
        let bound = false
        const projectText = (text: string): string => {
          if (message.role === 'system') return loader.projectSystemPrompt(text)
          if (!binding || bound) return text
          bound = true
          return invalid ? `[技能资源已失效：${binding.source.name}；请重新加载]${text.slice(binding.span.length)}` : text
        }
        // The binding remains in canonical JSONL, but is host provenance, never provider input.
        const { taskResourceBinding: _binding, ...requestMessage } = result
        if (typeof message.content === 'string') {
          const content = projectText(message.content)
          return content === message.content && !binding ? message : { ...requestMessage, content } as typeof message
        }
        if (!Array.isArray(message.content)) return message
        let changed = Boolean(binding)
        const content = message.content.map((part: { type?: string; text?: string }) => {
          if (part?.type !== 'text' || typeof part.text !== 'string') return part
          const text = projectText(part.text)
          if (text === part.text) return part
          changed = true
          return { ...part, text }
        })
        return changed ? { ...requestMessage, content } as typeof message : message
      })
    },
    getSkills() {
      if (catalogGeneration !== resources.snapshot().generation) refreshCatalog()
      const allowed = livePaths('skill')
      const result = delegate.getSkills()
      return { skills: result.skills.filter((skill) => allowed.has(skill.filePath)), diagnostics: [...diagnostics, ...result.diagnostics] }
    },
    getPrompts() {
      if (catalogGeneration !== resources.snapshot().generation) refreshCatalog()
      const allowed = livePaths('prompt')
      const result = delegate.getPrompts()
      return { prompts: result.prompts.filter((prompt) => allowed.has(prompt.filePath)), diagnostics: [...diagnostics, ...result.diagnostics] }
    },
    getExtensions() {
      const base = hostExtensions()
      const used = new Set([...reserved, ...hostToolNames(base)])
      if (base.extensions.some((extension) => extension.path === RESOURCE_EXTENSION)) throw new Error('Task resource extension is already composed')
      for (const tool of tools) if (used.has(tool.name)) throw new Error(`Task resource tool conflicts with host: ${tool.name}`)
      return { ...base, extensions: options.toolsInExtensions ? [...base.extensions, resourceExtension] : [...base.extensions] }
    },
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => undefined,
    getSystemPromptSource: () => undefined,
    // AgentSession builds the skill advertisement from getSkills itself. Returning it here would
    // duplicate it and could replace the host's system policy in SDK system-prompt assembly.
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    getSkillAdvertisement() {
      const advertisement = formatSkillsForPrompt(loader.getSkills().skills, 'indirect')
      const block = advertisement.match(/<available_skills>[\s\S]*?<\/available_skills>/)?.[0]
      if (block) {
        verifiedAdvertisements.add(block)
        if (verifiedAdvertisements.size > 512) verifiedAdvertisements.delete(verifiedAdvertisements.values().next().value!)
      }
      return advertisement
    },
    expandCommand: (text) => resources.expandCommand(text),
    async getTools(reservedNames = []) {
      if (!options.toolsInExtensions) {
        // Explicit legacy host assembly remains an activation boundary, just as in TaskResources.
        return resources.createAgentTools(new Set([...reserved, ...reservedNames, ...hostToolNames(hostExtensions())]))
      }
      const names = new Set(reservedNames)
      for (const tool of tools) if (names.has(tool.name)) throw new Error(`Task resource tool conflicts with host: ${tool.name}`)
      return [...tools]
    },
    extendResources(paths: ResourcePaths) {
      // resources_discover may run extension code, but it cannot enlarge the approved catalog.
      // A new file must enter through TaskResources.reload and the existing source policy first.
      if (paths.themePaths?.length) throw new Error('TaskResources does not authorize theme paths')
      for (const [key, kind] of [['skillPaths', 'skill'], ['promptPaths', 'prompt']] as const) {
        const allowed = livePaths(kind)
        for (const entry of paths[key] ?? []) {
          if (!allowed.has(entry.path)) throw new Error(`Resource path is outside the managed selection: ${entry.path}`)
          checkMarkdownFile(entry.path)
        }
      }
      // Rebuild using service metadata/precedence; extension-supplied metadata cannot change scope.
      refreshCatalog()
    },
    async reload(_reloadOptions) {
      // Project-trust callbacks cannot authorize JS here; only TaskResources hash approval can.
      await initialize(true)
    }
  }
  // Project an already-loaded service without incrementing its generation or invalidating
  // customTools the main host may have assembled immediately before constructing this loader.
  await initialize(false)
  return loader
}
