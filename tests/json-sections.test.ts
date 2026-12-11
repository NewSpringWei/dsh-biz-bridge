import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createJsonSectionParser,
  decodeJsonString,
  extractStringField,
} from '../capabilities/form-mate/sdk/src/capability/json-sections.js'

const SECTIONS = [
  { key: 'thinking', token: '【思考】', display: 'stream' },
  { key: 'reply', token: '【回复】', display: 'stream' },
  { key: 'payload', token: '【数据】', display: 'hidden' },
]

test('json-sections: streams thinking and reply incrementally', () => {
  const pieces = { thinking: [], reply: [] }
  const parser = createJsonSectionParser(SECTIONS, {
    onThinking: (piece) => pieces.thinking.push(piece),
    onReply: (piece) => pieces.reply.push(piece),
  })
  const text = JSON.stringify({ thinking: '先看快照', reply: '已补全两个字段', data: { fields: { a: '1' } } })
  for (const ch of text) parser.push(ch)
  const result = parser.finish()
  assert.ok(result)
  assert.equal(result.thinking, '先看快照')
  assert.equal(result.reply, '已补全两个字段')
  assert.equal(result.payload, '{"fields":{"a":"1"}}')
  assert.deepEqual(pieces.thinking.join(''), '先看快照')
  assert.deepEqual(pieces.reply.join(''), '已补全两个字段')
})

test('json-sections: decodes escapes and unicode in stream', () => {
  const parser = createJsonSectionParser(SECTIONS, {})
  const text = '{"thinking":"a\\nb","reply":"他说\\"好\\"\\u4f60\\u597d"}'
  for (const ch of text) parser.push(ch)
  const result = parser.finish()
  assert.ok(result)
  assert.equal(result.thinking, 'a\nb')
  assert.match(result.reply, /他说"好"你好/)
})

test('json-sections: data may be an array', () => {
  const parser = createJsonSectionParser(SECTIONS, {})
  const text = JSON.stringify({ thinking: '', reply: 'ok', data: [1, 2, 3] })
  for (const ch of text) parser.push(ch)
  const result = parser.finish()
  assert.equal(result.payload, '[1,2,3]')
})

test('json-sections: invalid JSON returns null for legacy fallback', () => {
  const parser = createJsonSectionParser(SECTIONS, {})
  parser.push('{"reply":"坏')
  assert.equal(parser.finish(), null)
})

test('json-sections: done result can be parsed independently', () => {
  assert.equal(decodeJsonString('a\\nb'), 'a\nb')
  assert.deepEqual(extractStringField('{"reply":"x"}', 'reply'), { text: 'x', closed: true })
})
