import readline from 'node:readline'

/**
 * 极简 MCP stdio server 骨架：一行一个 JSON-RPC。
 * 五个预置 server 共用，避免把协议细节复制五份。
 */
export function serve(name, version, tools, handlers) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
  const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } })

  rl.on('line', async (line) => {
    const text = line.trim()
    if (!text) return
    let msg
    try {
      msg = JSON.parse(text)
    } catch {
      return
    }
    const { id, method, params } = msg
    if (method === 'initialize') {
      reply(id, {
        protocolVersion: params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name, version }
      })
      return
    }
    if (method === 'notifications/initialized') return
    if (method === 'ping') {
      reply(id, {})
      return
    }
    if (method === 'tools/list') {
      reply(id, { tools })
      return
    }
    if (method === 'tools/call') {
      const toolName = params?.name
      const fn = handlers[toolName]
      if (!fn) {
        fail(id, -32601, `unknown tool: ${toolName}`)
        return
      }
      try {
        const result = await fn(params?.arguments ?? {})
        reply(id, {
          content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }]
        })
      } catch (err) {
        reply(id, {
          content: [{ type: 'text', text: `工具执行失败：${String(err?.message ?? err)}` }],
          isError: true
        })
      }
      return
    }
    if (id != null) fail(id, -32601, `unknown method: ${method}`)
  })
}
