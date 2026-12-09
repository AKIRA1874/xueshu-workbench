import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { browserBridge, preloadChannels, validateCall, fixtureConfig, fixtureText, fingerprint, checkPointer } from '../scripts/iab-ipc-fixture-core.mjs'

const preload=await fs.readFile(new URL('../out/preload/index.mjs',import.meta.url),'utf8')
const channels=preloadChannels(preload)
const root=await fs.mkdtemp(path.join(os.tmpdir(),'heimao-iab-core-test-'))
const manifest={dataRoot:path.join(root,'data'),workspaceRoot:path.join(root,'workspace'),providerBase:'http://127.0.0.1:12345/secret/provider'}
test.after(()=>fs.rm(root,{recursive:true,force:true}))

test('built official preload exposes actual API, forwards invocations and main events',async()=>{
  const calls=[],subscriptions=[]
  let eventSource
  const window={addEventListener(){}}
  const state={window,console,Map,Set,JSON,Object,Error,EventSource:class{constructor(url){this.url=url;eventSource=this}close(){}},fetch:async(url,request)=>{calls.push({url,...JSON.parse(request.body)});return{ok:true,json:async()=>({ok:true,value:{id:'real-handler-result'}})}}}
  vm.runInNewContext(browserBridge(preload,'test-token'),state)
  assert.equal((await window.api.appInfo()).id,'real-handler-result')
  assert.equal(calls[0].channel,'app:info')
  assert.equal(calls[0].url,'/test-token/invoke')
  const unsubscribe=window.api.onDocumentJob(value=>subscriptions.push(value))
  eventSource.onmessage({data:JSON.stringify({channel:'documentJobs:changed',args:[{status:'running'}]})})
  assert.equal(subscriptions[0].status,'running')
  unsubscribe()
  eventSource.onmessage({data:JSON.stringify({channel:'documentJobs:changed',args:[{status:'done'}]})})
  assert.equal(subscriptions.length,1)
  assert.equal(eventSource.url,'/test-token/events')
})

test('surface derives from built preload; unknown and unsafe IPC fail closed',()=>{
  assert.ok(channels.has('sessions:migrate-pi'))
  for(const [channel,args] of [['arbitrary:rpc',[]],['shell:openPath',[manifest.workspaceRoot]],['paths:migrate',[manifest.dataRoot]],['pi:cliAuth',[]],['sessions:new',[{workspaceDir:'D:\\real-data'}]],['config:save',[{providers:[{id:'evil',baseUrl:'https://example.com'}]}]],['config:save',[{mcpServers:{evil:{enabled:true}}}]]])assert.throws(()=>validateCall(channel,args,channels,manifest))
  assert.doesNotThrow(()=>validateCall('sessions:new',[{workspaceDir:manifest.workspaceRoot}],channels,manifest))
  assert.doesNotThrow(()=>validateCall('config:save',[fixtureConfig(manifest.workspaceRoot,manifest.providerBase)],channels,manifest))
})

test('preload conversion refuses unexpected dependencies',()=>{
  assert.throws(()=>browserBridge('import x from "electron";','token'))
  assert.throws(()=>browserBridge(preload+'\nimport x from "unsafe";','token'))
})

test('academic summary returns exact host contract and fixed prose has requested size',()=>{
  const contract={version:1,sources:[{entryId:'actual-id'}],uncertainOperations:[],limitations:'keep exact'}
  const result=JSON.parse(fixtureText([{role:'user',content:'HOST_ACADEMIC_SUMMARY_CONTRACT_V1\n'+JSON.stringify(contract)+'\nEND_HOST_ACADEMIC_SUMMARY_CONTRACT'}]))
  assert.deepEqual(result,{contract,narrative:[]})
  const blocks=JSON.parse(fixtureText([{role:'user',content:[{type:'text',text:'HOST_ACADEMIC_SUMMARY_CONTRACT_V1\n'+JSON.stringify(contract)+'\nEND_HOST_ACADEMIC_SUMMARY_CONTRACT'}]}]))
  assert.deepEqual(blocks,{contract,narrative:[]})
  const prose=fixtureText([{role:'user',content:'本节契约：目标 600 字，可接受区间 540–660'}])
  assert.ok(prose.replace(/\s/g,'').length>=540)
  assert.ok(prose.replace(/\s/g,'').length<=660)
  const block1=fixtureText([{role:'user',content:'本节契约：目标 600 字。 【本段任务】只写第 1/3 段：目标约 200 字，硬上限 224 字；'}])
  const block2=fixtureText([{role:'user',content:'本节契约：目标 600 字。 【本段任务】只写第 2/3 段：目标约 200 字，硬上限 224 字；'}])
  assert.equal(block1.replace(/\s/g,'').length,200)
  assert.equal(block2.replace(/\s/g,'').length,200)
  assert.notEqual(block1,block2)
})

test('pointer checker detects contents and mtime changes, including absence',async()=>{
  const formalPointer=path.join(root,'pointer.txt')
  let pointerBefore=await fingerprint(formalPointer)
  await checkPointer({formalPointer,pointerBefore})
  await fs.writeFile(formalPointer,'private target (never emitted)')
  await assert.rejects(checkPointer({formalPointer,pointerBefore}))
  pointerBefore=await fingerprint(formalPointer)
  await checkPointer({formalPointer,pointerBefore})
  await fs.utimes(formalPointer,new Date(),new Date(pointerBefore.mtimeMs+3000))
  await assert.rejects(checkPointer({formalPointer,pointerBefore}))
})

if (process.env.IAB_FIXTURE_READY) test('live isolated host authenticates requests and reports actual runtime paths',async()=>{
  const ready=JSON.parse(await fs.readFile(process.env.IAB_FIXTURE_READY,'utf8'))
  const prepared=JSON.parse(await fs.readFile(ready.manifestPath,'utf8'))
  assert.ok(ready.url.startsWith('http://127.0.0.1:'))
  const base=new URL(ready.url)
  const invoke=async(channel,args=[],headers={})=>fetch(new URL('invoke',base),{method:'POST',headers:{'Content-Type':'application/json','X-IAB-Token':ready.token,...headers},body:JSON.stringify({channel,args})})
  assert.equal((await fetch(new URL('/',base))).status,404)
  assert.equal((await invoke('app:info',[],{'X-IAB-Token':'incorrect'})).status,403)
  assert.equal((await invoke('app:info',[],{Origin:'http://malicious.invalid'})).status,403)
  assert.equal((await invoke('arbitrary:rpc')).status,400)
  assert.equal((await invoke('shell:openPath',[ready.workspaceRoot])).status,400)
  const response=await invoke('app:info')
  assert.equal(response.status,200)
  const {value}=await response.json()
  assert.equal(value.dataDir,ready.dataRoot)
  assert.equal(value.installRoot,prepared.root)
  assert.ok(value.configPath.startsWith(ready.dataRoot+path.sep))
  const page=await fetch(base).then(response=>response.text())
  assert.ok(page.includes('/'+ready.token+'/preload.js'))
  assert.ok(page.includes('<div id="root"></div>'))
  await checkPointer(prepared)
  const seed=JSON.parse(await fs.readFile(path.join(ready.runRoot,'seed-evidence.json'),'utf8'))
  assert.equal(seed.initialSessionId,ready.initialSessionId)
  assert.ok(seed.tree)
})
