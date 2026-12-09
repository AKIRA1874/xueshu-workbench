import type { IpcMain } from 'electron'
import { randomUUID } from 'node:crypto'
import type { DocumentJobs } from './documentJobs'
import { llmFor, loadConfig, type Provider } from './config'
import { fetchModels } from './providers'
import { testProviderConnection } from '../engine/connectivity'
import { configurePricing, readUsageSummary } from '../pi/ledger'
import {
  checkBuiltinAuth, importBuiltinEnvKeys, importCliAuth, listBuiltinProviders,
  refreshBuiltinProviders, saveBuiltinKey
} from '../pi/modelCenter'
import { loginBuiltinOAuth, logoutBuiltin } from '../pi/oauth'
import { importPiMcpConfig } from '../pi/mcp'
import { withPresetMcpServers } from '../pi/mcpPresets'
import { recentTraces } from '../pi/trace'
import { runBatch } from '../pi/batch'
import { runFauxSelfTest } from '../pi/faux'
import { exportMetrics, metricsSnapshot, queryMetrics, queryTraces } from '../pi/metrics'
import { cancelJob, listJobs, resumeJob } from '../pi/jobs'
import { parseJsonWithSchema } from '../pi/schema'
import { recentDiagnostics } from '../pi/diagnostics'
import { runCompatRegression } from '../pi/compat'
import { runCodemodeSelfTest } from '../pi/codemode'
import { PI_AI_VERSION, AI_TELEMETRY_SCHEMA } from '@earendil-works/pi-ai'
import { getOverflowPatterns } from '@earendil-works/pi-ai/utils/overflow'
import { runSelfTest } from './selftest'

export interface RuntimeIpcDependencies {
  ipc: Pick<IpcMain, 'handle'>
  log: (line: string) => void
  documentJobs?: DocumentJobs
}

export interface RuntimeIpcLifecycle {
  /** Reject new batches, cancel current work, then wait for accounting/finalizers. */
  shutdown(): Promise<void>
}

