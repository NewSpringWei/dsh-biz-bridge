import test from 'node:test'
import assert from 'node:assert/strict'
import { mergeUsage } from '../src/core/usage.ts'

test('mergeUsage: null side returns the other', () => {
  assert.deepEqual(mergeUsage(null, { a: 1 }), { a: 1 })
  assert.deepEqual(mergeUsage({ a: 1 }, null), { a: 1 })
  assert.equal(mergeUsage(null, null), null)
  assert.equal(mergeUsage(undefined, undefined), null)
})

test('mergeUsage: numeric fields are summed', () => {
  assert.deepEqual(
    mergeUsage({ promptTokens: 10, completionTokens: 5 }, { promptTokens: 3, completionTokens: 2 }),
    { promptTokens: 13, completionTokens: 7 },
  )
})

test('mergeUsage: non numeric fields take the later value', () => {
  assert.deepEqual(
    mergeUsage({ model: 'a', totalTokens: 1 }, { model: 'b', totalTokens: 2 }),
    { model: 'b', totalTokens: 3 },
  )
})

test('mergeUsage: missing keys are carried over', () => {
  assert.deepEqual(mergeUsage({ a: 1 }, { b: 2 }), { a: 1, b: 2 })
})
