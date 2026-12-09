import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installFakeModel, until, seenText } from './helpers/fakeModel.mjs'
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'heimao-task-runtime-'))
process.env.XUESHU_DATA_ROOT = path.join(tmp, 'data')
process.env.XUESHU_DATA_DIR = path.join(tmp, 'data')
const workspace = path.join(tmp, 'workspace'); await fs.mkdir(workspace)
const fake = await installFakeModel()
const { DEFAULT_CONFIG } = await import('../src/main/config.ts')
const { ChatSession } = await import('../src/engine/session.ts')
const { getTask } = await import('../src/main/taskRuns.ts')
const { budgetTokens } = await import('../src/pi/taskBudget.ts')
const cfg = { ...DEFAULT_CONFIG, permission:'full', workspace:{defaultRoot:workspace,roots:[workspace]}, runtime:{...DEFAULT_CONFIG.runtime,telemetry:false, tokenBudget:320,maxTurns:20} }
function open(id, config=cfg, history=[], tools=[]) {
  const done=[]
  const session = new ChatSession(config,{onDelta(){},onToolStart(){},onToolEnd(){},onDone(info){done.push(info)},onConfirm:async()=>true},()=>{},history,[workspace],id,tools)
  return { session, done }
}
const listing = () => ({toolCalls:[{name:'list_dir',args:{path:workspace}}]})

test('A-01 real request settlement stops a long tool task at its own budget and resets for a new prompt', async()=>{
  fake.requests=[]; fake.queue=[listing(),listing(),{text:'MUST-NOT-REQUEST'}]
  const {session,done}=open('budget-long')
  await session.prompt('perform many directory reads')
  assert.equal(fake.requests.length,2,'no third model request after 320 tokens')
  assert.equal(session.currentRun.status,'paused')
  assert.equal(session.captureRuntimeState().budget.requests,2)
  assert.equal(budgetTokens(session.captureRuntimeState().budget),320)
  assert.match(done.at(-1).error,/预算/)
  fake.queue=[{text:'new task accepted'}]
  await session.prompt('a completely new task')
  assert.equal(fake.requests.length,3,'previous task consumption cannot block a new task')
  assert.equal(session.currentRun.status,'done')
  assert.equal(session.captureRuntimeState().budget.requests,1)
  assert.equal(done.at(-1).usage.input,120)
})

test('A-01 input/output/cache read/cache write all count; zero provider usage is an explicit estimate', async()=>{
  fake.requests=[]; fake.queue=[{...listing(),usage:{input:100,output:40,cacheRead:80,cacheWrite:80}}]
  const cached=open('budget-cache',{...cfg,runtime:{...cfg.runtime,tokenBudget:250}})
  await cached.session.prompt('count cache too')
  assert.equal(fake.requests.length,1)
  assert.equal(budgetTokens(cached.session.captureRuntimeState().budget),300)
  assert.equal(cached.session.currentRun.status,'paused')
  fake.queue=[{text:'estimated answer',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0}}]
  const estimated=open('budget-estimate')
  await estimated.session.prompt('request with unavailable provider usage')
  const budget=estimated.session.captureRuntimeState().budget
  assert.ok(budget.estimatedTokens>0)
  assert.equal(budget.input+budget.output+budget.cacheRead+budget.cacheWrite,0,'estimates do not fabricate provider billing')
})

test('A-01 task budget survives store recovery and a denied continuation sends no paid request', async()=>{
  fake.requests=[]; fake.queue=[listing(),listing()]
  const first=open('budget-restart')
  await first.session.prompt('persist the exhausted task')
  const runId=first.session.currentRun.id
  await until(async()=> (await getTask(runId))?.status==='paused',{label:'budget persisted'})
  const second=open('budget-restart',cfg,structuredClone(first.session.messages))
  await second.session.restoreTaskRun()
  assert.equal(second.session.currentRun.id,runId)
  assert.equal(budgetTokens(second.session.captureRuntimeState().budget),320)
  const requests=fake.requests.length
  await second.session.continueRun()
  assert.equal(fake.requests.length,requests)
})

test('E-01 actual SDK queue identities distinguish duplicate instructions, withdraw one and consume each once',async()=>{
  let release,entered=false
  const gate=new Promise((resolve)=>{release=resolve})
  const slow={name:'read_gate',label:'read gate',description:'isolated read-only gate',replay:'safe',parameters:{type:'object',properties:{},required:[]},execute:async()=>{entered=true;await gate;return{content:[{type:'text',text:'gate complete'}]}}}
  fake.requests=[];fake.queue=[{toolCalls:[{name:'read_gate',args:{}}]},{text:'steered answer'},{text:'follow-up answer'},{text:'extra answer'}]
  const {session}=open('queue-real',{...cfg,runtime:{...cfg.runtime,tokenBudget:10000}},[],[slow])
  const running=session.prompt('start gated task')
  await until(()=>entered,{label:'controlled tool entered'})
  session.steer('duplicate instruction');session.steer('duplicate instruction');session.followUp('after current turn')
  const snapshot=session.queueStatus()
  assert.equal(snapshot.items.length,3)
  assert.equal(new Set(snapshot.items.map((i)=>i.id)).size,3)
  const removed=snapshot.items[1].id
  assert.equal(session.removeQueued(removed),true)
  assert.equal(session.removeQueued(removed),false)
  release();await running
  const final=session.queueStatus()
  assert.equal(final.queued,0)
  assert.equal(final.items.find((i)=>i.id===removed).status,'removed')
  assert.equal(final.items.filter((i)=>i.status==='consumed').length,2)
  const userQueue=session.messages.filter((m)=>m.role==='user'&&m.queueId)
  assert.equal(userQueue.length,2)
  assert.equal(new Set(userQueue.map((m)=>m.queueId)).size,2)
  assert.ok(!userQueue.some((m)=>m.queueId===removed))
  assert.ok(fake.requests.some((r)=>seenText(r).includes('after current turn')))
  const restored=open('queue-restored',cfg,structuredClone(session.messages))
  const state=session.captureRuntimeState();restored.session.adoptRuntimeState(state);restored.session.adoptRuntimeState(state)
  assert.equal(restored.session.queueStatus().queued,0)
  assert.equal(restored.session.queueStatus().items.length,3)
})
