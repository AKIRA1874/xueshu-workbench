import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { register } from './helpers/ts-loader.mjs'
register()
const {default:InstructionQueue}=await import('../src/renderer/src/InstructionQueue.tsx')
test('E-01 runtime removed status is shown as a human-readable withdrawal and queue policy matches persisted recovery',()=>{
  const html=renderToStaticMarkup(React.createElement(InstructionQueue,{snapshot:{queued:0,preview:'',items:[{id:'q',kind:'steer',text:'not to run',at:1,status:'removed'}]},pending:false,onWithdraw(){},onClear(){}}))
  assert.match(html,/已撤回|已移除/)
  assert.doesNotMatch(html,/>removed</)
  assert.match(html,/保留|恢复/)
  assert.doesNotMatch(html,/重启或重建会清空/)
})
