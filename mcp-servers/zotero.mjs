import { serve } from './common.mjs'

const BASE = process.env.ZOTERO_BASE_URL || 'http://127.0.0.1:23119/api/users/0'

serve(
  'workbench-zotero',
  '1.0.0',
  [
    {
      name: 'zotero_search',
      description: '检索本机 Zotero 文献库（需要 Zotero 7 打开并允许本地 API）。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          limit: { type: 'number', default: 10 },
          itemType: { type: 'string', description: '可选：journalArticle/book 等' }
        },
        required: ['query']
      }
    },
    {
      name: 'zotero_item',
      description: '按 Zotero item key 读取条目详情。',
      inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] }
    },
    {
      name: 'zotero_collections',
      description: '列出 Zotero 分类。',
      inputSchema: { type: 'object', properties: {} }
    }
  ],
  {
    zotero_search: async ({ query, limit = 10, itemType }) => {
      const n = Math.max(1, Math.min(50, Number(limit) || 10))
      const params = new URLSearchParams({ q: String(query ?? ''), limit: String(n), format: 'json' })
      if (itemType) params.set('itemType', String(itemType))
      const res = await fetch(`${BASE}/items?${params.toString()}`)
      if (!res.ok) throw new Error(`Zotero HTTP ${res.status}；请确认 Zotero 已打开并启用本地 API`)
      const data = await res.json()
      return (Array.isArray(data) ? data : []).map((item) => ({
        key: item.key,
        version: item.version,
        title: item.data?.title,
        creators: (item.data?.creators ?? []).map((c) => c.name || [c.firstName, c.lastName].filter(Boolean).join(' ')),
        date: item.data?.date,
        doi: item.data?.DOI,
        url: item.data?.url,
        itemType: item.data?.itemType
      }))
    },
    zotero_item: async ({ key }) => {
      const res = await fetch(`${BASE}/items/${encodeURIComponent(String(key ?? ''))}`)
      if (!res.ok) throw new Error(`Zotero HTTP ${res.status}`)
      return await res.json()
    },
    zotero_collections: async () => {
      const res = await fetch(`${BASE}/collections`)
      if (!res.ok) throw new Error(`Zotero HTTP ${res.status}`)
      return await res.json()
    }
  }
)
