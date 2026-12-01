/**
 * 行业/概念板块成交额占比（近 N 个交易日）
 *
 * 口径：
 *   - 板块成交额：东财板块日 K（secid 90.BKxxxx）的 amount
 *   - 全市场成交额：上证 1.000001 + 深证 0.399001 日 K 的 amount 之和
 *     （沿用「今日进度 · 量能图」的两市合计口径）
 *   - 占比 = 板块当日成交额 / 两市当日成交额 × 100%，按交易日对齐
 *
 * 快照结构（每日一行，按 trade_date 主键）：
 *   { date, days, marketAmount, generatedAt,
 *     industry: { count, boards: [...] },   // 仅二级行业（level=2）
 *     concept:  { count, boards: [...] } }  // 概念板块
 *
 * 一次 Cron 回补最近 BACKFILL_DAYS 个交易日（每个日期 upsert 一行），
 * 前端可按日期选择、按行业/概念与层级筛选、取 TOP20。
 * 写入只发生在 Cron；HTTP 读接口只读表内已有结果，不阻塞现拉。
 */

import { createConnection } from 'mysql2/promise'
import {
  fetchDaily,
  fetchIndustryBoards,
  fetchConceptBoards,
} from './fetch/eastmoney.js'
import { INDUSTRY_LEVELS } from './data/industry-levels.mjs'
import { connectionOptions } from './kline.js'

const DAYS = 20
const HISTORY = 60
const BACKFILL_DAYS = 20
const CONCURRENCY = 12
// 当日成交额下限（8 亿）：过滤僵尸板块，控制子请求数（约 400~500 个板块）
const MIN_TODAY_AMOUNT = 8e8
// 近5日日均成交额下限（5 亿），过滤极小板块噪声
const MIN_AVG_AMOUNT = 5e8

const DDL =
  'CREATE TABLE IF NOT EXISTS sector_share (' +
  ' trade_date DATE NOT NULL,' +
  ' payload LONGTEXT NOT NULL,' +
  ' updated_at DATETIME NOT NULL,' +
  ' PRIMARY KEY (trade_date)' +
  ') DEFAULT CHARSET=utf8mb4'

const UPSERT =
  'INSERT INTO sector_share (trade_date, payload, updated_at) VALUES ? AS new ' +
  'ON DUPLICATE KEY UPDATE payload=new.payload, updated_at=new.updated_at'

function beijingNow() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ')
}

function dateStr(d) {
  return String(d).slice(0, 10)
}

async function connect(env) {
  const opts = connectionOptions(env)
  if (!opts) throw new Error('未配置数据库连接（HYPERDRIVE 或 DB_* / MYSQL_*）')
  if (opts && typeof opts.uri === 'string') {
    const { uri, ...rest } = opts
    return createConnection(uri, rest)
  }
  return createConnection(opts)
}

function amountMap(bars) {
  const map = new Map()
  for (const bar of bars || []) {
    const d = dateStr(bar.date)
    const amt = Number(bar.amount)
    if (amt > 0) map.set(d, amt)
  }
  return map
}

/** 两市每日成交额（按交易日对齐求和） */
function marketSeries(shBars, szBars) {
  const sh = amountMap(shBars)
  const sz = amountMap(szBars)
  const dates = [...sh.keys()].filter((d) => sz.has(d)).sort()
  return dates.map((d) => ({ date: d, amount: sh.get(d) + sz.get(d) }))
}

/** 最小二乘斜率（每交易日变化量） */
function linearSlope(ys) {
  const n = ys.length
  if (n < 2) return 0
  const mx = (n - 1) / 2
  const my = ys.reduce((a, b) => a + b, 0) / n
  let num = 0
  let den = 0
  for (let i = 0; i < n; i++) {
    num += (i - mx) * (ys[i] - my)
    den += (i - mx) * (i - mx)
  }
  return den ? num / den : 0
}

/** 单项重试：规避上游偶发返回空/断连 */
async function retry(fn, label, min = 1, attempts = 5) {
  for (let i = 0; i < attempts; i++) {
    const v = await fn()
    if (v && (Array.isArray(v) ? v.length >= min : true)) return v
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, 400 * (i + 1)))
  }
  throw new Error(label + ' 取数失败（重试 ' + attempts + ' 次）')
}

