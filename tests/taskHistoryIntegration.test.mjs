import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installFakeModel, seenText, FAKE_MODEL } from './helpers/fakeModel.mjs'
const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'heimao-task-history-'))
process.env.XUESHU_DATA_ROOT=path.join(tmp,'data');process.env.XUESHU_DATA_DIR=path.join(tmp,'data')
const fake=await installFakeModel()
const {DEFAULT_CONFIG}=await import('../src/main/config.ts')
const {ChatSession}=await import('../src/engine/session.ts')
const zero={input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}
const answer=(text,timestamp)=>({role:'assistant',content:[{type:'text',text}],timestamp,api:FAKE_MODEL.api,provider:FAKE_MODEL.provider,model:FAKE_MODEL.id,usage:zero,stopReason:'stop'})
const history=[{role:'user',content:'FIRST-QUESTION',timestamp:1},answer('FIRST-ANSWER',2),
  {role:'user',content:'SECOND-QUESTION',timestamp:3},
  {...answer('',4),content:[{type:'toolCall',id:'later-tool',name:'list_dir',arguments:{path:tmp}}]},
  {role:'toolResult',toolCallId:'later-tool',toolName:'list_dir',content:[{type:'text',text:'LATER-TOOL-RESULT'}],timestamp:5},
  answer('SECOND-ANSWER',6),{role:'user',content:'THIRD-QUESTION',timestamp:7},answer('THIRD-ANSWER',8)]
function session(){return new ChatSession({...DEFAULT_CONFIG,permission:'full',runtime:{...DEFAULT_CONFIG.runtime,telemetry:false}},
  {onDelta(){},onToolStart(){},onToolEnd(){},onDone(){},onConfirm:async()=>true},()=>{},structuredClone(history),[tmp],'history-test-'+Math.random())}

test('A-02 rewinding to first historical user removes all subsequent tool/results before the next real SDK request',async()=>{
  const s=session();assert.equal(s.rewindToUserCount(0),history.length)
  fake.requests=[];fake.queue=[{text:'retried first'}]
  await s.prompt('FIRST-QUESTION-RETRIED')
  const seen=seenText(fake.requests[0])
  assert.match(seen,/FIRST-QUESTION-RETRIED/)
  assert.doesNotMatch(seen,/FIRST-ANSWER|SECOND-QUESTION|SECOND-ANSWER|THIRD-QUESTION|THIRD-ANSWER|LATER-TOOL-RESULT|later-tool/)
})

test('A-02 middle rewind keeps complete prior turn, never retains a later tool result',async()=>{
  const s=session();s.rewindToUserCount(1)
  assert.equal(s.messages.filter(m=>m.role!=='system').length,2)
  assert.equal(s.messages.find(m=>m.role==='user').content,'FIRST-QUESTION')
  fake.requests=[];fake.queue=[{text:'retried middle'}]
  await s.prompt('SECOND-QUESTION-RETRIED')
  const seen=seenText(fake.requests[0])
  assert.match(seen,/FIRST-QUESTION/);assert.match(seen,/FIRST-ANSWER/)
  assert.doesNotMatch(seen,/SECOND-ANSWER|THIRD-QUESTION|THIRD-ANSWER|LATER-TOOL-RESULT|later-tool/)
})

test('A-02 last-turn rewind removes the entire tool round, not just the terminal assistant message',()=>{
  const s=session()
  s.rewindToUserCount(2)
  assert.equal(s.rewindLastTurn(),true)
  assert.equal(s.messages.filter(m=>m.role!=='system').length,2)
  assert.deepEqual(s.messages.filter(m=>m.role!=='system').map(m=>m.role),['user','assistant'])
})
