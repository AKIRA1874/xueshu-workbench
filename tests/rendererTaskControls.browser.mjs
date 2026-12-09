import { createServer } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
const root = fileURLToPath(new URL('../', import.meta.url))
const server = await createServer({
  root, configFile: false, plugins: [react()],
  server: { host: '127.0.0.1', port: 5198, strictPort: true, watch: { ignored: ['**/.task-sensitivity-*/**', '**/.v11-sensitivity-*/**', '**/out/**', '**/dist/**'] } },
  appType: 'custom'
})
server.middlewares.use(async (req, res, next) => {
  if (req.url !== '/') return next()
  const html = await server.transformIndexHtml('/', '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Renderer task controls fixture</title></head><body><div id="root"></div><script type="module" src="/tests/rendererTaskControls.fixture.tsx"></script></body></html>')
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.end(html)
})
await server.listen()
console.log('Isolated renderer fixture: http://127.0.0.1:5198')