/** 基础取数（各项独立重试，规避网络抖动） */
async function fetchBase() {
  const industry = await retry(() => fetchIndustryBoards(), '行业板块列表')
  const concept = await retry(() => fetchConceptBoards(), '概念板块列表')
  const sh = await retry(() => fetchDaily('1.000001', { limit: HISTORY, attempts: 3 }), '上证指数')
  const sz = await retry(() => fetchDaily('0.399001', { limit: HISTORY, attempts: 3 }), '深证指数')
  // 行业只取二级（L2）：一级太粗、三级太细；再按当日成交额过滤控制子请求数
  const activeIndustry = industry.filter(
    (b) => INDUSTRY_LEVELS[b.code]?.level === 2 && Number(b.amount) >= MIN_TODAY_AMOUNT,
  )
  const activeConcept = concept.filter((b) => Number(b.amount) >= MIN_TODAY_AMOUNT)
  return {
    boards: { industry: activeIndustry, concept: activeConcept },
    market: marketSeries(sh.bars, sz.bars),
  }
}

/** 并发拉板块全历史日 K，返回 code → amountMap */
async function fetchBoardHistory(boards) {
  const maps = new Map()
  let cursor = 0
  async function worker() {
    while (cursor < boards.length) {
      const board = boards[cursor++]
      try {
        // 板块数多，单次取数不重试以控制 Workers 子请求总数
        const data = await fetchDaily('90.' + board.code, { limit: HISTORY, attempts: 1 })
        if (data) maps.set(board.code, amountMap(data.bars))
      } catch { /* 单板块失败跳过 */ }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, boards.length) }, () => worker()))
  return maps
}

/** 计算某个板块截至 endIdx 的 20 日占比及趋势指标 */
function boardMetrics(board, amtMap, dates, marketByDate, level) {
  const shares = dates.map((d) => {
    const total = marketByDate.get(d)
    return total > 0 ? ((amtMap.get(d) || 0) / total) * 100 : null
  })
  if (shares.some((v) => v == null || !Number.isFinite(v))) return null

  const tailDates = dates.slice(-5)
  const avgAmount = tailDates.reduce((s, d) => s + (amtMap.get(d) || 0), 0) / tailDates.length
  if (avgAmount < MIN_AVG_AMOUNT) return null

  const latest = shares[shares.length - 1]
  const prev = shares[shares.length - 2]
  const head = shares.slice(0, 5).reduce((a, b) => a + b, 0) / 5
  const tail = shares.slice(-5).reduce((a, b) => a + b, 0) / 5
  let upDays = 0
  for (let i = 1; i < shares.length; i++) if (shares[i] > shares[i - 1]) upDays++

  return {
    code: board.code,
    name: board.name,
    level,
    latest: +latest.toFixed(3),
    prev: +prev.toFixed(3),
    delta: +(latest - prev).toFixed(3),
    tailHeadRatio: head > 0 ? +(tail / head).toFixed(3) : 0,
    slope: +linearSlope(shares).toFixed(4),
    upDays,
    avgAmount: Math.round(avgAmount),
    series: shares.map((v) => +v.toFixed(3)),
  }
}

/** 行业只取二级行业（L2）：一级太粗、三级太细；概念板块 level=0 全取 */
function buildGroup(boards, histMaps, dates, marketByDate, isIndustry) {
  const out = []
  for (const board of boards) {
    const amtMap = histMaps.get(board.code)
    if (!amtMap) continue
    const level = isIndustry ? (INDUSTRY_LEVELS[board.code]?.level || 0) : 0
    if (isIndustry && level !== 2) continue
    const m = boardMetrics(board, amtMap, dates, marketByDate, level)
    if (m) out.push(m)
  }
  out.sort((a, b) => b.latest - a.latest || a.code.localeCompare(b.code))
  return {
    count: out.length,
    boards: out.map((r, i) => ({ rank: i + 1, ...r })),
  }
}

