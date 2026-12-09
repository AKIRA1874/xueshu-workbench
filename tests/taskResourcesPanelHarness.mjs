// Optional offline GUI harness: node --experimental-strip-types tests/taskResourcesPanelHarness.mjs
// Starts only the isolated resource service and this panel. Never imports application config/runtime.
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import react from '@vitejs/plugin-react'
import { createTaskResources } from '../src/main/taskResources.ts'
import { registerTaskResourceIpc } from '../src/main/taskResourceIpc.ts'

const project = fileURLToPath(new URL('..', import.meta.url))
const base = await fs.mkdtemp(path.join(os.tmpdir(), 'task-resources-gui-'))
const put = async (relative, text) => {
  const target = path.join(base, relative)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, text)
}
await put('workspace/.agents/skills/review/SKILL.md', '---\nname: review\ndescription: Isolated GUI review skill\n---\nGUI_DEFERRED_BODY')
await put('user/prompts/summary.md', '---\nname: summary\ndescription: Isolated string template\n---\nSummary of {{topic}}')
await put('workspace/.agents/skills/bad/SKILL.md', 'Invalid frontmatter for visible diagnostics')
await put('workspace/.agents/extensions/sample/extension.json', JSON.stringify({ name: 'sample', version: '1.0.0', description: 'Never auto-trust this isolated extension', entry: 'index.mjs' }))
await put('workspace/.agents/extensions/sample/index.mjs', "throw new Error('UNAUTHORIZED_EXTENSION_MUST_NOT_EXECUTE')")
const resources = await createTaskResources({ workspaceRoots: [path.join(base, 'workspace')], userRoot: path.join(base, 'user'), internalRoot: path.join(base, 'internal'), confirmTrust: async () => false })
const handlers = new Map()
registerTaskResourceIpc({ ipc: { handle: (channel, handler) => handlers.set(channel, handler), removeHandler: (channel) => handlers.delete(channel) }, resources, authorizeSender: (event) => event.fixture === true })
const entry = `import React from 'react'; import {createRoot} from 'react-dom/client'; import {TaskResourcesPanel} from '/src/renderer/src/TaskResourcesPanel.tsx'; import {createTaskResourcesApi} from '/src/shared/taskResources.ts'; const api=createTaskResourcesApi(async(channel,payload)=>{const response=await fetch('/resource-api',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({channel,payload})}); return response.json()}); createRoot(document.getElementById('root')).render(React.createElement(TaskResourcesPanel,{api,onUsePrompt:(text)=>{document.getElementById('composer').textContent=text}}));`
const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Isolated task resources panel</title><script>window.addEventListener("error",event=>{const message=document.createElement("pre");message.setAttribute("role","alert");message.textContent=String(event.message||"Module loading error");document.body.appendChild(message)});</script></head><body><div id="root"></div><output id="composer" aria-label="任务输入框"></output><script type="module" src="/task-resource-test-entry.js"></script></body></html>'
const server = await createServer({
  configFile: false, envDir: false, root: project, publicDir: false, cacheDir: path.join(base, 'vite-cache'),
  server: { host: '127.0.0.1', port: 0, strictPort: true, fs: { allow: [project, base] }, watch: { ignored: ['**/data/**', '**/build/**', '**/out/**'] } },
  optimizeDeps: { noDiscovery: true, include: ['react', 'react-dom/client', 'react/jsx-runtime'] },
  plugins: [react(), {
    name: 'isolated-task-resource-panel',
    resolveId(id) { if (id === '/task-resource-test-entry.js') return '\0task-resource-test-entry.js' },
    load(id) { if (id === '\0task-resource-test-entry.js') return entry },
    configureServer(vite) {
      vite.middlewares.use(async (req, res, next) => {
        if (req.url === '/') {
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.end(await vite.transformIndexHtml('/', html)); return
        }
        if (req.url !== '/resource-api') { next(); return }
        const address = vite.httpServer.address()
        const origin = `http://127.0.0.1:${address.port}`
        if (req.method !== 'POST' || (req.headers.origin && req.headers.origin !== origin)) { res.statusCode = 403; res.end(); return }
        try {
          let body = ''
          for await (const chunk of req) { body += chunk; if (body.length > 1024 * 1024) throw new Error('Request too large') }
          const { channel, payload } = JSON.parse(body)
          const handler = handlers.get(channel)
          const reply = handler ? await handler({ fixture: true }, payload) : { ok: false, error: 'Unknown fixture channel' }
          res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.end(JSON.stringify(reply))
        } catch (error) { res.statusCode = 400; res.end(JSON.stringify({ ok: false, error: String(error) })) }
      })
    }
  }]
})
await server.listen()
console.log(`Isolated resource panel ready at http://127.0.0.1:${server.httpServer.address().port}/`)
let stopping = false
async function stop() { if (stopping) return; stopping = true; await server.close(); await fs.rm(base, { recursive: true, force: true }); process.exit(0) }
process.on('SIGINT', stop); process.on('SIGTERM', stop)
