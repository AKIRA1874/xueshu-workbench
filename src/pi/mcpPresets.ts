import { app } from 'electron'
import path from 'path'
import type { McpServerEntry } from '../main/config'

/**
 * 五个预置 MCP server：
 * - crossref：元数据
 * - arxiv：预印本
 * - zotero：本机文献库
 * - library：白名单目录全文检索
 * - browser：网页正文抓取
 *
 * 都跑在 Electron 自带的 Node 里（ELECTRON_RUN_AS_NODE），不要求用户另装 node。
 */

export function mcpServerRoot(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'mcp-servers')
    : path.join(app.getAppPath(), 'mcp-servers')
}

export function presetMcpServers(roots: string[] = []): Record<string, McpServerEntry> {
  const dir = mcpServerRoot()
  const node = process.execPath
  const baseEnv = { ELECTRON_RUN_AS_NODE: '1' }
  const server = (file: string, env?: Record<string, string>): McpServerEntry => ({
    type: 'stdio',
    command: node,
    args: [path.join(dir, file)],
    env: { ...baseEnv, ...(env ?? {}) },
    cwd: roots[0],
    enabled: true,
    timeout: 20,
    description: `预置：${file.replace(/\.mjs$/, '')}`
  })
  return {
    crossref: server('crossref.mjs'),
    arxiv: server('arxiv.mjs'),
    zotero: server('zotero.mjs', {
      ZOTERO_BASE_URL: process.env.ZOTERO_BASE_URL || 'http://127.0.0.1:23119/api/users/0'
    }),
    library: server('local-library.mjs', { LOCAL_LIBRARY_DIR: roots[0] ?? app.getPath('documents') }),
    browser: server('browser.mjs')
  }
}

/** 只补缺失项，不覆盖用户自己改过的同名服务器 */
export function withPresetMcpServers(
  current: Record<string, McpServerEntry>,
  roots: string[] = []
): Record<string, McpServerEntry> {
  const presets = presetMcpServers(roots)
  const out = { ...current }
  for (const [name, entry] of Object.entries(presets)) {
    if (!out[name]) out[name] = entry
  }
  return out
}
