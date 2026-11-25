/**
 * 接入测试后端（P5.x R7）：代调用身份、回调追踪、模型目录/同步与分发。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ServerResponse } from 'node:http'
import {
  INTEGRATION_CALLBACK_PATH,
  INTEGRATION_MODELS_PATH,
  INTEGRATION_STREAM_PATH,
  handleIntegrationDispatch,
  handleIntegrationModels,
  handleIntegrationTrace,
  integrationCaller,
} from '../src/http/integration.ts'
import { callbackTestStore } from '../src/http/callback-test-server.ts'
import { ForbiddenError, InvalidRequestError, NotFoundError } from '../src/shared/errors.ts'

function fakeRes(): ServerResponse & { body: string; status: number } {
  const res = {
    status: 0,
    body: '',
    setHeader() {},
    writeHead(status: number) {
      res.status = status
      return res
    },
    write(chunk: string) {
      res.body += chunk
      return true
    },
    end(chunk?: string) {
      if (typeof chunk === 'string') res.body += chunk
    },
  }
  return res as unknown as ServerResponse & { body: string; status: number }
}

function runtimeWith(overrides: Record<string, unknown>) {
  const base = {
    clientRegistry: {
      get: (id: string) =>
        id === 'acme' ? { client_id: 'acme', status: 'active', scope: ['stream', 'callback'] } : null,
    },
    db: { getTask: () => ({ task_id: 't1', status: 'completed' }) },
    llm: {},
    syncModels: async () => ({ status: 'applied', providers: 2 }),
  }
  return { ...base, ...overrides } as never
}

test('integrationCaller：缺失/未知/停用/缺 scope 各自报错', () => {
  const runtime = runtimeWith({})
  assert.throws(() => integrationCaller(runtime, undefined, 'stream'), InvalidRequestError)
  assert.throws(() => integrationCaller(runtime, 'nobody', 'stream'), NotFoundError)
  assert.throws(() => integrationCaller(runtime, 'acme', 'admin' as never), ForbiddenError)
  const disabled = runtimeWith({
    clientRegistry: { get: () => ({ client_id: 'acme', status: 'disabled', scope: ['stream'] }) },
  })
  assert.throws(() => integrationCaller(disabled, 'acme', 'stream'), InvalidRequestError)
  assert.deepEqual(integrationCaller(runtime, 'acme', 'stream'), { clientId: 'acme', scope: ['stream'] })
})

test('trace：缺 taskId 报错；无条目回 received=false；有条目带上任务状态', () => {
  const runtime = runtimeWith({})
  assert.throws(() => handleIntegrationTrace(runtime, {}), InvalidRequestError)

  callbackTestStore.delete('t1')
  const missing = handleIntegrationTrace(runtime, { taskId: 't1' }) as Record<string, unknown>
  assert.equal(missing.received, false)
  assert.equal(missing.task_status, 'completed')

  callbackTestStore.set('t1', {
    task_id: 't1',
    biz_id: 'b1',
    status: 'completed',
    result: { ok: true },
    received_at: '2026-11-25T00:00:00.000Z',
    raw_body: {},
  })
  const hit = handleIntegrationTrace(runtime, { task_id: 't1' }) as Record<string, unknown>
  assert.equal(hit.received, true)
  assert.equal(hit.biz_id, 'b1')
  callbackTestStore.delete('t1')
})

test('models 转发 collectModelCatalog；sync 转发 runtime.syncModels', async () => {
  const runtime = runtimeWith({
    llm: { listProviders: () => [{ id: 'p1', name: 'Provider 1' }], listModels: async () => [] },
  })
  // collectModelCatalog 对空 llm 也能出结构；此处只验证不抛且是对象
  const catalog = (await handleIntegrationModels(runtime)) as Record<string, unknown>
  assert.equal(typeof catalog, 'object')
  const sync = (await (
    await import('../src/http/integration.ts')
  ).handleIntegrationSync(runtime)) as Record<string, unknown>
  assert.equal(sync.status, 'applied')
})

test('dispatch：未知路径返回 false；callback 路径按缺 clientId 抛错', async () => {
  const runtime = runtimeWith({})
  const res = fakeRes()
  assert.equal(await handleIntegrationDispatch(runtime, '/bizbridge/api/v1/admin/integration/nope', {}, res), false)
  await assert.rejects(handleIntegrationDispatch(runtime, INTEGRATION_CALLBACK_PATH, {}, res), InvalidRequestError)
  assert.notEqual(INTEGRATION_STREAM_PATH, INTEGRATION_CALLBACK_PATH)
  assert.equal(INTEGRATION_MODELS_PATH, '/bizbridge/api/v1/admin/integration/models')
})
