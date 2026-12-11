import test from 'node:test'
import assert from 'node:assert/strict'
import {
  OUTPUT_PROTOCOL_SECTION_NAME,
  OUTPUT_PROTOCOL_TASK_PREFIX,
  OUTPUT_PROTOCOL_TEXT,
  applyOutputProtocolPolicy,
} from '../src/core/output-protocol.ts'

function captureTarget() {
  const sections: Array<{ name: string; order: number; text: string }> = []
  const warnings: string[] = []
  const infos: string[] = []
  const target = {
    ctx: {
      get(name: string) {
        if (name !== 'systemPrompt') return undefined
        return {
          getSectionOrder(prefix: string) {
            assert.equal(prefix, 'DEPLOYMENT_PERSONA_PREFIX')
            return 1000
          },
          section(section: { name: string; order: number; text: string }) {
            sections.push(section)
            return true
          },
        }
      },
    },
    session: { append() {} },
  }
  return {
    target,
    sections,
    logger: { info: (m: string) => infos.push(m), warn: (m: string) => warnings.push(m) },
    warnings,
    infos,
  }
}

test('protocol: registers section right after the security policy', () => {
  const { target, sections, logger } = captureTarget()
  applyOutputProtocolPolicy(target, 's1', logger)
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, OUTPUT_PROTOCOL_SECTION_NAME)
  assert.equal(sections[0].order, 1150)
  assert.equal(sections[0].text, OUTPUT_PROTOCOL_TEXT)
  assert.match(sections[0].text, /validate_structured_output/)
  assert.match(sections[0].text, /thinking/)
})

test('protocol: missing systemPrompt only warns', () => {
  const warnings: string[] = []
  const target = { ctx: { get: () => undefined }, session: { append() {} } }
  applyOutputProtocolPolicy(target, 's2', { info() {}, warn: (m: string) => warnings.push(m) })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /systemPrompt service is not mounted/)
})

test('protocol: duplicate registration is swallowed with a warning', () => {
  const warnings: string[] = []
  const target = {
    ctx: {
      get() {
        return {
          getSectionOrder() { return 0 },
          section() { throw new Error('section already registered') },
        }
      },
    },
    session: { append() {} },
  }
  applyOutputProtocolPolicy(target, 's3', { info() {}, warn: (m: string) => warnings.push(m) })
  assert.match(warnings[0], /registration skipped/)
})

test('protocol: task prefix declares JSON and the validation tool', () => {
  assert.match(OUTPUT_PROTOCOL_TASK_PREFIX, /## 输出协议/)
  assert.match(OUTPUT_PROTOCOL_TASK_PREFIX, /thinking、reply、data/)
  assert.match(OUTPUT_PROTOCOL_TASK_PREFIX, /validate_structured_output/)
})
