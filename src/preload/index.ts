import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { createTaskResourcesApi } from '../shared/taskResources'
import type { PiSessionMigrationRequest, PiSessionMigrationResult } from '../main/piSessionMigration'
import type { SessionTreeNavigationRequest } from '../shared/sessionTree'

/** Main-process approval ownership uses runId; renderer controls use taskRunId. */
function approvalOwner(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object') return payload
  const identity = payload as { runId?: unknown; taskRunId?: unknown }
  return identity.taskRunId === undefined && typeof identity.runId === 'string'
    ? { ...payload, taskRunId: identity.runId } : payload
}

contextBridge.exposeInMainWorld('api', {
  appInfo: () => ipcRenderer.invoke('app:info'),
  setTheme: (theme: 'light' | 'dark') => ipcRenderer.invoke('app:setTheme', theme),
  getConfig: () => ipcRenderer.invoke('config:get'),
  saveConfig: (cfg: unknown) => ipcRenderer.invoke('config:save', cfg),
  testConnection: (cfg: unknown) => ipcRenderer.invoke('config:test', cfg),
  openDataDir: () => ipcRenderer.invoke('config:openDataDir'),
  diagLogs: (limit?: number) => ipcRenderer.invoke('diag:logs', limit),
  backupData: () => ipcRenderer.invoke('data:backup'),
  openBackups: () => ipcRenderer.invoke('data:openBackups'),
  openPath: (dir: string) => ipcRenderer.invoke('shell:openPath', dir),
  setPermission: (mode: string) => ipcRenderer.invoke('permission:set', mode),
  setModel: (ref: unknown) => ipcRenderer.invoke('model:set', ref),
  setDefaultModel: (payload: unknown) => ipcRenderer.invoke('model:default', payload),
  fetchProviderModels: (provider: unknown) => ipcRenderer.invoke('providers:fetchModels', provider),
  testProviderModel: (payload: unknown) => ipcRenderer.invoke('providers:test', payload),
  pickDir: () => ipcRenderer.invoke('dialog:pickDir'),
  pickProject: () => ipcRenderer.invoke('project:pick'),
  setProject: (dir: string) => ipcRenderer.invoke('project:set', dir),
  attachProjectDir: () => ipcRenderer.invoke('project:attachDir'),
  workbenchIndex: () => ipcRenderer.invoke('workbench:index'),
  /** @ 引用列工作目录第一层 */
  workspaceList: (dir?: string) => ipcRenderer.invoke('workspace:list', dir),
  listSessions: () => ipcRenderer.invoke('sessions:list'),
  migratePiSession: (payload: PiSessionMigrationRequest): Promise<PiSessionMigrationResult> => ipcRenderer.invoke('sessions:migrate-pi', payload),
  exportPiSessionToFile: (payload: { sessionId: string }) => ipcRenderer.invoke('sessions:export-pi', payload),
  sessionEntryTree: () => ipcRenderer.invoke('chat:tree'),
  compactSession: (payload: { sessionId: string; expectedLeafId: string | null }) => ipcRenderer.invoke('chat:compact', payload),
  cancelSessionCompaction: (sessionId: string) => ipcRenderer.invoke('chat:cancel-compaction', sessionId),
  navigateSessionTree: (payload: SessionTreeNavigationRequest) => ipcRenderer.invoke('chat:navigate-tree', payload),
  cancelSessionTreeNavigation: (sessionId: string) => ipcRenderer.invoke('chat:cancel-tree-navigation', sessionId),
  createItem: (payload: { type: 'task' | 'doc' | 'paper'; projectId?: string; title?: string; kind?: 'paper' | 'proposal' }) =>
    ipcRenderer.invoke('item:create', payload),
  newSession: (payload?: { projectId?: string; workspaceDir?: string }) =>
    ipcRenderer.invoke('sessions:new', payload ?? {}),
  forkSession: (payload: { ui: unknown[]; title?: string; projectId?: string; workspaceDir?: string; sourceSessionId?: string; userCount?: number; userTurnIndex?: number; parentMessageId?: string }) =>
    ipcRenderer.invoke('sessions:fork', payload),
  sessionTree: () => ipcRenderer.invoke('sessions:tree'),
  activateSession: (id: string) => ipcRenderer.invoke('sessions:activate', id),
  saveSession: (payload: unknown) => ipcRenderer.invoke('sessions:save', payload),
  saveSessionDraft: (payload: unknown) => ipcRenderer.invoke('sessions:draft', payload),
  clearSessionDraft: (id?: string) => ipcRenderer.invoke('sessions:draftClear', id),
  deleteSession: (id: string) => ipcRenderer.invoke('sessions:delete', id),
  trashList: () => ipcRenderer.invoke('trash:list'),
  trashRestore: (payload: unknown) => ipcRenderer.invoke('trash:restore', payload),
  trashPurge: (payload: unknown) => ipcRenderer.invoke('trash:purge', payload),
  trashEmpty: () => ipcRenderer.invoke('trash:empty'),
  patchSession: (payload: unknown) => ipcRenderer.invoke('sessions:patch', payload),
  // 项目实体（对话 / 翻译 / 论文共用一套）
  listProjects: () => ipcRenderer.invoke('projects:list'),
  createProject: (payload: unknown) => ipcRenderer.invoke('projects:create', payload),
  updateProject: (payload: unknown) => ipcRenderer.invoke('projects:update', payload),
  deleteProject: (id: string) => ipcRenderer.invoke('projects:delete', id),
  // 翻译文档
  listDocs: () => ipcRenderer.invoke('docs:list'),
  openDoc: (id: string) => ipcRenderer.invoke('docs:open', id),
  saveDoc: (doc: unknown) => ipcRenderer.invoke('docs:save', doc),
  deleteDoc: (id: string) => ipcRenderer.invoke('docs:delete', id),
  patchDoc: (payload: unknown) => ipcRenderer.invoke('docs:patch', payload),
  send: (text: string, images?: string[], request?: { text: string; images: string[]; context?: string }) =>
    ipcRenderer.invoke('chat:send', { text, images, ...(request ? { request } : {}) }),
  /** 重试/改了再发前，先把主进程里的最后一轮删掉，避免同一条提问出现两次 */
  rewindLastTurn: () => ipcRenderer.invoke('chat:rewind'),
  /** 删中间消息：裁到前 N 条用户消息 */
  rewindToUsers: (userCount: number, ui?: unknown[], target?: { userId?: string; userTurnIndex?: number }) => ipcRenderer.invoke('chat:rewind', { userCount, ui, target }),
  steer: (text: string) => ipcRenderer.invoke('chat:steer', { text }),
  followUp: (text: string) => ipcRenderer.invoke('chat:followUp', { text }),
  queueStatus: () => ipcRenderer.invoke('chat:queues'),
  removeQueued: (id: string) => ipcRenderer.invoke('chat:removeQueued', id),
  resumeTask: (id: string) => ipcRenderer.invoke('tasks:resume', id),
  inspect: () => ipcRenderer.invoke('chat:inspect'),
  /** 单条只读工具重试 */
  retryTool: (name: string, args: unknown) => ipcRenderer.invoke('chat:retryTool', { name, args }),
  restoreChange: (change: unknown) => ipcRenderer.invoke('checkpoint:restore', change),
  revertChangeHunks: (change: unknown, indexes: number[]) =>
    ipcRenderer.invoke('checkpoint:revertHunks', { change, indexes }),
  listTasks: (sessionId?: string) => ipcRenderer.invoke('tasks:list', sessionId),
  getTask: (id: string) => ipcRenderer.invoke('tasks:get', id),
  taskEvents: (id: string, limit?: number) => ipcRenderer.invoke('tasks:events', id, limit),
  confirmDocumentTaskSaved: (id: string) => ipcRenderer.invoke('tasks:documentSaved', id),
  documentJobs: (ref: { type: 'paper' | 'doc'; id: string }) => ipcRenderer.invoke('documentJobs:list', ref),
  cancelDocumentJob: (jobId: string) => ipcRenderer.invoke('documentJobs:cancel', jobId),
  onDocumentJob: (cb: (snapshot: unknown) => void) => {
    const handler = (_e: unknown, snapshot: unknown): void => cb(snapshot)
    ipcRenderer.on('documentJobs:changed', handler as never)
    return () => ipcRenderer.removeListener('documentJobs:changed', handler as never)
  },
  cancelTask: () => ipcRenderer.invoke('task:cancel'),
  setSection: (name: string, content: string | null) => ipcRenderer.invoke('chat:section', { name, content }),
  setToolEnabled: (name: string, enabled: boolean) => ipcRenderer.invoke('chat:tool', { name, enabled }),
  notice: (text: string, level?: string) => ipcRenderer.invoke('chat:notice', { text, level }),
  batch: (prompts: string[], systemPrompt?: string, batchId?: string) => ipcRenderer.invoke('batch:run', { prompts, systemPrompt, batchId }),
  cancelBatch: (batchId: string) => ipcRenderer.invoke('batch:cancel', { batchId }),
  checkSchema: (raw: string) => ipcRenderer.invoke('schema:check', raw),
  metrics: () => ipcRenderer.invoke('metrics:snapshot'),
  exportMetrics: () => ipcRenderer.invoke('metrics:export'),
  queryMetrics: (query: unknown) => ipcRenderer.invoke('metrics:query', query),
  queryTraces: (query: unknown) => ipcRenderer.invoke('traces:query', query),
  jobs: () => ipcRenderer.invoke('pi:jobs'),
  cancelJob: (id: string) => ipcRenderer.invoke('pi:cancelJob', id),
  resumeJob: (id: string) => ipcRenderer.invoke('pi:resumeJob', id),
  importCliAuth: () => ipcRenderer.invoke('pi:cliAuth'),
  fauxTest: () => ipcRenderer.invoke('pi:faux'),
  diagnostics: () => ipcRenderer.invoke('pi:diagnostics'),
  compatTest: () => ipcRenderer.invoke('pi:compat'),
  codemodeTest: () => ipcRenderer.invoke('pi:codemodeTest'),
  clearQueues: () => ipcRenderer.invoke('chat:clearQueues'),
  setThinking: (level: string) => ipcRenderer.invoke('chat:thinking', level),
  /** 界面字号：整页缩放，1 为原始大小 */
  setZoom: (factor: number) => ipcRenderer.send('ui:zoom', factor),
  continueChat: () => ipcRenderer.invoke('chat:continue'),
  usage: () => ipcRenderer.invoke('pi:usage'),
  importMcp: () => ipcRenderer.invoke('mcp:import'),
  mcpPresets: () => ipcRenderer.invoke('mcp:presets'),
  taskResources: createTaskResourcesApi((channel, payload) => ipcRenderer.invoke(channel, payload)),
  mcpStatus: () => ipcRenderer.invoke('mcp:status'),
  mcpReconnect: (name: string) => ipcRenderer.invoke('mcp:reconnect', name),
  mcpResources: (request: unknown) => ipcRenderer.invoke('mcp:resources', request),
  mcpReadResource: (request: unknown) => ipcRenderer.invoke('mcp:read', request),
  mcpCancelResource: (id: string) => ipcRenderer.invoke('mcp:cancel', id),
  listBuiltin: () => ipcRenderer.invoke('pi:builtin:list'),
  refreshBuiltin: () => ipcRenderer.invoke('pi:builtin:refresh'),
  importEnvKeys: () => ipcRenderer.invoke('pi:builtin:env'),
  checkBuiltin: (providerId: string) => ipcRenderer.invoke('pi:builtin:check', { providerId }),
  mediaStatus: () => ipcRenderer.invoke('pi:media:status'),
  revealPath: (file: string) => ipcRenderer.invoke('shell:reveal', file),
  generateImageMedia: (payload: {
    prompt: string
    size?: string
    aspectRatio?: string
    providerId?: string
    modelId?: string
  }) =>
    ipcRenderer.invoke('media:image', payload),
  generateVideo: (payload: {
    prompt: string
    providerId?: string
    modelId?: string
    mode?: 'text' | 'keyframe' | 'reference'
    seconds?: number
    size?: string
    aspectRatio?: string
    firstFrame?: string
    lastFrame?: string
    images?: string[]
    audios?: string[]
  }) => ipcRenderer.invoke('media:video:create', payload),
  listVideos: (limit?: number) => ipcRenderer.invoke('media:video:list', limit),
  getVideo: (id: string) => ipcRenderer.invoke('media:video:get', id),
  cancelVideo: (id: string) => ipcRenderer.invoke('media:video:cancel', id),
  retryVideo: (id: string) => ipcRenderer.invoke('media:video:retry', id),
  videoCaps: (modelId: string) => ipcRenderer.invoke('media:video:caps', modelId),
  onVideoUpdate: (cb: (job: unknown) => void) => {
    const handler = (_e: unknown, data: unknown): void => cb(data)
    ipcRenderer.on('media:video:update', handler as never)
    return () => ipcRenderer.removeListener('media:video:update', handler as never)
  },
  pathsAudit: () => ipcRenderer.invoke('paths:audit'),
  migratePaths: (target?: string) => ipcRenderer.invoke('paths:migrate', { target }),
  saveBuiltinKey: (providerId: string, key: string) => ipcRenderer.invoke('pi:builtin:key', { providerId, key }),
  loginBuiltin: (providerId: string) => ipcRenderer.invoke('pi:builtin:oauth', { providerId }),
  logoutBuiltin: (providerId: string) => ipcRenderer.invoke('pi:builtin:logout', { providerId }),
  traces: () => ipcRenderer.invoke('pi:traces'),
  runtimeInfo: () => ipcRenderer.invoke('pi:runtime'),
  abort: () => ipcRenderer.invoke('chat:abort'),
  reset: () => ipcRenderer.invoke('chat:reset'),
  pickFiles: () => ipcRenderer.invoke('file:pickText'),
  getGlossary: () => ipcRenderer.invoke('glossary:get'),
  saveGlossary: (items: unknown) => ipcRenderer.invoke('glossary:save', items),
  glossaryLibs: (projectId?: string) => ipcRenderer.invoke('glossary:libs', projectId),
  saveGlossaryLib: (lib: unknown) => ipcRenderer.invoke('glossary:lib:save', lib),
  deleteGlossaryLib: (payload: unknown) => ipcRenderer.invoke('glossary:lib:delete', payload),
  importGlossaryLib: (projectId?: string) => ipcRenderer.invoke('glossary:lib:import', projectId),
  importGlossaryLibPath: (payload: unknown) => ipcRenderer.invoke('glossary:lib:importPath', payload),
  getProjectGlossary: (projectId: string) => ipcRenderer.invoke('glossary:project:get', projectId),
  saveProjectGlossary: (payload: unknown) => ipcRenderer.invoke('glossary:project:save', payload),
  listSnippets: (projectId?: string) => ipcRenderer.invoke('snippet:list', projectId),
  saveSnippet: (input: unknown) => ipcRenderer.invoke('snippet:save', input),
  removeSnippet: (id: string) => ipcRenderer.invoke('snippet:remove', id),
  suggestGlossary: (req: unknown) => ipcRenderer.invoke('glossary:suggest', req),
  onGlossaryProgress: (cb: (payload: unknown) => void) => {
    const handler = (_e: unknown, data: unknown): void => cb(data)
    ipcRenderer.on('glossary:progress', handler as never)
    return () => ipcRenderer.removeListener('glossary:progress', handler as never)
  },
  importText: () => ipcRenderer.invoke('translate:import'),
  translateRun: (req: unknown) => ipcRenderer.invoke('translate:run', req),
  translateSubset: (req: unknown) => ipcRenderer.invoke('translate:subset', req),
  importTextPath: (file: string) => ipcRenderer.invoke('translate:importPath', file),
  pathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  },
  readBinary: (file: string) => ipcRenderer.invoke('file:readBinary', file),
  ocrFile: (file: string) => ipcRenderer.invoke('ocr:file', file),
  ocrImage: (base64: string) => ipcRenderer.invoke('ocr:image', base64),
  getTranslateConcurrency: () => ipcRenderer.invoke('translate:concurrency:get'),
  setTranslateConcurrency: (n: number) => ipcRenderer.invoke('translate:concurrency:set', n),
  translateAbort: (jobId?: string) => ipcRenderer.invoke('translate:abort', jobId),
  translateOne: (payload: unknown) => ipcRenderer.invoke('translate:one', payload),
  polishText: (payload: unknown) => ipcRenderer.invoke('translate:polish', payload),
  translateExport: (payload: unknown) => ipcRenderer.invoke('translate:export', payload),
  onTranslateDelta: (cb: (payload: unknown) => void) => {
    const handler = (_e: unknown, data: unknown): void => cb(data)
    ipcRenderer.on('translate:delta', handler as never)
    return () => ipcRenderer.removeListener('translate:delta', handler as never)
  },
  onTranslateSegment: (cb: (payload: unknown) => void) => {
    const handler = (_e: unknown, data: unknown): void => cb(data)
    ipcRenderer.on('translate:segment', handler as never)
    return () => ipcRenderer.removeListener('translate:segment', handler as never)
  },
  onTranslateProgress: (cb: (payload: unknown) => void) => {
    const handler = (_e: unknown, data: unknown): void => cb(data)
    ipcRenderer.on('translate:progress', handler as never)
    return () => ipcRenderer.removeListener('translate:progress', handler as never)
  },
  /** 某段重试两次仍失败：界面标红，不占位 */
  onTranslateFail: (cb: (payload: unknown) => void) => {
    const handler = (_e: unknown, data: unknown): void => cb(data)
    ipcRenderer.on('translate:fail', handler as never)
    return () => ipcRenderer.removeListener('translate:fail', handler as never)
  },
  replyConfirm: (id: string, allow: boolean) => ipcRenderer.invoke('confirm:reply', { id, allow }),
  listPapers: () => ipcRenderer.invoke('paper:list'),
  libraryList: () => ipcRenderer.invoke('library:list'),
  libraryImport: () => ipcRenderer.invoke('library:import'),
  libraryImportPaths: (files: string[]) => ipcRenderer.invoke('library:importPaths', files),
  librarySearch: (payload: unknown) => ipcRenderer.invoke('library:search', payload),
  libraryRead: (payload: unknown) => ipcRenderer.invoke('library:read', payload),
  libraryRemove: (id: string) => ipcRenderer.invoke('library:remove', id),
  libraryRef: (id: string) => ipcRenderer.invoke('library:ref', id),
  openPaper: (id?: string) => ipcRenderer.invoke('paper:open', id),
  newPaper: (payload?: string | { title?: string; kind?: 'paper' | 'proposal' }) => ipcRenderer.invoke('paper:new', payload),
  savePaper: (doc: unknown) => ipcRenderer.invoke('paper:save', doc),
  savePaperDraft: (doc: unknown) => ipcRenderer.invoke('paper:draft', doc),
  paperDraft: (id: string) => ipcRenderer.invoke('paper:draftGet', id),
  clearPaperDraft: (id: string) => ipcRenderer.invoke('paper:draftClear', id),
  numbersToTitles: (id: string) => ipcRenderer.invoke('paper:numbersToTitles', id),
  deletePaper: (id: string) => ipcRenderer.invoke('paper:delete', id),
  checkPaper: (doc: unknown) => ipcRenderer.invoke('paper:check', doc),
  paperSources: (payload: unknown) => ipcRenderer.invoke('paper:sources', payload),
  importBib: (file?: string) => ipcRenderer.invoke('paper:importBib', file),
  writeSection: (req: unknown) => ipcRenderer.invoke('paper:write', req),
  polishPaper: (req: unknown) => ipcRenderer.invoke('paper:polish', req),
  assemblePaper: (doc: unknown) => ipcRenderer.invoke('paper:assemble', doc),
  gatherFacts: (req: unknown) => ipcRenderer.invoke('paper:facts', req),
  translatePaper: (req: unknown) => ipcRenderer.invoke('paper:translate', req),
  paperAsk: (req: unknown) => ipcRenderer.invoke('paper:ask', req),
  pickPaperImage: () => ipcRenderer.invoke('paper:pickImage'),
  abortPaper: (key?: string) => ipcRenderer.invoke('paper:abort', key),
  suggestOutline: (doc: unknown) => ipcRenderer.invoke('paper:outline', doc),
  exportPaper: (payload: unknown) => ipcRenderer.invoke('paper:export', payload),
  exportPaperTo: (payload: unknown) => ipcRenderer.invoke('paper:exportTo', payload),
  previewPaper: (payload: unknown) => ipcRenderer.invoke('paper:previewHtml', payload),
  suggestAbstract: (doc: unknown) => ipcRenderer.invoke('paper:abstract', doc),
  importOutline: () => ipcRenderer.invoke('paper:importOutline'),
  listTemplates: () => ipcRenderer.invoke('templates:list'),
  saveTemplate: (tpl: unknown) => ipcRenderer.invoke('templates:save', tpl),
  removeTemplate: (id: string) => ipcRenderer.invoke('templates:remove', id),
  runSelfTest: (slot?: string) => ipcRenderer.invoke('ai:selftest', slot),
  onPaperDelta: (cb: (payload: unknown) => void) => {
    const handler = (_e: unknown, data: unknown): void => cb(data)
    ipcRenderer.on('paper:delta', handler as never)
    return () => ipcRenderer.removeListener('paper:delta', handler as never)
  },
  /** 索引变更通知：主进程写盘后主动推，侧栏据此刷新 */
  onWorkbenchChanged: (cb: (payload: { section?: string }) => void) => {
    const handler = (_e: unknown, data: unknown): void => cb((data ?? {}) as { section?: string })
    ipcRenderer.on('workbench:changed', handler as never)
    return () => ipcRenderer.removeListener('workbench:changed', handler as never)
  },
  onPaperAskDelta: (cb: (payload: unknown) => void) => {
    const handler = (_e: unknown, data: unknown): void => cb(data)
    ipcRenderer.on('paper:ask-delta', handler as never)
    return () => ipcRenderer.removeListener('paper:ask-delta', handler as never)
  },
  onPaperStatus: (cb: (payload: { sectionId: string; status: string; jobId?: string }) => void) => {
    const handler = (_e: unknown, data: unknown): void =>
      cb(data as { sectionId: string; status: string; jobId?: string })
    ipcRenderer.on('paper:status', handler as never)
    return () => ipcRenderer.removeListener('paper:status', handler as never)
  },
  onConfirmRequest: (cb: (req: unknown) => void) => {
    const handler = (_e: unknown, data: unknown): void => cb(approvalOwner(data))
    ipcRenderer.on('agent:confirm', handler as never)
    return () => ipcRenderer.removeListener('agent:confirm', handler as never)
  },
  onConfirmClose: (cb: (payload: unknown) => void) => {
    const handler = (_e: unknown, data: unknown): void => cb(approvalOwner(data))
    ipcRenderer.on('agent:confirm-close', handler as never)
    return () => ipcRenderer.removeListener('agent:confirm-close', handler as never)
  },
  onAgentEvent: (cb: (event: unknown) => void) => {
    const handler = (_e: unknown, data: unknown): void => cb(data)
    ipcRenderer.on('agent:event', handler as never)
    return () => ipcRenderer.removeListener('agent:event', handler as never)
  },
  onRecovered: (cb: (payload: { file: string; kind: string }) => void) => {
    const handler = (_e: unknown, data: unknown): void => cb(data as { file: string; kind: string })
    ipcRenderer.on('app:recovered', handler as never)
    return () => ipcRenderer.removeListener('app:recovered', handler as never)
  },
  /** 有文件两份都读坏、列表只能沿用上次内容时通知前端：只报一次，不去轰炸 */
  onDataDamaged: (cb: (payload: { files: string[] }) => void) => {
    const handler = (_e: unknown, data: unknown): void => cb((data ?? { files: [] }) as { files: string[] })
    ipcRenderer.on('data:damaged', handler as never)
    return () => ipcRenderer.removeListener('data:damaged', handler as never)
  },
  jobsList: () => ipcRenderer.invoke('jobs:list'),
  jobsAbort: (id: string) => ipcRenderer.invoke('jobs:abort', id),
  onJobsChanged: (cb: (list: unknown) => void) => {
    const handler = (_e: unknown, data: unknown): void => cb(data)
    ipcRenderer.on('jobs:changed', handler as never)
    return () => ipcRenderer.removeListener('jobs:changed', handler as never)
  }
})
