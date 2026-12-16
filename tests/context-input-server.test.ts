import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  startContextInputServer,
  validateRuleDraft,
  ruleMatches,
  selectRule,
  parseCliArgs,
} from '../tools/context-input-server/server.ts'
import type { ContextInputRule } from '../tools/context-input-server/server.ts'
import { CONTEXT_TOOL_INPUT_SCHEMA, CONTEXT_TOOL_NAME } from '../src/biz/context-contract.ts'

function makeRule(overrides: Partial<ContextInputRule>): ContextInputRule {
  return {
    id: 'r', name: '规则', clientId: '', capabilitySlug: '', bizId: '', sessionId: '',
    priority: 0, enabled: true, text: '文本', seed: false,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

test('context-input-server: 规则字段校验', () => {
  const ok = validateRuleDraft({ name: ' 我的规则 ', clientId: ' hc-travel ', capabilitySlug: 'form-mate', bizId: 'POC-*', text: '正文' })
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.equal(ok.value.name, '我的规则')
    assert.equal(ok.value.clientId, 'hc-travel')
    assert.equal(ok.value.bizId, 'POC-*')
    assert.equal(ok.value.priority, 100)
    assert.equal(ok.value.enabled, true)
    assert.equal(ok.value.sessionId, '')
  }
  assert.equal(validateRuleDraft(null).ok, false)
  assert.equal(validateRuleDraft({ name: ' ', text: 'x' }).ok, false)
  assert.equal(validateRuleDraft({ name: 'n', text: '   ' }).ok, false)
  assert.equal(validateRuleDraft({ name: 'n', text: 'x', priority: 1.5 }).ok, false)
  assert.equal(validateRuleDraft({ name: 'n', text: 'x', priority: 10001 }).ok, false)
  assert.equal(validateRuleDraft({ name: 'n', text: 'x', bizId: 'A*B' }).ok, false)
  assert.equal(validateRuleDraft({ name: 'n', text: 'x', clientId: 'a' + String.fromCharCode(1) + 'b' }).ok, false)
  assert.equal(validateRuleDraft({ name: 'n', text: 'x', enabled: 'yes' }).ok, false)
  assert.equal(validateRuleDraft({ name: 'n', text: 'a'.repeat(256 * 1024 + 1) }).ok, false)
})

test('context-input-server: 匹配优先级、通配与禁用', () => {
  const rules = [
    makeRule({ id: 'generic', text: '通用' }),
    makeRule({ id: 'travel', clientId: 'hc-travel', capabilitySlug: 'form-mate', priority: 10, text: '差旅样例' }),
    makeRule({ id: 'travel-wild', clientId: 'hc-travel', capabilitySlug: 'form-mate', bizId: 'POC-*', priority: 10, text: '差旅前缀' }),
    makeRule({ id: 'travel-high', clientId: 'hc-travel', capabilitySlug: 'form-mate', priority: 300, text: '高优先级' }),
    makeRule({ id: 'travel-off', clientId: 'hc-travel', priority: 999, enabled: false, text: '停用' }),
  ]
  const query = { clientId: 'hc-travel', capabilitySlug: 'form-mate', bizId: 'POC-ABC', sessionId: 'S-1' }
  assert.equal(selectRule(rules, query)?.id, 'travel-high')
  assert.equal(selectRule(rules.filter((r) => r.id !== 'travel-high'), query)?.id, 'travel-wild', '同优先级时过滤条件更多的规则优先')
  assert.equal(selectRule(rules.filter((r) => r.id !== 'travel-high' && r.id !== 'travel-wild'), query)?.id, 'travel')
  assert.equal(selectRule(rules, { ...query, clientId: 'hc-approval' })?.id, 'generic')
  assert.equal(ruleMatches(rules[2]!, query), true)
  assert.equal(ruleMatches(rules[2]!, { ...query, bizId: 'OTHER' }), false)
  assert.equal(ruleMatches(rules[4]!, query), false)
  assert.equal(ruleMatches(makeRule({ clientId: 'POC-*', text: 't' }), { clientId: 'POC-XYZ', capabilitySlug: '', bizId: '', sessionId: '' }), true)
  assert.equal(ruleMatches(makeRule({ bizId: '*' , text: 't' }), query), true)
  assert.equal(selectRule([], query), undefined)
})

test('context-input-server: CLI 参数', () => {
  assert.deepEqual(parseCliArgs([]).options, {})
  assert.equal(parseCliArgs(['--help']).help, true)
  assert.equal(parseCliArgs(['--port', '0']).options.port, 0)
  assert.throws(() => parseCliArgs(['--port', 'abc']), /invalid --port/)
  assert.throws(() => parseCliArgs(['--port', '70000']), /invalid --port/)
  assert.throws(() => parseCliArgs(['--host', '0.0.0.0']), /unsupported --host/)
  assert.throws(() => parseCliArgs(['--unknown']), /unknown option/)
})

test('context-input-server: 录入台 HTTP API、MCP 调用与元数据日志', async () => {
  const lines: string[] = []
  const running = await startContextInputServer({ port: 0, writeLine: (line) => lines.push(line), writeStderr: () => {} })
  const client = new Client({ name: 'context-input-server-test', version: '0.0.0' })
  try {
    assert.match(running.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    assert.ok(lines.some((l) => l === `CONTEXT_INPUT_SERVER_LISTENING ${running.url}`))
    assert.ok(lines.some((l) => l === `CONTEXT_INPUT_SERVER_UI ${running.uiUrl}`))

    const htmlRes = await fetch(running.uiUrl)
    assert.equal(htmlRes.status, 200)
    assert.match(htmlRes.headers.get('content-type') ?? '', /^text\/html/)
    const html = await htmlRes.text()
    assert.ok(html.includes(running.url))
    assert.ok(!html.includes('__MCP_URL__'))

    const state0 = await (await fetch(`${running.origin}/api/state`)).json() as { rules: ContextInputRule[] }
    assert.equal(state0.rules.length, 3)
    assert.ok(state0.rules.every((rule) => rule.seed))

    // 规则 CRUD 校验
    const badCreate = await fetch(`${running.origin}/api/entries`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'bad', text: 'x', priority: 1.5 }) })
    assert.equal(badCreate.status, 400)
    assert.equal((await fetch(`${running.origin}/api/entries/not-exist`, { method: 'DELETE' })).status, 404)
    assert.equal((await fetch(`${running.origin}/mcp`, { method: 'GET' })).status, 400)
    assert.equal((await fetch(`${running.origin}/unknown`)).status, 404)

    const createRes = await fetch(`${running.origin}/api/entries`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '高优先级实测规则', clientId: 'hc-travel', capabilitySlug: 'form-mate', bizId: 'POC-*', priority: 500, enabled: true, text: '【自定义规则】仅用于单测文本。' }),
    })
    assert.equal(createRes.status, 201)
    const created = await createRes.json() as { entry: ContextInputRule; created: boolean }
    assert.equal(created.created, true)
    assert.equal(created.entry.seed, false)
    assert.equal(created.entry.bizId, 'POC-*')

    await client.connect(new StreamableHTTPClientTransport(new URL(running.url)))
    const listed = await client.listTools()
    assert.deepEqual(listed.tools.map((tool) => tool.name), [CONTEXT_TOOL_NAME])
    assert.deepEqual(listed.tools[0]!.inputSchema, CONTEXT_TOOL_INPUT_SCHEMA)

    const args = (clientId: string, extra: Record<string, unknown> = {}) => ({
      clientId, capability: { slug: 'form-mate', name: 'Form Mate' }, sessionId: 'S-UNIT-1', bizId: 'POC-UNIT-1',
      credentials: { authorization: 'Bearer UNIT_TEST_SECRET_NEVER_LOG', cookie: 'sid=UNIT_COOKIE_SECRET' }, ...extra,
    })
    const custom = await client.callTool({ name: 'get_context', arguments: args('hc-travel') })
    assert.equal((custom.content as Array<{ text: string }>)[0]!.text, '【自定义规则】仅用于单测文本。')
    assert.ok(!custom.isError)

    const approval = await client.callTool({ name: 'get_context', arguments: args('hc-approval') })
    assert.match((approval.content as Array<{ text: string }>)[0]!.text, /工程建设项目测试样例/)

    const invalid = await client.callTool({ name: 'get_context', arguments: { clientId: 'hc-travel' } })
    assert.equal(invalid.isError, true)
    assert.match((invalid.content as Array<{ text: string }>)[0]!.text, /^INVALID_ARGUMENTS:/)

    // 删除自定义规则后回落到内置差旅样例；删除通用兜底后陌生 client 得到空结果。
    assert.equal((await fetch(`${running.origin}/api/entries/${encodeURIComponent(created.entry.id)}`, { method: 'DELETE' })).status, 200)
    const fallback = await client.callTool({ name: 'get_context', arguments: args('hc-travel') })
    assert.match((fallback.content as Array<{ text: string }>)[0]!.text, /差旅报销测试样例/)
    for (const seed of ['seed-travel', 'seed-approval', 'seed-generic']) {
      assert.equal((await fetch(`${running.origin}/api/entries/${seed}`, { method: 'DELETE' })).status, 200)
    }
    const empty = await client.callTool({ name: 'get_context', arguments: args('hc-travel') })
    assert.deepEqual(empty.content, [])
    assert.ok(lines.some((l) => l.startsWith('CONTEXT_INPUT_CALL ') && l.includes('"status":"empty"')))

    // 恢复内置样例
    assert.equal((await fetch(`${running.origin}/api/reset`, { method: 'POST', body: '{}' })).status, 200)
    const state1 = await (await fetch(`${running.origin}/api/state`)).json() as { rules: ContextInputRule[]; calls: Array<{ status: string; ruleId: string | null }> }
    assert.equal(state1.rules.length, 3)
    assert.ok(state1.calls.some((call) => call.status === 'ok' && call.ruleId === created.entry.id))
    assert.ok(state1.calls.some((call) => call.status === 'invalid_arguments'))

    const logText = lines.join('\n')
    assert.match(logText, /"ruleId":"seed-approval"/)
    assert.ok(!logText.includes('UNIT_TEST_SECRET_NEVER_LOG'))
    assert.ok(!logText.includes('UNIT_COOKIE_SECRET'))
    assert.ok(!logText.includes('【自定义规则】仅用于单测文本。'), '日志不得记录上下文正文')
    assert.ok(!JSON.stringify(state1.calls).includes('UNIT_TEST_SECRET'))
  } finally {
    await client.close().catch(() => {})
    await running.close()
  }
  // 端口释放后同端口可再次启动（验证优雅关闭）。
  const again = await startContextInputServer({ port: running.port, writeLine: () => {}, writeStderr: () => {} })
  await again.close()
})
