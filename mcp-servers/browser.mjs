import { serve } from './common.mjs'

function strip(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim()
}

serve(
  'workbench-browser',
  '1.0.0',
  [
    {
      name: 'browser_fetch',
      description: '抓取一个 http(s) 网页并抽取纯文本，用于核对在线资料；不执行脚本。',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          maxChars: { type: 'number', default: 12000 }
        },
        required: ['url']
      }
    }
  ],
  {
    browser_fetch: async ({ url, maxChars = 12000 }) => {
      const target = new URL(String(url ?? ''))
      if (!/^https?:$/.test(target.protocol)) throw new Error('只支持 http/https')
      const res = await fetch(target, {
        headers: { 'user-agent': 'Mozilla/5.0 xueshu-workbench/0.9.7' },
        redirect: 'follow'
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const type = res.headers.get('content-type') ?? ''
      if (!/text\/html|text\/plain|application\/json/i.test(type)) throw new Error(`不支持的内容类型：${type}`)
      const raw = await res.text()
      const title = (raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i) ?? [])[1]
      const text = strip(raw).slice(0, Math.max(1000, Math.min(50000, Number(maxChars) || 12000)))
      return { url: target.toString(), title: title?.trim(), text }
    }
  }
)
