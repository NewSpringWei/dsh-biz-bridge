/**
 * 结构化输出校验记录（output-registry.ts）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { OutputValidationRegistry, hashContent } from '../src/core/output-registry.ts'

test('hashContent 为 UTF-8 sha256', () => {
  const expected = createHash('sha256').update('你好', 'utf8').digest('hex')
  assert.equal(hashContent('你好'), expected)
})

test('begin 后记录，records 按顺序返回副本', () => {
  const registry = new OutputValidationRegistry()
  registry.begin('s1', 't1')
  assert.equal(registry.record('s1', 'a', true), true)
  assert.equal(registry.record('s1', 'b', false), true)
  const records = registry.records('s1')
  assert.equal(records.length, 2)
  assert.equal(records[0]?.hash, hashContent('a'))
  assert.equal(records[0]?.ok, true)
  assert.equal(records[1]?.ok, false)
  records.push({ hash: 'x', ok: true, at: 0 })
  assert.equal(registry.records('s1').length, 2)
  assert.equal(registry.taskId('s1'), 't1')
})

test('end 清空记录；之后不再记录', () => {
  const registry = new OutputValidationRegistry()
  registry.begin('s1', 't1')
  registry.record('s1', 'a', true)
  registry.end('s1')
  assert.deepEqual(registry.records('s1'), [])
  assert.equal(registry.record('s1', 'b', true), false)
  assert.equal(registry.taskId('s1'), undefined)
})

test('没有 begin 的会话：记录被丢弃', () => {
  const registry = new OutputValidationRegistry()
  assert.equal(registry.record('missing', 'a', true), false)
  assert.deepEqual(registry.records('missing'), [])
})

test('begin 会重置同一会话的旧记录', () => {
  const registry = new OutputValidationRegistry()
  registry.begin('s1', 't1')
  registry.record('s1', 'a', false)
  registry.begin('s1', 't2')
  assert.deepEqual(registry.records('s1'), [])
  assert.equal(registry.taskId('s1'), 't2')
})
