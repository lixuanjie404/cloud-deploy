/**
 * 本地脚本：触发线上 Worker 刷新「板块成交额占比 TOP20」当日快照
 * 本地不直接访问东财；由云端 Cloudflare 出口代拉，规避本机代理/限频问题。
 *
 * 用法：node scripts/refresh-sector-cloud.mjs
 * 需 .dev.vars 里配置 DXX_USERNAME / DXX_PASSWORD（token 由 getDxxToken 动态登录取）。
 */

import fs from 'node:fs'
import { getDxxToken } from '../workers/fetch/dxx-auth.js'

const env = {}
for (const line of fs.readFileSync('.dev.vars', 'utf8').split(/\r?\n/)) {
  const s = line.trim()
  if (!s || s.startsWith('#')) continue
  const i = s.indexOf('=')
  if (i < 0) continue
  env[s.slice(0, i).trim()] = s.slice(i + 1).trim().replace(/^['"]|['"]$/g, '')
}
const token = await getDxxToken(env)
if (!token) {
  console.error('取不到 duanxianxia token：请在 .dev.vars 配置 DXX_USERNAME / DXX_PASSWORD')
  process.exit(1)
}

const BASE = 'https://stock.leesamjay.workers.dev'
const PROXY = 'http://127.0.0.1:10999'

// Node 原生 fetch 不走系统代理，这里用 curl 走代理
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
const run = promisify(execFile)

const started = Date.now()
const url = BASE + '/api/sector-share/refresh'
const { stdout } = await run('curl', [
  '-s', '--max-time', '180', '--proxy', PROXY,
  '-X', 'POST', '-H', 'Authorization: Bearer ' + token, url,
], { maxBuffer: 4 * 1024 * 1024 })
const r = JSON.parse(stdout)
if (!r.ok) {
  console.error('刷新失败:', r.error)
  process.exit(1)
}
console.log('完成: 日期', r.date, '写入', r.rows, '行 行业', r.industry,
  '概念', r.concept, '耗时', r.elapsedMs + 'ms')
