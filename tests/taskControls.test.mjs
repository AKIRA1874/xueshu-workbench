import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'
import vm from 'node:vm'
import { register } from './helpers/ts-loader.mjs'
register()
const controls = await import('../src/renderer/src/taskControls.ts')

test('A-04 running attachments and references are rejected before either queue API is called', async()=>{
  let sent=0
  const api={steer:async()=>{sent++;return{ok:true}},followUp:async()=>{sent++;return{ok:true}},queueStatus:async()=>({queued:0,preview:'',items:[]})}
  await assert.rejects(controls.appendRunningInstruction(api,'steer','keep input',['attachment.png'],false),/附件|引用/)
  await assert.rejects(controls.appendRunningInstruction(api,'follow','keep input',[],true),/附件|引用/)
  assert.equal(sent,0)
})

test('E-01 accepted instruction followed by queue refresh failure is marked accepted to prevent duplicate resend', async()=>{
  let sent=0
  const api={steer:async()=>{sent++;return{ok:true}},followUp:async()=>{throw Error('wrong mode')},queueStatus:async()=>{throw Error('refresh failed')}}
  await assert.rejects(controls.appendRunningInstruction(api,'steer','one instruction',[],false),(error)=>error.accepted===true&&/指令已接收/.test(error.message))
  assert.equal(sent,1)
})

test('A-02 failed history commit reports failure without mutating the caller UI prefix',async()=>{
  const prefix=[{id:'u-stable',role:'user',content:'kept'}], before=structuredClone(prefix)
  await assert.rejects(controls.commitHistoryRewind({rewindToUsers:async()=>({ok:false,error:'disk conflict'})},prefix,{id:'target',role:'user'}),/disk conflict/)
  assert.deepEqual(prefix,before)
})

test('A-04 actual App send callback observes mode change without another keystroke and suppresses double submission',async()=>{
  const source=await readFile(new URL('../src/renderer/src/App.tsx',import.meta.url),'utf8')
  const ast=ts.createSourceFile('App.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX)
  let binding
  const visit=(node)=>{if(ts.isVariableDeclaration(node)&&node.name.getText(ast)==='send'&&node.initializer?.getText(ast).startsWith('useCallback'))binding=node;ts.forEachChild(node,visit)}
  visit(ast);assert.ok(binding,'actual App send declaration exists')
  const script=ts.transpileModule(`function render(input,busy,queueMode,attachments,title,ensureSession,mentionRefs,snippets){const ${binding.getText(ast)};return send}`,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.None}}).outputText
  let memo,dependencies;const calls=[]
  let refreshResolve
  const refresh=new Promise((resolve)=>{refreshResolve=resolve})
  const state={submissionRef:{current:false},historyOperationRef:{current:false},usedRefs:()=>[],
    beginProjectionTurn(){assert.fail('running queue submission must not begin a new projection turn')},
    appendRunningInstruction:controls.appendRunningInstruction,window:{api:{steer:async(t)=>{calls.push(['steer',t]);return{ok:true}},followUp:async(t)=>{calls.push(['follow',t]);return{ok:true}},queueStatus:()=>refresh}},
    useCallback:(fn,deps)=>{if(!dependencies||deps.some((v,i)=>v!==dependencies[i])){memo=fn;dependencies=deps}return memo},
    setQueuePending(){},setQueueSnapshot(){},setQueued(){},setInput(){},setNotice(){}}
  vm.createContext(state);vm.runInContext(script,state)
  const attachments=[],refs=[],snippets=[],ensure=async()=> 'same-session'
  state.render('typed before switching',true,'steer',attachments,'task',ensure,refs,snippets)
  const send=state.render('typed before switching',true,'follow',attachments,'task',ensure,refs,snippets)
  const first=send(),second=send()
  refreshResolve({queued:1,preview:'typed before switching',items:[]})
  await Promise.all([first,second])
  assert.deepEqual(calls,[['follow','typed before switching']])
})
