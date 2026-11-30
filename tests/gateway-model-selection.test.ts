/**
 * 网关的会话级模型选择回归（DSH 0.2.2 起选择是 Agent 的 durable state）。
 *
 * 覆盖两件事：
 * 1. **坏选择必须被拒在 durable state 之外** —— rc.5 的 `Model.select` 文档把可用性 /
 *    能力校验交给调用方；写进去的坏值会随 `model/selection` 事件重放，跨重启一直失败。
 * 2. **合法选择先解析再写回**，且未变化的选择不重复解析（每轮省一次模型目录查询）、
 *    `installModelSelection` 对同一个 agent 只装一次。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { createSessionGateway } from '../src/dsh/gateway.ts'

interface Recorder {
  selects: unknown[]
  installs: number
  resolved: unknown[]
}

function harness(behaviour: {
  failResolve?: string
  /** 宿主部署默认模型（agent-default-model 服务）；不传 = 宿主未挂载该服务。 */
  defaultModel?: { provider: string; model: string; reasoningEffort?: string }
  /** 会话自身已有的 durable 选择；不传 = 全新会话。 */
  sessionModel?: { provider: string; model: string; reasoningEffort?: string }
} = {}) {
  const rec: Recorder = { selects: [], installs: 0, resolved: [] }
  const agentCtx = {
    on() {
      rec.installs += 1
      return () => {}
    },
  }
  const rawAgent = {
    session: { id: 'client:type:s1' },
    status: 'idle',
    followup() {},
    cancel() {},
    whenIdle() {
      return Promise.resolve()
    },
    model: {
      current() {
        return behaviour.sessionModel
      },
      select(selection: unknown) {
        rec.selects.push(selection)
      },
    },
    ctx: agentCtx,
  }
  const ctx = {
    agents: { get: () => rawAgent },
    get(name: string) {
      if (name !== 'agentDefaultModel' || behaviour.defaultModel === undefined) return undefined
      return { currentSelection: () => ({ ...behaviour.defaultModel }) }
    },
    llm: {
      async resolveCallConfig(config: unknown) {
        rec.resolved.push(config)
        if (behaviour.failResolve !== undefined) throw new Error(behaviour.failResolve)
        return config
      },
    },
  } as unknown as Context
  const gateway = createSessionGateway(ctx, 'C:/tmp/ws')
  return { gateway, rec }
}

test('网关：坏模型选择被拒，且不写 durable state', async () => {
  const { gateway, rec } = harness({ failResolve: 'unknown model "missing"' })
  const agent = gateway.liveAgent('client:type:s1')
  assert.ok(agent, 'liveAgent 应返回桥接 agent 面')
  await assert.rejects(
    gateway.applyModelSelection(agent, 'client:type:s1', { provider: 'p', model: 'missing' }),
    /unknown model/,
  )
  assert.equal(rec.selects.length, 0, '坏值不能进 agent.model.select（会随会话日志重放、跨重启失败）')
  assert.equal(rec.installs, 0, '校验失败时不应装监听')
})

test('网关：合法选择先解析再写回，未变化不重复解析', async () => {
  const { gateway, rec } = harness()
  const agent = gateway.liveAgent('client:type:s1')
  assert.ok(agent, 'liveAgent 应返回桥接 agent 面')
  const selection = { provider: 'p', model: 'm', reasoningEffort: 'high' }

  await gateway.applyModelSelection(agent, 'client:type:s1', selection)
  assert.deepEqual(rec.resolved, [selection], '写回前先让宿主解析一次')
  assert.deepEqual(rec.selects, [selection])
  assert.equal(rec.installs, 1)

  await gateway.applyModelSelection(agent, 'client:type:s1', selection)
  assert.equal(rec.resolved.length, 1, '同一选择不重复解析')
  assert.equal(rec.selects.length, 2, '每轮仍要写回，保证 live 复用路径生效')
  assert.equal(rec.installs, 1, 'installModelSelection 对同一 agent 只装一次')
})

test('网关：caller 未给模型时用部署默认模型（一代流式/回调的常态）', async () => {
  const { gateway, rec } = harness({ defaultModel: { provider: 'deepseek-official', model: 'deepseek-flash' } })
  const agent = gateway.liveAgent('client:type:s1')
  assert.ok(agent, 'liveAgent 应返回桥接 agent 面')
  await gateway.applyModelSelection(agent, 'client:type:s1', undefined)
  assert.deepEqual(rec.selects, [{ provider: 'deepseek-official', model: 'deepseek-flash' }])
  assert.equal(rec.resolved.length, 0, '部署默认值由宿主配置保证，不重复解析')
  assert.equal(rec.installs, 1)
})

test('网关：宿主未挂载默认模型服务时保持旧行为（不 select，由宿主报 no provider/model）', async () => {
  const { gateway, rec } = harness()
  const agent = gateway.liveAgent('client:type:s1')
  assert.ok(agent, 'liveAgent 应返回桥接 agent 面')
  await gateway.applyModelSelection(agent, 'client:type:s1', undefined)
  assert.equal(rec.selects.length, 0)
  assert.equal(rec.installs, 1)
})

test('网关：resume 的旧会话已有选择时不被部署默认值覆盖', async () => {
  const { gateway, rec } = harness({
    defaultModel: { provider: 'deepseek-official', model: 'deepseek-flash' },
    sessionModel: { provider: 'other', model: 'big-model', reasoningEffort: 'high' },
  })
  const agent = gateway.liveAgent('client:type:s1')
  assert.ok(agent, 'liveAgent 应返回桥接 agent 面')
  await gateway.applyModelSelection(agent, 'client:type:s1', undefined)
  assert.deepEqual(rec.selects, [{ provider: 'other', model: 'big-model', reasoningEffort: 'high' }])
})
