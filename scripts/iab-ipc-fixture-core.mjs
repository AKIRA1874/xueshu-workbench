// Independent test infrastructure only; production code must never import this module.
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
export const inside = (file, root) => {
  const rel = path.relative(path.resolve(root), path.resolve(file))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}
export async function fingerprint(file) {
  try {
    const stat = await fs.stat(file)
    return { exists: true, sha256: hash(await fs.readFile(file)), mtimeMs: stat.mtimeMs, size: stat.size }
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false }
    throw error
  }
}
export async function checkPointer(manifest) {
  const after = await fingerprint(manifest.formalPointer)
  if (JSON.stringify(after) !== JSON.stringify(manifest.pointerBefore)) throw new Error('Formal pointer hash/mtime changed')
  return after
}

const electronImport = /^import\s*\{\s*contextBridge,\s*ipcRenderer,\s*webUtils\s*\}\s*from\s*["']electron["'];?\s*/
export function preloadBody(source) {
  if (!electronImport.test(source)) throw new Error('Unsupported official preload import: fail closed')
  const body = source.replace(electronImport, '').replace(/^export\s*\{\s*\};?\s*$/gm, '')
  if (/^\s*(?:import|export)\s/m.test(body)) throw new Error('Unexpected preload module dependencies')
  return body
}
export function browserBridge(source, token) {
  return `(() => {
  'use strict';
  const token = ${JSON.stringify(token)};
  const prefix = '/' + token + '/';
  const listeners = new Map();
  const ipcRenderer = {
    invoke: async (channel, ...args) => {
      const response = await fetch(prefix + 'invoke', { method: 'POST', headers: {'Content-Type':'application/json','X-IAB-Token':token}, body: JSON.stringify({channel,args}) });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.error || 'IPC bridge failed');
      return result.value;
    },
    send(channel, ...args) { void this.invoke(channel, ...args).catch(error => console.error(error)); },
    on(channel, callback) { if (!listeners.has(channel)) listeners.set(channel, new Set()); listeners.get(channel).add(callback); },
    removeListener(channel, callback) { listeners.get(channel)?.delete(callback); }
  };
  const contextBridge = { exposeInMainWorld(name, api) { Object.defineProperty(window, name, {value:api}); } };
  const webUtils = {getPathForFile() { throw new Error('IAB file chooser unsupported; use the marked native-dialog fixture'); }};
  const events = new EventSource(prefix + 'events');
  events.onmessage = event => { const {channel,args} = JSON.parse(event.data); for (const callback of listeners.get(channel) || []) callback({}, ...args); };
  window.addEventListener('beforeunload', () => events.close());
  ${preloadBody(source)}
})();`
}

// Derive the channel surface from the built official preload, including task resource constants.
export function preloadChannels(source) {
  const body = preloadBody(source)
  return new Set([...body.matchAll(/["']([\w-]+:[\w:-]+)["']/g)].map(match => match[1]))
}
const blocked = /^(?:shell:|paths:migrate$|config:(?:openDataDir|test)$|data:|pi:(?:cliAuth|builtin:|faux$|compat$|codemodeTest$)|mcp:(?:import|reconnect|read|resources)|media:|providers:|chat:retryTool$|batch:run$|taskResources:(?:trust|loadSkill|expand|reload|enabled|revoke)$)/
export function validateCall(channel, args, channels, manifest) {
  if (!channels.has(channel)) throw new Error(`Not in official preload: ${channel}`)
  if (blocked.test(channel)) throw new Error(`Unavailable in isolated UI fixture: ${channel}`)
  if (!Array.isArray(args)) throw new Error('IPC args must be an array')
  const visit = value => {
    if (typeof value === 'string') {
      if (/^(?:[a-z]:[\\/]|\\\\|\/)/i.test(value) && !inside(value, manifest.dataRoot) && !inside(value, manifest.workspaceRoot)) throw new Error('Path outside isolated roots')
      if (/^(?:file|https?|wss?):\/\//i.test(value) && !value.startsWith(manifest.providerBase + '/')) throw new Error('External URL unavailable in fixture')
      if (/(^|[\\/])\.\.([\\/]|$)/.test(value)) throw new Error('Parent path unavailable in fixture')
    } else if (Array.isArray(value)) value.forEach(visit)
    else if (value && typeof value === 'object') Object.values(value).forEach(visit)
  }
  visit(args)
  if (channel === 'config:save') {
    const cfg = args[0] ?? {}
    if (cfg.network?.proxyUrl || cfg.runtime?.remoteMode || cfg.runtime?.remoteUrl || Object.values(cfg.mcpServers ?? {}).some(server => server.enabled !== false)) throw new Error('Remote configuration disabled')
    if ((cfg.providers ?? []).some(provider => provider.baseUrl !== manifest.providerBase + '/v1' || provider.id !== 'iab-fixture')) throw new Error('Only local fixture provider is available')
  }
}

export function fixtureConfig(workspaceRoot, providerBase) {
  const ref = {providerId:'iab-fixture',modelId:'fixture-chat'}
  return {
    version:3, providers:[{id:ref.providerId,name:'IAB 离线替身（非真实模型）',baseUrl:providerBase+'/v1',apiFormat:'openai',apiKey:'fixture-not-a-real-key',enabled:true,models:[{id:ref.modelId,label:'确定性界面测试 fixture',enabled:true,source:'manual',kind:'chat',contextWindow:32768,maxOutput:4096,vision:false,tools:true,reasoning:false}]}],
    activeModel:ref, defaults:{chat:{...ref,thinking:'off'},translate:{...ref,thinking:'off'},paper:{...ref,thinking:'off'},vision:{providerId:'',modelId:'',thinking:'off'}},
    llm:{baseUrl:providerBase+'/v1',apiKey:'fixture-not-a-real-key',model:ref.modelId,temperature:0,maxTokens:4096,contextWindow:32768,apiFormat:'openai'},
    permission:'ask',pricing:{currency:'CNY',inputPerMillion:0,outputPerMillion:0},workspace:{defaultRoot:workspaceRoot,roots:[workspaceRoot]},project:workspaceRoot,workspaceMigrated:true,
    translateConcurrency:2,translate:{target:'中文',style:'academic',exportFormat:'dual'},paper:{words:600,exportStyle:'gbt'},ui:{sidebarWidth:264,fontScale:1,theme:'dark'},
    runtime:{thinkingLevel:'off',cacheRetention:'none',transport:'sse',sampling:'{}',samplingByThinking:'{}',maxTurns:30,tokenBudget:2000000,steeringMode:'one-at-a-time',followUpMode:'one-at-a-time',telemetry:false,cacheWarming:false,headers:'',remoteMode:false,remoteUrl:'',remoteToken:''},media:{},video:{},mcpServers:Object.fromEntries(['crossref','arxiv','zotero','library','browser'].map(name=>[name,{enabled:false,type:'stdio',command:'disabled-by-isolated-fixture'}])),network:{proxyUrl:''}
  }
}

export async function readJsonBody(req) {
  const chunks = []; let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 2 * 1024 * 1024) throw new Error('Request too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export function fixtureText(messages) {
  const text = messages.map(message => typeof message.content === 'string' ? message.content : (message.content ?? []).filter(block=>block.type==='text').map(block=>block.text).join('\n')).join('\n')
  const marker = 'HOST_ACADEMIC_SUMMARY_CONTRACT_V1\n'
  const index = text.indexOf(marker)
  if (index >= 0) {
    const raw = text.slice(index + marker.length).split('\nEND_HOST_ACADEMIC_SUMMARY_CONTRACT')[0]
    return JSON.stringify({contract:JSON.parse(raw),narrative:[]})
  }
  if (/本节契约：目标|本次是续写：只需新增/.test(text)) {
    const block = [...text.matchAll(/【本段任务】只写第\s*(\d+)\/\d+\s*段：目标约\s*(\d+)\s*字/g)].at(-1)
    const target = Number(block?.[2] || text.match(/(?:本节契约：目标|本次是续写：只需新增约)\s*(\d+)\s*字/)?.[1] || 600)
    const topics = ['社区参与','空间维护','协商程序','居民经验','组织分工','信息公开','需求识别','资源配置','公共利益','日常观察','问题反馈','持续评估','实施条件','沟通机制','合作关系','制度安排','环境改善','场地使用','意见归纳','责任边界','研究方法','材料来源','论证范围','证据核实','行动计划','过程记录','阶段调整','服务可及','群体差异','长期治理']
    const clauses = topics.map((topic,i) => `${topic}需要结合具体场景加以讨论，研究者应说明相关材料的形成过程，并将${topics[(i+7)%topics.length]}作为分析中的独立线索，避免把有限的观察直接推广为普遍结论。`)
    const offset = block ? (Number(block[1])-1)*target : 0
    const body = clauses.join('').slice(offset,offset+Math.max(100,target)-1)+'。'
    return body.match(/.{1,200}(?:。|$)/gs)?.join('\n\n') || body
  }
  return null
}

// Deterministic OpenAI wire fixture, not a model-quality or billing test.
export async function providerReply(req, res, manifest, audit) {
  const body = await readJsonBody(req)
  audit({type:'provider-fixture-request', messages:body.messages, model:body.model})
  const messages = body.messages ?? []
  const lastUser = messages.findLast(message => message.role === 'user')
  const prompt = typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content ?? '')
  const latest = messages.at(-1)
  const write = prompt.includes('[fixture:write]') && latest?.role !== 'tool'
  if (prompt.includes('[fixture:error]')) { res.writeHead(503, {'Content-Type':'application/json'}); res.end(JSON.stringify({error:{message:'Deliberate local provider fixture failure',type:'fixture_error'}})); return }
  const text = fixtureText(messages) ?? (latest?.role === 'tool' ? '离线 fixture：已收到真实工具执行结果。本回答不代表真实模型质量。' : `离线 fixture 已应答：${prompt.slice(0,180)}。真实 main IPC 与隔离磁盘持久化正在运行；此内容来自替身 provider。`)
  const delayed = JSON.stringify(messages).includes('UI_DELAY_JOB')
  if (delayed) await new Promise(resolve => setTimeout(resolve,8000))
  const call = {id:'fixture-call-'+Date.now(),type:'function',function:{name:'write_file',arguments:JSON.stringify({path:path.join(manifest.workspaceRoot,'fixture-result.txt'),content:'IAB actual main IPC / real tool fixture output\n'})}}
  if (!body.stream) {
    res.writeHead(200, {'Content-Type':'application/json'})
    res.end(JSON.stringify({id:'fixture',object:'chat.completion',model:body.model,choices:[{index:0,message:write?{role:'assistant',content:null,tool_calls:[call]}:{role:'assistant',content:text},finish_reason:write?'tool_calls':'stop'}],usage:{prompt_tokens:120,completion_tokens:40,total_tokens:160}})); return
  }
  res.writeHead(200, {'Content-Type':'text/event-stream','Cache-Control':'no-cache'})
  const part = (delta, finish_reason=null, usage) => res.write('data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:Math.floor(Date.now()/1000),model:body.model,choices:[{index:0,delta,finish_reason}],...(usage?{usage}:{})})+'\n\n')
  part({role:'assistant',content:''})
  if (write) part({tool_calls:[{index:0,...call}]})
  else for (const piece of text.match(/.{1,16}/gs) ?? []) { if (res.destroyed) return; part({content:piece}); await new Promise(resolve => setTimeout(resolve, prompt.includes('[fixture:slow]') ? 250 : 10)) }
  part({},write?'tool_calls':'stop',{prompt_tokens:120,completion_tokens:40,total_tokens:160})
  res.end('data: [DONE]\n\n')
}
