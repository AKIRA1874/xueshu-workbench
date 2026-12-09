import test from 'node:test'
import assert from 'node:assert/strict'

const { finishReasonOf } = await import('../src/shared/turn.ts')

test('结束原因：无错、没停、正常收尾 → stop', () => {
  assert.equal(finishReasonOf(undefined, false, 'stop'), 'stop')
  assert.equal(finishReasonOf(undefined, false, undefined), 'stop')
})

test('结束原因：token 上限 → length（三种后端写法都认）', () => {
  assert.equal(finishReasonOf(undefined, false, 'length'), 'length')
  assert.equal(finishReasonOf(undefined, false, 'max_tokens'), 'length')
  assert.equal(finishReasonOf(undefined, false, 'max_output_tokens'), 'length')
})

test('结束原因：用户按了停止 → abort', () => {
  assert.equal(finishReasonOf(undefined, true, 'stop'), 'abort')
})

test('结束原因：主动停止且后端明确取消，取消异常不作为真实错误', () => {
  assert.equal(finishReasonOf('Request was aborted', true, 'aborted'), 'abort')
  assert.equal(finishReasonOf('请求已中止', true, 'aborted'), 'abort')
  assert.equal(finishReasonOf(undefined, true, 'aborted'), 'abort')
})

test('结束原因：缺少任一取消信号，真实错误仍优先', () => {
  assert.equal(finishReasonOf('Request was aborted', false, 'aborted'), 'error')
  assert.equal(finishReasonOf('Request was aborted', true, 'error'), 'error')
  assert.equal(finishReasonOf('网络断开', true, 'stop'), 'error')
  assert.equal(finishReasonOf('网络断开', true, undefined), 'error')
})

test('结束原因：报错优先于停止与上限 → error', () => {
  assert.equal(finishReasonOf('网络断开', true, 'max_tokens'), 'error')
})
