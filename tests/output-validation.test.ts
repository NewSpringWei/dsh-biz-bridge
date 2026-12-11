/**
 * 结构化输出校验（output-validation.ts）—— 纯函数边界。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_OUTPUT_BYTES, validateStructuredOutput } from '../src/core/output-validation.ts'

test('合法对象：保留 thinking/reply/data', () => {
  const result = validateStructuredOutput('{"thinking":"t","reply":"ok","data":[1,2]}')
  assert.equal(result.ok, true)
  assert.deepEqual(result.value, { thinking: 't', reply: 'ok', data: [1, 2] })
  assert.deepEqual(result.errors, [])
})

test('thinking 与 data 可省略：缺省为空串与 null', () => {
  const result = validateStructuredOutput('{"reply":"ok"}')
  assert.equal(result.ok, true)
  assert.equal(result.value?.thinking, '')
  assert.equal(result.value?.data, null)
})

test('data 可为对象、数组、标量', () => {
  for (const data of ['{"a":1}', '[1,2]', '42', 'true', '"x"']) {
    const result = validateStructuredOutput('{"reply":"ok","data":' + data + '}')
    assert.equal(result.ok, true, data)
  }
})

test('空串：JSON 解析失败', () => {
  const result = validateStructuredOutput('')
  assert.equal(result.ok, false)
  assert.equal(result.errors[0]?.code, 'JSON_PARSE_ERROR')
})

test('缺右括号：解析失败并带行列', () => {
  const result = validateStructuredOutput('{"thinking":"x","reply":"y","data":{}')
  assert.equal(result.ok, false)
  assert.equal(result.errors[0]?.code, 'JSON_PARSE_ERROR')
  assert.equal(typeof result.errors[0]?.line, 'number')
  assert.equal(typeof result.errors[0]?.column, 'number')
})

test('裸换行：解析失败并给出位置', () => {
  const raw = ['{"thinking":"x","reply":"第一行', '第二行","data":null}'].join('\n')
  const result = validateStructuredOutput(raw)
  assert.equal(result.ok, false)
  assert.equal(result.errors[0]?.code, 'JSON_PARSE_ERROR')
  assert.equal(typeof result.errors[0]?.line, 'number')
})

test('多行语法错误：行号指向出错行', () => {
  const raw = ['{', '  "thinking": "x",', '  "reply": "y",', '  "data": {}', '  "extra": }'].join('\n')
  const result = validateStructuredOutput(raw)
  assert.equal(result.ok, false)
  assert.equal(result.errors[0]?.code, 'JSON_PARSE_ERROR')
  assert.ok((result.errors[0]?.line ?? 0) >= 4)
})

test('顶层数组/null/标量：NOT_OBJECT', () => {
  for (const raw of ['[]', 'null', '"x"', '42']) {
    const result = validateStructuredOutput(raw)
    assert.equal(result.ok, false, raw)
    assert.equal(result.errors[0]?.code, 'NOT_OBJECT', raw)
  }
})

test('缺 reply：MISSING_REPLY', () => {
  const result = validateStructuredOutput('{"thinking":"x"}')
  assert.equal(result.ok, false)
  assert.equal(result.errors[0]?.code, 'MISSING_REPLY')
  assert.equal(result.errors[0]?.path, 'reply')
})

test('reply 非字符串：WRONG_TYPE', () => {
  const result = validateStructuredOutput('{"reply":1}')
  assert.equal(result.ok, false)
  assert.equal(result.errors[0]?.code, 'WRONG_TYPE')
  assert.equal(result.errors[0]?.path, 'reply')
})

test('thinking 非字符串：WRONG_TYPE', () => {
  const result = validateStructuredOutput('{"thinking":false,"reply":"ok"}')
  assert.equal(result.ok, false)
  assert.equal(result.errors[0]?.code, 'WRONG_TYPE')
  assert.equal(result.errors[0]?.path, 'thinking')
})

test('额外顶层键：忽略并告警', () => {
  const result = validateStructuredOutput('{"reply":"ok","meta":{"a":1}}')
  assert.equal(result.ok, true)
  assert.match(result.warnings.join(' '), /meta/)
  assert.equal(result.value?.data, null)
})

test('超过 maxBytes：OUTPUT_TOO_LARGE', () => {
  const result = validateStructuredOutput('{"reply":"ok"}', { maxBytes: 5 })
  assert.equal(result.ok, false)
  assert.equal(result.errors[0]?.code, 'OUTPUT_TOO_LARGE')
})

test('默认上限为 1 MiB', () => {
  assert.equal(MAX_OUTPUT_BYTES, 1024 * 1024)
})

test('非字符串输入：NOT_OBJECT', () => {
  const result = validateStructuredOutput(undefined as unknown as string)
  assert.equal(result.ok, false)
  assert.equal(result.errors[0]?.code, 'NOT_OBJECT')
})

test('解析错误消息不包含原文片段', () => {
  const secret = 'TOP-SECRET-VALUE'
  const result = validateStructuredOutput('{"reply":' + secret + '}')
  assert.equal(result.ok, false)
  assert.equal(result.errors[0]?.code, 'JSON_PARSE_ERROR')
  assert.equal(result.errors[0]?.message.includes(secret), false)
})
