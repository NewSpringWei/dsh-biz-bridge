import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRepairMessage, evaluateOutputGate, formatRepairErrors } from '../src/core/output-gate.ts'
import { hashContent } from '../src/core/output-registry.ts'

const VALID = JSON.stringify({ thinking: '', reply: '好的', data: { ok: true } })

test('gate: invalid JSON → invalid with errors', () => {
  const decision = evaluateOutputGate('{"reply": "x"', [])
  assert.equal(decision.ok, false)
  assert.equal(decision.reason, 'invalid')
  assert.ok(decision.errors.length > 0)
})

test('gate: valid JSON but no tool record → not_validated', () => {
  const decision = evaluateOutputGate(VALID, [])
  assert.equal(decision.ok, false)
  assert.equal(decision.reason, 'not_validated')
  assert.deepEqual(decision.errors, [])
})

test('gate: tool record for another text → mismatch', () => {
  const decision = evaluateOutputGate(VALID, [
    { hash: hashContent('{"reply":"other"}'), ok: true, at: 1 },
  ])
  assert.equal(decision.ok, false)
  assert.equal(decision.reason, 'mismatch')
})

test('gate: matching ok record → pass with parsed value', () => {
  const decision = evaluateOutputGate(VALID, [
    { hash: hashContent('{"reply":"old"}'), ok: false, at: 1 },
    { hash: hashContent(VALID), ok: true, at: 2 },
  ])
  assert.equal(decision.ok, true)
  assert.equal(decision.reason, undefined)
  assert.equal(decision.value?.reply, '好的')
  assert.deepEqual(decision.value?.data, { ok: true })
})

test('gate: uses the most recent ok record', () => {
  const decision = evaluateOutputGate(VALID, [
    { hash: hashContent(VALID), ok: true, at: 1 },
    { hash: hashContent('{"reply":"newer"}'), ok: true, at: 2 },
  ])
  assert.equal(decision.ok, false)
  assert.equal(decision.reason, 'mismatch')
})

test('repair message: fixed templates and at most five errors without original text', () => {
  const invalid = evaluateOutputGate('not json at all', [])
  const message = buildRepairMessage(invalid)
  assert.match(message, /validate_structured_output/)
  assert.match(message, /不是合法的 JSON/)
  assert.doesNotMatch(message, /not json at all/)
  const errors = Array.from({ length: 7 }, (_, index) => ({
    code: 'JSON_PARSE_ERROR',
    message: `错误 ${index}`,
    line: index + 1,
    column: 2,
  }))
  assert.equal(formatRepairErrors(errors).length, 5)
  assert.equal(buildRepairMessage({ ...invalid, errors }).split('\n').filter((line) => line.startsWith('- 错误')).length, 5)
  assert.match(buildRepairMessage({ ...invalid, reason: 'not_validated' }), /还没有用 validate_structured_output/)
  assert.match(buildRepairMessage({ ...invalid, reason: 'mismatch' }), /不一致/)
})