/** Provider/auth and runtime observability APIs have no ownership of chat state. */
export function registerRuntimeIpc(deps: RuntimeIpcDependencies): RuntimeIpcLifecycle {
  const { ipc, log } = deps
  const batches = new Map<string, { controller: AbortController; owner: number | undefined; done: Promise<unknown> }>()
  let closing = false
  // ---------- 供应商 ----------
  ipc.handle('providers:fetchModels', async (_e, provider: Provider) => {
    const res = await fetchModels({
      baseUrl: String(provider?.baseUrl ?? ''),
      apiFormat: provider?.apiFormat ?? 'openai',
      apiKey: String(provider?.apiKey ?? '')
    })
    log(`拉取模型 ${provider?.name ?? ''} ok=${res.ok} n=${res.models.length} ${res.error ?? ''}`)
    return res
  })

  ipc.handle('providers:test', async (_e, payload: { provider: Provider; modelId: string }) => {
    const cfg = await loadConfig()
    const res = await testProviderConnection(cfg, payload?.provider, String(payload?.modelId ?? ''))
    log(`模型流式测速 ${payload?.provider?.name ?? ''}/${payload?.modelId ?? ''} ok=${res.ok} ${res.ms}ms`)
    return res
  })

  ipc.handle('pi:builtin:list', async () => listBuiltinProviders())
  ipc.handle('pi:builtin:env', async () => {
    const res = await importBuiltinEnvKeys()
    if (res.imported > 0) log(`从环境变量导入 ${res.imported} 个 provider Key`)
    return res
  })
  ipc.handle('pi:builtin:check', async (_e, payload: { providerId: string }) => checkBuiltinAuth(String(payload?.providerId ?? '')))
  ipc.handle('pi:builtin:refresh', async () => {
    const res = await refreshBuiltinProviders()
    if (res.ok) log(`内置模型目录已刷新：${res.providers} 个 provider / ${res.models} 个模型`)
    return res
  })
  ipc.handle('pi:builtin:key', async (_e, payload: { providerId: string; key: string }) => {    await saveBuiltinKey(String(payload?.providerId ?? ''), String(payload?.key ?? ''))
    log(`内置模型 Key 已更新 ${payload?.providerId ?? ''}`)
    return { ok: true }
  })

  ipc.handle('pi:builtin:oauth', async (_e, payload: { providerId: string }) => {
    const id = String(payload?.providerId ?? '')
    log(`开始 OAuth 登录 ${id}`)
    const res = await loginBuiltinOAuth(id)
    log(`OAuth 登录 ${id} ${res.ok ? '完成' : `失败：${res.error}`}`)
    return res
  })

  ipc.handle('pi:builtin:logout', async (_e, payload: { providerId: string }) => {
    await logoutBuiltin(String(payload?.providerId ?? ''))
    log(`已退出内置模型 ${payload?.providerId ?? ''}`)
    return { ok: true }
  })

  ipc.handle('pi:traces', async () => recentTraces(8))
  ipc.handle('pi:runtime', async () => ({
    piVersion: PI_AI_VERSION,
    telemetrySchema: AI_TELEMETRY_SCHEMA.version,
    overflowPatterns: getOverflowPatterns().map((r) => String(r))
  }))

  ipc.handle('mcp:import', async () => {
    const res = await importPiMcpConfig()
    if (res.ok) log(`MCP 导入 ${res.files.join('；') || '未找到配置文件'}，${Object.keys(res.servers).length} 个服务器`)
    return res
  })

  ipc.handle('mcp:presets', async () => {
    const cfg = await loadConfig()
    return withPresetMcpServers({}, cfg.workspace.roots)
  })

  ipc.handle('batch:run', (_e, payload: { prompts: string[]; systemPrompt?: string; batchId?: string }) => {
    if (closing) throw new Error('应用正在关闭，不能启动批处理')
    if (!Array.isArray(payload?.prompts) || payload.prompts.length > 32) throw new Error('批处理每批最多 32 项')
    const prompts = payload.prompts.map(String)
    if (prompts.some((prompt) => prompt.length > 100000)) throw new Error('批处理提示词超过 100000 字符')
    if (payload.systemPrompt !== undefined && (typeof payload.systemPrompt !== 'string' || payload.systemPrompt.length > 100000)) throw new Error('批处理系统提示词无效')
    const batchId = payload.batchId ?? randomUUID()
    if (typeof batchId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(batchId)) throw new Error('批次 ID 无效')
    if (batches.has(batchId)) throw new Error('批次 ID 已在运行')
    if (batches.size >= 2) throw new Error('批处理总并发上限为 2')
    const controller = new AbortController()
    const owner = _e?.sender?.id
    // Own the ID before config I/O so cancellation/shutdown cannot miss preflight.
    const done = Promise.resolve().then(async () => {
      const cfg = await loadConfig()
      controller.signal.throwIfAborted()
      return runBatch(cfg, prompts, payload.systemPrompt, { batchId, signal: controller.signal, documentJobs: deps.documentJobs })
    }).finally(() => { batches.delete(batchId) })
    batches.set(batchId, { controller, owner, done })
    return done
  })
  ipc.handle('batch:cancel', (_e, payload: { batchId: string }) => {
    const entry = typeof payload?.batchId === 'string' ? batches.get(payload.batchId) : undefined
    if (!entry || entry.owner !== _e?.sender?.id) return false
    entry.controller.abort('user')
    return true
  })

  ipc.handle('schema:check', async (_e, raw: string) => parseJsonWithSchema(String(raw ?? '')))
  ipc.handle('metrics:snapshot', async () => metricsSnapshot())
  ipc.handle('metrics:export', async () => ({ ok: true, path: await exportMetrics() }))
  ipc.handle('metrics:query', async (_e, query: Parameters<typeof queryMetrics>[0]) => queryMetrics(query))
  ipc.handle('traces:query', async (_e, query: Parameters<typeof queryTraces>[0]) => queryTraces(query))
  ipc.handle('pi:jobs', async () => listJobs())
  ipc.handle('pi:cancelJob', async (_e, id: string) => cancelJob(String(id ?? '')))
  ipc.handle('pi:resumeJob', async (_e, id: string) => {
    const cfg = await loadConfig()
    const job = (await listJobs()).find((row) => row.id === String(id ?? ''))
    const ref = job?.task === 'translate' ? cfg.defaults.translate : cfg.defaults.paper
    return resumeJob(String(id ?? ''), cfg, llmFor(cfg, ref))
  })
  ipc.handle('pi:cliAuth', async () => {
    const res = await importCliAuth()
    log(`CLI auth 导入 ${res.imported} 个 provider`)
    return res
  })
  ipc.handle('pi:faux', async () => runFauxSelfTest())
  ipc.handle('pi:diagnostics', async () => recentDiagnostics(40))
  ipc.handle('pi:compat', async () => runCompatRegression())
  ipc.handle('pi:codemodeTest', async () => runCodemodeSelfTest())

  ipc.handle('pi:usage', async () => {
    const pricing = (await loadConfig()).llm.pricing
    if (pricing) configurePricing(pricing)
    return readUsageSummary()
  })

  // ---------- AI 自检 ----------
  ipc.handle('ai:selftest', async (_e, slot?: 'chat' | 'translate' | 'paper') => {
    const cfg = await loadConfig()
    const key = slot === 'chat' || slot === 'translate' ? slot : 'paper'
    const started = Date.now()
    const items = await runSelfTest(llmFor(cfg, cfg.defaults[key]))
    log(
      `AI 自检 ${key} ${Date.now() - started}ms ` + items.map((i) => `${i.key}=${i.ok ? 'ok' : 'fail'}`).join(' ')
    )
    return items
  })
  return {
    shutdown: async () => {
      closing = true
      for (const batch of batches.values()) batch.controller.abort('shutdown')
      await Promise.allSettled([...batches.values()].map((batch) => batch.done))
    }
  }
}
