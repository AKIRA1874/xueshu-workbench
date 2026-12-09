import { serve } from './common.mjs'

serve(
  'workbench-crossref',
  '1.0.0',
  [
    {
      name: 'crossref_search',
      description: '检索 Crossref 元数据；返回标题、作者、年份、DOI、期刊、摘要链接。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索词' },
          rows: { type: 'number', description: '返回条数，1-20', default: 5 },
          includeAbstract: { type: 'boolean', default: false }
        },
        required: ['query']
      }
    },
    {
      name: 'crossref_work',
      description: '按 DOI 取 Crossref 单条记录。',
      inputSchema: {
        type: 'object',
        properties: { doi: { type: 'string' } },
        required: ['doi']
      }
    }
  ],
  {
    crossref_search: async ({ query, rows = 5, includeAbstract = false }) => {
      const n = Math.max(1, Math.min(20, Number(rows) || 5))
      const url = `https://api.crossref.org/works?query=${encodeURIComponent(String(query ?? ''))}&rows=${n}&select=DOI,title,author,issued,container-title,abstract,URL`
      const res = await fetch(url, { headers: { 'user-agent': 'xueshu-workbench/0.9.7 (mailto:local)' } })
      if (!res.ok) throw new Error(`Crossref HTTP ${res.status}`)
      const data = await res.json()
      const items = (data.message?.items ?? []).map((item) => ({
        doi: item.DOI,
        title: Array.isArray(item.title) ? item.title[0] : item.title,
        authors: (item.author ?? []).map((a) => [a.given, a.family].filter(Boolean).join(' ')),
        year: item.issued?.['date-parts']?.[0]?.[0],
        journal: Array.isArray(item['container-title']) ? item['container-title'][0] : item['container-title'],
        url: item.URL,
        ...(includeAbstract && item.abstract ? { abstract: String(item.abstract).replace(/<[^>]+>/g, '').slice(0, 2000) } : {})
      }))
      return { count: items.length, items }
    },
    crossref_work: async ({ doi }) => {
      const res = await fetch(`https://api.crossref.org/works/${encodeURIComponent(String(doi ?? ''))}`, {
        headers: { 'user-agent': 'xueshu-workbench/0.9.7 (mailto:local)' }
      })
      if (!res.ok) throw new Error(`Crossref HTTP ${res.status}`)
      const data = await res.json()
      return data.message ?? {}
    }
  }
)
