import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyModelKind } from '../src/shared/modelCatalog.ts'

test('商汤图片模型识别为生图', () => {
  assert.equal(classifyModelKind('sensenova-u1.5-lite'), 'image')
  assert.equal(classifyModelKind('sensenova-u1.6-lite'), 'image')
})

test('常见生图模型名识别为生图', () => {
  assert.equal(classifyModelKind('doubao-seedream-4-5-251128'), 'image')
  assert.equal(classifyModelKind('black-forest-labs/FLUX.1-dev'), 'image')
  assert.equal(classifyModelKind('gpt-image-1'), 'image')
})

test('视频模型识别为视频，优先于生图', () => {
  assert.equal(classifyModelKind('doubao-seedance-1-0-pro-250528'), 'video')
  assert.equal(classifyModelKind('kling-v2-1'), 'video')
  // 历史 bug：含 video 的名字被 NON_CHAT_RE 判成生图
  assert.equal(classifyModelKind('agnes-video-2.5-flash'), 'video')
  assert.equal(classifyModelKind('video-gen-1'), 'video')
  assert.equal(classifyModelKind('some-video'), 'video')
})

test('对话模型不会被误判', () => {
  for (const id of ['dots3-note-prev', 'deepseek-chat', 'glm-5.3', 'kimi-k3', 'sensenova-6.8-flash']) {
    assert.equal(classifyModelKind(id), 'chat', id)
  }
})
