import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveFingerprint } from '../capabilities/form-mate/sdk/src/protocol/script-src.js'

const INJECTED = 'sha256:' + 'a'.repeat(64)
const PLACEHOLDER = '__BFF_SDK_FINGERPRINT__'

test('resolveFingerprint: 注入后常量与页面 fp 同值时不误判', () => {
  assert.equal(resolveFingerprint(INJECTED, INJECTED), INJECTED)
})

test('resolveFingerprint: 未传 fp 且已注入时使用注入值', () => {
  assert.equal(resolveFingerprint(null, INJECTED), INJECTED)
})

test('resolveFingerprint: 未传 fp 且仍为占位符时报 E_NO_FP', () => {
  assert.throws(() => resolveFingerprint(null, PLACEHOLDER), (error: any) => String(error?.message ?? '').includes('未由桥接下发'))
})

test('resolveFingerprint: 旧页面显式 fp 优先于注入值', () => {
  const older = 'sha256:' + 'b'.repeat(64)
  assert.equal(resolveFingerprint(older, INJECTED), older)
})
