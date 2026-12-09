import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {register} from './helpers/ts-loader.mjs'
register()
const {TaskConsoleView}=await import('../src/renderer/src/TaskConsole.tsx')
const text=n=>n==null||typeof n==='boolean'?'':Array.isArray(n)?n.map(text).join(''):React.isValidElement(n)?text(n.props.children):String(n)
function nodes(n,predicate){if(Array.isArray(n))return n.flatMap(v=>nodes(v,predicate));if(!React.isValidElement(n))return[];return[...(predicate(n)?[n]:[]),...nodes(n.props.children,predicate)]}
function props(run,over={}){return{runs:[run],items:[],docs:[],selected:run.id,events:[],loading:false,error:'',activeSessionId:run.sessionId,onSelect(){},onRefresh(){},onCancel(){},onOpenPath(){},onOpenRun(){},...over}}
const run={id:'same-run',sessionId:'same-session',title:'original task',prompt:'ORIGINAL-OBJECTIVE',status:'paused',steps:[],updatedAt:1}
test('E-02 task detail resumes the selected original run and exposes effective model, objective, approval and failure',()=>{
  const calls=[]
  const tree=TaskConsoleView(props({...run,error:'FAILED-REASON'},{activeModelLabel:'provider/model-authoritative',pendingApproval:'WRITE-APPROVAL',pendingApprovalTaskRunId:run.id,onResumeRun:r=>calls.push(r)}))
  const buttons=nodes(tree,n=>n.type==='button'&&text(n)==='继续任务')
  assert.equal(buttons.length,1)
  buttons[0].props.onClick()
  assert.equal(calls[0].id,run.id);assert.equal(calls[0].sessionId,run.sessionId)
  const html=renderToStaticMarkup(tree)
  assert.match(html,/provider\/model-authoritative/);assert.match(html,/ORIGINAL-OBJECTIVE/)
  assert.match(html,/WRITE-APPROVAL/);assert.match(html,/FAILED-REASON/)
})
test('E-02 pending approval stays visible only for its selected task in the active session',()=>{
  const approval={pendingApproval:'OWNED-APPROVAL',pendingApprovalTaskRunId:run.id}
  const html=over=>renderToStaticMarkup(TaskConsoleView(props(run,{...approval,...over})))
  assert.match(html({}),/role="status">OWNED-APPROVAL/)
  for(const over of [
    {pendingApprovalTaskRunId:undefined},
    {pendingApprovalTaskRunId:'another-run-in-the-same-session'},
    {activeSessionId:'another-session'},
    {activeSessionId:undefined},
    {runs:[{...run,documentJob:{kind:'paper'}}]}
  ])assert.doesNotMatch(html(over),/OWNED-APPROVAL/)
})
test('task detail excludes approval events from another run even when event loading still holds its old result',()=>{
  const events=[
    {id:'current',runId:'new-run',type:'approval',at:1,data:{tool:'CURRENT-RUN-SECRET-APPROVAL',ok:false}},
    {id:'selected',runId:run.id,type:'approval',at:1,data:{tool:'SELECTED-RUN-APPROVAL',ok:true}}
  ]
  const html=renderToStaticMarkup(TaskConsoleView(props(run,{events,pendingApproval:'CURRENT-PENDING',pendingApprovalTaskRunId:'new-run'})))
  assert.match(html,/SELECTED-RUN-APPROVAL/)
  assert.doesNotMatch(html,/CURRENT-RUN-SECRET-APPROVAL|CURRENT-PENDING/)
})

test('E-02 pause is only offered for the actual active running chat, never a background document or another session',()=>{
  const paused=[]
  const active=TaskConsoleView(props({...run,status:'running'},{onPauseRun:r=>paused.push(r)}))
  const pause=nodes(active,n=>n.type==='button'&&text(n)==='暂停任务')
  assert.equal(pause.length,1);pause[0].props.onClick();assert.equal(paused[0].id,run.id)
  for(const [target,activeSessionId] of [[{...run,status:'running'},'different-session'],[{...run,status:'running',documentJob:{kind:'paper'}},run.sessionId],[{...run,status:'done'},run.sessionId]]){
    const tree=TaskConsoleView(props(target,{activeSessionId,onPauseRun(){},onResumeRun(){}}))
    assert.equal(nodes(tree,n=>n.type==='button'&&['暂停任务','继续任务'].includes(text(n))).length,0)
  }
})