/**
 * 现拉现算并回补最近 N 个交易日（Cron 调用）
 * @returns {Promise<Array>} snapshots 每个日期一个 payload
 */
export async function computeSectorSnapshots(env, opt = {}) {
  const days = Math.max(5, Math.min(60, Number(opt.days) || DAYS))
  const backfill = Math.max(1, Math.min(40, Number(opt.backfill) || BACKFILL_DAYS))
  const generatedAt = beijingNow()

  const base = await fetchBase()
  // 分批模式：只处理 [offset, offset+limit) 范围的板块，规避免费版 Workers 单请求 50 子请求上限
  const offset = Math.max(0, Number(opt.offset) || 0)
  const limit = opt.limit ? Math.max(1, Number(opt.limit)) : null
  if (limit) {
    base.boards.industry = base.boards.industry.slice(offset, offset + limit)
    base.boards.concept = base.boards.concept.slice(offset, offset + limit)
  }
  // 市场序列在 fetchBase 中已按全历史拉齐，对多个日期复用同一份
  const market = base.market
  const need = days + backfill - 1
  if (market.length < need) throw new Error('两市成交额历史不足 ' + need + ' 日')

  const histMaps = {
    industry: await fetchBoardHistory(base.boards.industry),
    concept: await fetchBoardHistory(base.boards.concept),
  }

  const snapshots = []
  const dates = market.map((x) => x.date)
  const marketByDate = new Map(market.map((x) => [x.date, x.amount]))
  // 回补：从最早可算日到最后一日，每个 endIdx 生成一个快照
  const firstEnd = days - 1
  const lastEnd = dates.length - 1
  const startEnd = Math.max(firstEnd, lastEnd - backfill + 1)
  for (let endIdx = startEnd; endIdx <= lastEnd; endIdx++) {
    const slice = dates.slice(endIdx - days + 1, endIdx + 1)
    const industry = buildGroup(base.boards.industry, histMaps.industry, slice, marketByDate, true)
    const concept = buildGroup(base.boards.concept, histMaps.concept, slice, marketByDate, false)
    if (industry.count < 5 && concept.count < 5) continue
    snapshots.push({
      date: dates[endIdx],
      days,
      marketAmount: Math.round(marketByDate.get(dates[endIdx]) || 0),
      generatedAt,
      industry,
      concept,
    })
  }
  if (!snapshots.length) throw new Error('未生成任何有效快照')
  return snapshots
}

/** 合并新旧板块：按 code 去重（新覆盖旧），按 latest 重排 rank/count */
function mergeGroup(oldGroup, newGroup) {
  const map = new Map()
  for (const b of (oldGroup && oldGroup.boards) || []) map.set(b.code, b)
  for (const b of (newGroup && newGroup.boards) || []) map.set(b.code, b)
  const boards = [...map.values()].sort((a, b) => b.latest - a.latest || String(a.code).localeCompare(b.code))
  boards.forEach((b, i) => { b.rank = i + 1 })
  return { count: boards.length, boards }
}

/** 落表（每日一行，payload 存完整行业+概念快照） */
export async function saveSectorSnapshots(env, snapshots, opt = {}) {
  const valid = (snapshots || []).filter(
    (p) => p && p.date && ((p.industry && p.industry.count) || (p.concept && p.concept.count)),
  )
  if (!valid.length) throw new Error('拒绝写入空的板块占比结果')
  const conn = await connect(env)
  try {
    await conn.query(DDL)
    // 分批 merge：读取已有快照，把本批板块合并进去，避免覆盖掉其它批次的板块
    if (opt.merge) {
      const dates = valid.map((p) => p.date)
      const [existing] = await conn.query(
        'SELECT trade_date, payload FROM sector_share WHERE trade_date IN (' +
          dates.map(() => '?').join(',') + ')',
        dates,
      )
      const byDate = new Map(existing.map((r) => [dateStr(r.trade_date), JSON.parse(r.payload)]))
      for (const p of valid) {
        const old = byDate.get(p.date)
        if (old) {
          p.industry = mergeGroup(old.industry, p.industry)
          p.concept = mergeGroup(old.concept, p.concept)
        }
      }
    }
    const rows = valid.map((p) => [p.date, JSON.stringify(p), p.generatedAt || beijingNow()])
    for (let i = 0; i < rows.length; i += 50) {
      await conn.query(UPSERT, [rows.slice(i, i + 50)])
    }
    return rows.length
  } finally {
    try { await conn.end() } catch { /* 忽略关闭异常 */ }
  }
}

