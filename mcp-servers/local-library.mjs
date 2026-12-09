import { promises as fs } from 'node:fs'
import path from 'node:path'
import { serve } from './common.mjs'

const ROOT = path.resolve(process.env.LOCAL_LIBRARY_DIR || process.argv[2] || process.cwd())
const MAX_FILE = 2_000_000
const TEXT = new Set(['.md', '.txt', '.tex', '.bib', '.csv', '.json', '.html', '.htm', '.rst'])

async function* walk(dir) {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) yield* walk(full)
    else if (TEXT.has(path.extname(entry.name).toLowerCase())) yield full
  }
}

serve(
  'workbench-library',
  '1.0.0',
  [
    {
      name: 'library_search',
      description: '在本地文献目录里全文检索 md/txt/tex/bib 等文本，返回文件、行号和片段。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          limit: { type: 'number', default: 20 },
          glob: { type: 'string', description: '可选扩展名过滤，如 .md' }
        },
        required: ['query']
      }
    },
    {
      name: 'library_read',
      description: '读取本地文献目录内的文本文件，最多 200KB。',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
    },
    {
      name: 'library_list',
      description: '列出本地文献目录结构。',
      inputSchema: { type: 'object', properties: { dir: { type: 'string', default: '.' } } }
    }
  ],
  {
    library_search: async ({ query, limit = 20, glob }) => {
      const q = String(query ?? '').toLowerCase()
      if (!q) return { count: 0, hits: [] }
      const max = Math.max(1, Math.min(100, Number(limit) || 20))
      const hits = []
      outer: for await (const file of walk(ROOT)) {
        if (glob && path.extname(file).toLowerCase() !== String(glob).toLowerCase()) continue
        const stat = await fs.stat(file)
        if (stat.size > MAX_FILE) continue
        const text = await fs.readFile(file, 'utf-8')
        const lines = text.split(/\r?\n/)
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].toLowerCase().includes(q)) {
            hits.push({
              path: path.relative(ROOT, file),
              line: i + 1,
              text: lines[i].trim().slice(0, 500)
            })
            if (hits.length >= max) break outer
          }
        }
      }
      return { root: ROOT, count: hits.length, hits }
    },
    library_read: async ({ path: rel }) => {
      const full = path.resolve(ROOT, String(rel ?? ''))
      if (!full.startsWith(ROOT)) throw new Error('路径越界')
      const stat = await fs.stat(full)
      if (stat.size > 200_000) throw new Error('文件超过 200KB')
      return await fs.readFile(full, 'utf-8')
    },
    library_list: async ({ dir = '.' }) => {
      const full = path.resolve(ROOT, String(dir ?? '.'))
      if (!full.startsWith(ROOT)) throw new Error('路径越界')
      const entries = await fs.readdir(full, { withFileTypes: true })
      return entries.map((entry) => ({ name: entry.name, dir: entry.isDirectory() }))
    }
  }
)
