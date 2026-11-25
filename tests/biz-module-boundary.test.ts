/**
 * biz 层模块边界（`exec-capability-core.md` §6 / §8）。
 *
 * biz 是机制内核，只允许依赖：
 * - Node 内置模块白名单（crypto / fs / path / os）
 * - `src/shared/**` 与 `src/core/**` 的既有接口
 * - `src/config/config.ts`（配置口径）
 * - biz 自身
 *
 * 明确禁止：依赖 HTTP 层与 DSH 适配层、第三方包、直接在 biz 里挂 Cordis 插件。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const BIZ_DIR = 'src/biz'
const ALLOWED_NODE_MODULES = new Set(['node:crypto', 'node:fs', 'node:path', 'node:os'])
const FORBIDDEN_PREFIXES = ['../http/', '../dsh/', '../../', '../biz/']

interface ImportRef {
  path: string
  specifier: string
  line: number
}

function bizFiles(): string[] {
  return readdirSync(BIZ_DIR).filter((name) => name.endsWith('.ts'))
}

function imports(): ImportRef[] {
  const refs: ImportRef[] = []
  for (const name of bizFiles()) {
    const text = readFileSync(join(BIZ_DIR, name), 'utf8')
    text.split('\n').forEach((line, index) => {
      const match = /^\s*(?:import|export)\s[^'"]*from\s+['"]([^'"]+)['"]/.exec(line)
      if (match !== null) refs.push({ path: join(BIZ_DIR, name), specifier: match[1], line: index + 1 })
    })
  }
  return refs
}

test('biz 层不依赖 HTTP 层与 DSH 适配层', () => {
  const violations = imports()
    .filter(({ specifier }) => FORBIDDEN_PREFIXES.some((prefix) => specifier.startsWith(prefix)))
    .map(({ path, specifier, line }) => `${path}:${line} 非法依赖 ${specifier}`)
  assert.deepEqual(violations, [], violations.join('\n'))
})

test('biz 层的 Node 内置模块在白名单内', () => {
  const violations = imports()
    .filter(({ specifier }) => specifier.startsWith('node:') && !ALLOWED_NODE_MODULES.has(specifier))
    .map(({ path, specifier, line }) => `${path}:${line} 未授权内置模块 ${specifier}`)
  assert.deepEqual(violations, [], violations.join('\n'))
})

test('biz 层不 import 第三方包（内核只靠 Node 内置 + 本仓代码）', () => {
  const violations = imports()
    .filter(({ specifier }) => !specifier.startsWith('.') && !specifier.startsWith('node:'))
    .map(({ path, specifier, line }) => `${path}:${line} 第三方依赖 ${specifier}`)
  assert.deepEqual(violations, [], violations.join('\n'))
})

test('biz 层不直接挂 Cordis 插件（由 index.ts 统一装配）', () => {
  const violations = bizFiles().flatMap((name) =>
    readFileSync(join(BIZ_DIR, name), 'utf8')
      .split('\n')
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => /\bctx\.(plugin|set|on)\(/.test(line))
      .map(({ index }) => `${join(BIZ_DIR, name)}:${index + 1} 直接使用 ctx 装配`),
  )
  assert.deepEqual(violations, [], violations.join('\n'))
})