/** 读取指定日期快照；不传则读最新 */
export async function readSectorShare(env, date) {
  const conn = await connect(env)
  try {
    await conn.query(DDL)
    let rows
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      ;[rows] = await conn.query('SELECT payload FROM sector_share WHERE trade_date = ?', [date])
    } else {
      ;[rows] = await conn.query('SELECT payload FROM sector_share ORDER BY trade_date DESC LIMIT 1')
    }
    return rows.length ? JSON.parse(rows[0].payload) : null
  } finally {
    try { await conn.end() } catch { /* 忽略关闭异常 */ }
  }
}

/** 可用日期列表（倒序，用于前端日期选择器） */
export async function listSectorDates(env, limit = 60) {
  const conn = await connect(env)
  try {
    await conn.query(DDL)
    const [rows] = await conn.query(
      'SELECT DATE_FORMAT(trade_date, \'%Y-%m-%d\') AS d FROM sector_share ORDER BY trade_date DESC LIMIT ' +
        Math.max(1, Math.min(365, Number(limit) || 60)),
    )
    return rows.map((r) => r.d)
  } finally {
    try { await conn.end() } catch { /* 忽略关闭异常 */ }
  }
}

/**
 * POST /api/sector-share/refresh —— 手动回补（运维用，需 DXX_TOKEN 鉴权）
 * 线上出口 IP 不受本机限频影响，可即时刷新为最新二级行业数据。
 */
export async function handleSectorRefresh(request, env, url) {
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 })
  }
  const token = String(env.DXX_TOKEN || '')
  if (!token || request.headers.get('Authorization') !== 'Bearer ' + token) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const started = Date.now()
  try {
    // 分批模式：?offset=0&limit=40 —— 每次只拉一批板块，merge 到已有快照
    const offset = Number(url && url.searchParams.get('offset')) || 0
    const limit = Number(url && url.searchParams.get('limit')) || 0
    const batched = limit > 0
    const snapshots = await computeSectorSnapshots(env, batched ? { offset, limit } : {})
    const rows = await saveSectorSnapshots(env, snapshots, { merge: batched })
    const last = snapshots[snapshots.length - 1]
    return Response.json({
      ok: true, rows, date: last && last.date,
      industry: last && last.industry.count,
      concept: last && last.concept.count,
      batched, offset, limit,
      elapsedMs: Date.now() - started,
    })
  } catch (err) {
    return Response.json({ ok: false, error: String(err && err.message ? err.message : err) }, { status: 500 })
  }
}

/** GET /api/sector-share —— 只读表内结果；?date= 指定日期 */
export async function handleSectorShare(request, env, url) {
  if (request.method !== 'GET') {
    return new Response('Method Not Allowed', { status: 405 })
  }
  const path = url ? url.pathname : ''
  if (path === '/api/sector-share/dates' || url?.searchParams?.get('dates') === '1') {
    try {
      const dates = await listSectorDates(env)
      return Response.json({ dates }, { headers: { 'Cache-Control': 'public, max-age=600' } })
    } catch (err) {
      return Response.json({ error: String(err && err.message ? err.message : err) }, { status: 500 })
    }
  }
  try {
    const date = url?.searchParams?.get('date') || ''
    const payload = await readSectorShare(env, date)
    if (!payload) {
      return Response.json({ error: '暂无数据，等待每日定时刷新后查看' }, { status: 404 })
    }
    return Response.json(payload, { headers: { 'Cache-Control': 'public, max-age=600' } })
  } catch (err) {
    return Response.json({ error: String(err && err.message ? err.message : err) }, { status: 500 })
  }
}
