/**
 * validate_structured_output 工具 handler（output-tool.ts）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OUTPUT_TOOL_DEFINITION, createOutputToolHandler } from '../src/core/output-tool.ts'
import { OutputValidationRegistry } from '../src/core/output-registry.ts'

function exec(sessionId?: string) {
  return sessionId === undefined ? {} : { agent: { session: { id: sessionId } } }
}

test('合法文本：返回 ok=true 并记录证据', async () => {
  const registry = new OutputValidationRegistry()
  registry.begin('s1', 't1')
  const handler = createOutputToolHandler(registry)
  const result = await handler({ content: '{"reply":"ok"}' }, exec('s1'))
  assert.equal(result.ok, true)
  assert.deepEqual(result.errors, [])
  const records = registry.records('s1')
  assert.equal(records.length, 1)
  assert.equal(records[0]?.ok, true)
})

test('非法文本：返回 errors 并记录失败证据', async () => {
  const registry = new OutputValidationRegistry()
  registry.begin('s1', 't1')
  const handler = createOutputToolHandler(registry)
  const result = await handler({ content: '{"reply":' }, exec('s1'))
  assert.equal(result.ok, false)
  assert.equal(result.errors[0]?.code, 'JSON_PARSE_ERROR')
  assert.equal(registry.records('s1')[0]?.ok, false)
})

test('content 非字符串：返回 NOT_OBJECT，不抛错', async () => {
  const handler = createOutputToolHandler(new OutputValidationRegistry())
  const result = await handler({ content: 42 }, exec('s1'))
  assert.equal(result.ok, false)
  assert.equal(result.errors[0]?.code, 'NOT_OBJECT')
})

test('无 agent 上下文：照常校验，但不记录', async () => {
  const registry = new OutputValidationRegistry()
  registry.begin('s1', 't1')
  const handler = createOutputToolHandler(registry)
  const result = await handler({ content: '{"reply":"ok"}' }, {})
  assert.equal(result.ok, true)
  assert.deepEqual(registry.records('s1'), [])
})

test('有 agent 但任务未 begin：不记录，校验结果照常', async () => {
  const registry = new OutputValidationRegistry()
  const handler = createOutputToolHandler(registry)
  const result = await handler({ content: '{"reply":"ok"}' }, exec('s1'))
  assert.equal(result.ok, true)
  assert.deepEqual(registry.records('s1'), [])
})

test('output.render：通过/失败都投影成模型可读文本', () => {
  const render = (OUTPUT_TOOL_DEFINITION as any).output.render as (args: unknown, value: unknown) => Array<{ type: string; text: string }>
  const okBlocks = render({}, { ok: true, errors: [] })
  assert.equal(okBlocks[0]?.type, 'text')
  assert.match(okBlocks[0]?.text ?? '', /ok=true/)
  const badBlocks = render({}, { ok: false, errors: [{ code: 'JSON_PARSE_ERROR', message: 'bad', line: 3, column: 7 }] })
  assert.match(badBlocks[0]?.text ?? '', /JSON_PARSE_ERROR @3:7/)
})

