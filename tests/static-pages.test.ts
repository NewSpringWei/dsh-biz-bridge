/**
 * 静态入口页测试（2026-11-25 收敛后只剩入口页）：
 *  - STATIC_NAMES 只保留 index.html；
 *  - 入口页不依赖外部资源，且指向独立管理台 /bizbridge/admin/；
 *  - 旧的参考实现页文件已下线，不应再出现在静态目录里。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { STATIC_NAMES } from '../src/http/admin-page.ts'

const STATIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'static')
const read = (name: string): string => readFileSync(join(STATIC_DIR, name), 'utf8')

test('静态资源清单只包含入口页', () => {
  assert.deepEqual([...STATIC_NAMES], ['index.html'])
})

test('入口页指向独立管理台且不引用已下线资源', () => {
  const html = read('index.html')
  assert.match(html, /\.\.\/admin\//)
  assert.match(html, /管理台/)
  for (const retired of ['client.html', 'utils.html', 'admin.html', 'common.js', 'style.css']) {
    assert.equal(html.includes(retired), false, `入口页不应再引用 ${retired}`)
  }
})

test('旧的参考页文件已从静态目录移除', () => {
  for (const retired of ['client.html', 'utils.html', 'admin.html', 'common.js', 'style.css']) {
    assert.equal(existsSync(join(STATIC_DIR, retired)), false, `${retired} 应已下线`)
  }
})
