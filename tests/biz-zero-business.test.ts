/**
 * 零业务属性边界（`exec-capability-core.md` §6）。
 *
 * `src/biz/**` 与面板 `client.js` 属于机制层，不允许出现具体业务名词，
 * 否则一旦某业务的需求渗进内核，其它业务就无法复用同一套能力。
 * 用词表扫描固化这条约束。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 具体业务词——任何一处出现都算违规。 */
const BUSINESS_WORDS = [
  '表单', '审批', '合同', '简历', '订单', '报销', '请假', '采购', '发票',
  '工单', '考勤', '工资', '薪资', '出差', '用印', '档案', '供应商', '客户',
  '员工', '项目立项', '流程审批', '商城', '商品', '库存', '物流', '保单',
  '理赔', '开户', '贷款', '排课', '学籍',
]

/** 技术复用词，先剔除避免误伤（如「客户端」含「客户」）。 */
const TECH_WORDS = ['客户端', '服务端']

const BIZ_DIR = 'src/biz'

function bizSources(): Array<{ path: string; text: string }> {
  return readdirSync(BIZ_DIR)
    .filter((name) => name.endsWith('.ts'))
    .map((name) => ({ path: join(BIZ_DIR, name), text: readFileSync(join(BIZ_DIR, name), 'utf8') }))
}

function scan(path: string, text: string): string[] {
  let normalized = text
  for (const word of TECH_WORDS) normalized = normalized.split(word).join(''.padEnd(word.length, '　'))
  const hits: string[] = []
  for (const word of BUSINESS_WORDS) {
    let index = normalized.indexOf(word)
    while (index !== -1) {
      const line = normalized.slice(0, index).split('\n').length
      hits.push(`${path}:${line} 出现业务词「${word}」`)
      index = normalized.indexOf(word, index + word.length)
    }
  }
  return hits
}

test('零业务属性：src/biz/** 不含具体业务名词', () => {
  const hits = bizSources().flatMap(({ path, text }) => scan(path, text))
  assert.deepEqual(hits, [], hits.join('\n'))
})

test('零业务属性：面板 client.js 不含具体业务名词', () => {
  const hits = scan('client.js', readFileSync('client.js', 'utf8'))
  assert.deepEqual(hits, [], hits.join('\n'))
})

test('零业务属性：禁用词表非空且与业务无关的机制词不误伤', () => {
  assert.ok(BUSINESS_WORDS.length >= 20)
  // 「客户端」先被剔除，不会因为包含「客户」而报错。
  assert.deepEqual(scan('inline', 'const label = "客户端未连接"'), [])
})
