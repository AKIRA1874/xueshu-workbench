import { serve } from './common.mjs'

function tag(xml, name) {
  const m = xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'i'))
  return m ? m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : ''
}

serve(
  'workbench-arxiv',
  '1.0.0',
  [
    {
      name: 'arxiv_search',
      description: '检索 arXiv 预印本，返回标题、作者、摘要、发布日期、abs/pdf 链接。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索词，支持 arXiv 语法' },
          maxResults: { type: 'number', default: 5 },
          sortBy: { type: 'string', enum: ['relevance', 'lastUpdatedDate', 'submittedDate'], default: 'relevance' }
        },
        required: ['query']
      }
    },
    {
      name: 'arxiv_get',
      description: '按 arXiv id 取单条记录。',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }
    }
  ],
  {
    arxiv_search: async ({ query, maxResults = 5, sortBy = 'relevance' }) => {
      const n = Math.max(1, Math.min(20, Number(maxResults) || 5))
      const url = `http://export.arxiv.org/api/query?search_query=${encodeURIComponent(String(query ?? ''))}&start=0&max_results=${n}&sortBy=${encodeURIComponent(sortBy)}`
      const res = await fetch(url)
      if (!res.ok) throw new Error(`arXiv HTTP ${res.status}`)
      return parseFeed(await res.text())
    },
    arxiv_get: async ({ id }) => {
      const res = await fetch(`http://export.arxiv.org/api/query?id_list=${encodeURIComponent(String(id ?? ''))}`)
      if (!res.ok) throw new Error(`arXiv HTTP ${res.status}`)
      const rows = parseFeed(await res.text())
      return rows.items?.[0] ?? { error: '未找到' }
    }
  }
)

function parseFeed(xml) {
  const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/gi)].map((m) => m[1])
  return {
    count: entries.length,
    items: entries.map((entry) => ({
      id: tag(entry, 'id'),
      title: tag(entry, 'title'),
      summary: tag(entry, 'summary').slice(0, 2000),
      published: tag(entry, 'published'),
      updated: tag(entry, 'updated'),
      authors: [...entry.matchAll(/<name>([\s\S]*?)<\/name>/gi)].map((m) => m[1].trim()),
      pdf: (entry.match(/<link[^>]+title="pdf"[^>]+href="([^"]+)"/i) ?? [])[1],
      categories: [...entry.matchAll(/<category[^>]+term="([^"]+)"/gi)].map((m) => m[1])
    }))
  }
}
