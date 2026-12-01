/**
 * 本地脚本：调用线上 Worker 的 refresh 端点分批回补板块占比（方案 2）
 * 本地不直接访问东财，由云端 Cloudflare 出口代拉，规避免费版 Workers 单请求 50 子请求上限。
 *
 * 用法：node scripts/refresh-sector-cloud.mjs
 * 需 .dev.vars 里 DXX_TOKEN 有效（与线上 secret 同一份；失效见记忆中的登录刷新方法）。
 */

import fs from 'node:fs'

const env = {}
for (const line of fs.readFileSync('.dev.vars', 'utf8').split(/\r?\n/)) {
  const s = line.trim()
  if (!s || s.startsWith('#')) continue
  const i = s.indexOf('=')
  if (i < 0) continue
  env[s.slice(0, i).trim()] = s.slice(i + 1).trim().replace(/^['"]|['"]$/g, '')
}
const token = String(env.DXX_TOKEN || '')
if (!token) {
  console.error('缺少 DXX_TOKEN，请先在 .dev.vars 配置')
  process.exit(1)
}

const BASE = 'https://stock.leesamjay.workers.dev'
const PROXY = 'http://127.0.0.1:10999'
const BATCH = 30
const MAX_OFFSET = 720

// Node 原生 fetch 不走系统代理，这里用 curl 走代理
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
const run = promisify(execFile)
async function curlBatch(offset) {
  const url = BASE + '/api/sector-share/refresh?offset=' + offset + '&limit=' + BATCH
  const { stdout } = await run('curl', [
    '-s', '--max-time', '180', '--proxy', PROXY,
    '-X', 'POST', '-H', 'Authorization: Bearer ' + token, url,
  ], { maxBuffer: 4 * 1024 * 1024 })
  return JSON.parse(stdout)
}

const started = Date.now()
let totalRows = 0
let firstDate = null
let lastInfo = null
for (let offset = 0; offset < MAX_OFFSET; offset += BATCH) {
  const r = await curlBatch(offset)
  if (!r.ok) {
    console.error('批次 offset=' + offset + ' 失败:', r.error)
    process.exit(1)
  }
  totalRows += r.rows || 0
  if (!firstDate) firstDate = r.date
  lastInfo = r
  console.log('批次 offset=' + offset + ' 行业', r.industry, '概念', r.concept, '耗时', r.elapsedMs + 'ms')
  const cnt = (r.industry || 0) + (r.concept || 0)
  if (cnt === 0 || cnt < BATCH) break
}
console.log('完成: 日期', firstDate, '累计', totalRows, '行 最终行业', lastInfo && lastInfo.industry,
  '概念', lastInfo && lastInfo.concept, '总耗时', Math.round((Date.now() - started) / 1000) + 's')
