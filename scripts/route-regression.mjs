/**
 * 消息路由回归脚本
 *
 * 用法:
 *   node scripts/route-regression.mjs                 # 规则路径跑 5 条回归断言
 *   node scripts/route-regression.mjs --live          # 额外用真实 LLM 通道跑一遍（需 .dev.vars 配好 LLM_CHAIN）
 *   node scripts/route-regression.mjs --sample-db 20  # 从 dingtalk_message 抽 20 条含政策锚点的历史消息，统计锚点保留率
 *   node scripts/route-regression.mjs --sample a.json # 同上，数据来自本地 JSON 数组
 *   node scripts/route-regression.mjs --json          # 输出 JSON 报告
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { loadConfig } from './config-files.mjs'
import { dbConfig } from './config.mjs'
import { routeMessage, routeAndClassify, scanPolicyAnchors } from '../workers/analyze/route.mjs'
import { REGRESSION_CASE, anchorRetention, checkCase } from '../tests/fixtures/route-cases.mjs'

function argValue(args, flag) {
  const i = args.indexOf(flag)
  if (i < 0) return null
  const next = args[i + 1]
  return next && !next.startsWith('--') ? next : ''
}

const args = process.argv.slice(2)
const asJson = args.includes('--json')
const live = args.includes('--live')
const sampleDb = argValue(args, '--sample-db')
const sampleFile = argValue(args, '--sample')

const report = { generatedAt: new Date().toISOString(), cases: [], retention: null }
let failed = 0

function record(name, result, checks) {
  const bad = checks.filter((c) => !c.pass)
  failed += bad.length
  report.cases.push({ name, source: result.source || 'rules', primary_type: result.primary_type, secondary_types: result.secondary_types, policy_anchor: result.policy_anchor, transmission_chain: result.transmission_chain, policy_weight: result.policy_weight, confidence: result.confidence, needs_review: result.needs_review, route_note: result.route_note, checks })
  if (!asJson) {
    console.log(`\n== ${name}（source=${result.source || 'rules'}）==`)
    for (const c of checks) console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}\n      ${c.detail}`)
  }
}

const rules = routeMessage(REGRESSION_CASE)
record('规则路径', rules, checkCase(rules))

if (live) {
  const env = loadConfig()
  const { route: llm, messageType } = await routeAndClassify(REGRESSION_CASE, env, {})
  record('LLM 路径', llm, checkCase(llm))
  report.cases[report.cases.length - 1].message_type = messageType
  if (!asJson) console.log(`  消息类型：${messageType.type}（${messageType.source}）`)
}

let messages = null
if (sampleDb !== null) {
  const { createConnection } = await import('mysql2/promise')
  const db = dbConfig()
  const conn = await createConnection({
    host: db.host, port: db.port, user: db.user, password: db.password, database: db.database,
    disableEval: true, connectTimeout: 10000,
  })
  try {
    const want = Number(sampleDb) || 20
    // 远程库单行回传很慢（约 150ms/行），窗口取 300 行即可凑够样本
    const [rows] = await conn.query(
      'SELECT message_id, content, create_time FROM dingtalk_message ORDER BY create_time DESC LIMIT 300',
    )
    messages = []
    for (const row of rows) {
      if (messages.length >= want) break
      const item = { title: '', content: String(row.content || '') }
      if (scanPolicyAnchors(item).hasAnchor) messages.push(item)
    }
  } finally {
    await conn.end()
  }
}
if (sampleFile) {
  const raw = JSON.parse(await readFile(path.resolve(sampleFile), 'utf8'))
  messages = (Array.isArray(raw) ? raw : raw.messages || []).map((m) => ({ title: m.title || '', content: m.content || m.text || '' }))
}

if (messages) {
  const retention = anchorRetention(messages, routeMessage)
  report.retention = retention
  const pass = retention.rate >= 0.95
  if (!pass) failed++
  if (!asJson) {
    console.log(`\n== 锚点保留率 ==\n抽样 ${retention.total} 条含政策锚点消息，保留 ${retention.kept} 条，保留率 ${(retention.rate * 100).toFixed(1)}%（门槛 95%）→ ${pass ? 'PASS' : 'FAIL'}`)
    for (const row of retention.rows.filter((r) => r.missing.length)) {
      console.log(`  缺失：${row.title} → ${row.missing.join('、')}`)
    }
  }
}

if (asJson) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(`\n${failed ? `回归未通过：${failed} 项失败` : '回归全部通过'}`)
}
process.exitCode = failed ? 1 : 0
