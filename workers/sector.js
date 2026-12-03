/**
 * 行业/概念板块成交额占比（当日快照 + 历史累积趋势）
 *
 * 口径（2026-12 改为当日快照方案）：
 *   - 板块成交额：东财板块列表 clist 的 f6（当日成交额，元），只拉当日、不回拉历史日K
 *   - 全市场成交额：上证 1.000001 + 深证 0.399001 当日日K amount 之和（沿用两市合计口径，不变）
 *   - 占比 = 板块当日成交额 / 两市当日成交额 × 100%
 *   - 趋势 series/delta/slope/upDays：由本表已存的历史快照逐日累积，不再向数据源回拉历史
 *
 * 快照结构（每日一行，按 trade_date 主键）：
 *   { date, days, marketAmount, generatedAt,
 *     industry: { count, boards: [...] },   // 仅二级行业（level=2）
 *     concept:  { count, boards: [...] } }  // 概念板块
 *
 * Cron 每日收盘后调用一次：取当日 → 读上一快照拼趋势 → upsert 当日一行。
 * HTTP 读接口只读表内已有结果，不阻塞现拉。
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
// 当日成交额下限（8 亿）：过滤僵尸板块，避免噪声进入占比榜
const MIN_TODAY_AMOUNT = 8e8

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

/**
 * 只拉当日数据：板块当日成交额（clist f6）+ 两市当日成交额（指数当日日K）
 * @returns {Promise<{date,marketAmount,boards:{industry:Array,concept:Array}}>}
 */
async function fetchTodayBase() {
  const industry = await retry(() => fetchIndustryBoards(), '行业板块列表')
  const concept = await retry(() => fetchConceptBoards(), '概念板块列表')
  // 分母口径不变：上证 + 深证两市合计；只取最新一根日K（当日），不回拉历史
  const sh = await retry(() => fetchDaily('1.000001', { limit: 2, attempts: 3 }), '上证指数')
  const sz = await retry(() => fetchDaily('0.399001', { limit: 2, attempts: 3 }), '深证指数')
  const shLast = sh && sh.bars[sh.bars.length - 1]
  const szLast = sz && sz.bars[sz.bars.length - 1]
  if (!shLast || !szLast) throw new Error('两市指数当日行情缺失')
  if (shLast.date !== szLast.date) throw new Error('两市指数日期不一致: ' + shLast.date + ' / ' + szLast.date)
  const marketAmount = Number(shLast.amount) + Number(szLast.amount)
  if (!(marketAmount > 0)) throw new Error('两市当日成交额异常')

  // 行业只取二级（L2）：一级太粗、三级太细；按当日成交额过滤控制噪声
  const activeIndustry = industry.filter(
    (b) => INDUSTRY_LEVELS[b.code]?.level === 2 && Number(b.amount) >= MIN_TODAY_AMOUNT,
  )
  const activeConcept = concept.filter((b) => Number(b.amount) >= MIN_TODAY_AMOUNT)
  return {
    date: dateStr(shLast.date),
    marketAmount,
    boards: { industry: activeIndustry, concept: activeConcept },
  }
}

/** 读取指定日期之前最近的一行快照（用于拼接历史趋势） */
async function readPrevSnapshot(env, beforeDate) {
  const conn = await connect(env)
  try {
    await conn.query(DDL)
    const [rows] = await conn.query(
      'SELECT payload FROM sector_share WHERE trade_date < ? ORDER BY trade_date DESC LIMIT 1',
      [beforeDate],
    )
    return rows.length ? JSON.parse(rows[0].payload) : null
  } finally {
    try { await conn.end() } catch { /* 忽略关闭异常 */ }
  }
}

/** 由历史 series + 当日占比计算趋势指标 */
function metricsOf(board, series, level) {
  const latest = series[series.length - 1]
  const prev = series.length >= 2 ? series[series.length - 2] : latest
  const headLen = Math.min(5, series.length)
  const tailLen = Math.min(5, series.length)
  const head = series.slice(0, headLen).reduce((a, b) => a + b, 0) / headLen
  const tail = series.slice(-tailLen).reduce((a, b) => a + b, 0) / tailLen
  let upDays = 0
  for (let i = 1; i < series.length; i++) if (series[i] > series[i - 1]) upDays++
  return {
    code: board.code,
    name: board.name,
    level,
    latest: +latest.toFixed(3),
    prev: +prev.toFixed(3),
    delta: +(latest - prev).toFixed(3),
    tailHeadRatio: head > 0 ? +(tail / head).toFixed(3) : 0,
    slope: +linearSlope(series).toFixed(4),
    upDays,
    avgAmount: Math.round(Number(board.amount) || 0), // 当日成交额（元）
    series: series.map((v) => +v.toFixed(3)),
  }
}

/**
 * 构造单组榜单：当日占比 + 从上一快照拼接的历史趋势
 * @param {Array} boards 当日活跃板块（含当日成交额 amount）
 * @param {number} marketAmount 两市当日成交额
 * @param {object} prevGroup 上一快照的对应分组（industry/concept）
 */
function buildGroup(boards, marketAmount, prevGroup, isIndustry) {
  const prevBoards = new Map()
  for (const b of (prevGroup && prevGroup.boards) || []) prevBoards.set(b.code, b)
  const out = []
  for (const board of boards) {
    if (!(marketAmount > 0)) continue
    const latest = (Number(board.amount) / marketAmount) * 100
    if (!Number.isFinite(latest) || latest <= 0) continue
    const level = isIndustry ? (INDUSTRY_LEVELS[board.code]?.level || 0) : 0
    if (isIndustry && level !== 2) continue
    const prev = prevBoards.get(board.code)
    const hist = Array.isArray(prev && prev.series) ? prev.series.slice(-(DAYS - 1)) : []
    const series = hist.concat([latest])
    out.push(metricsOf(board, series, level))
  }
  out.sort((a, b) => b.latest - a.latest || String(a.code).localeCompare(b.code))
  return {
    count: out.length,
    boards: out.map((r, i) => ({ rank: i + 1, ...r })),
  }
}

/**
 * 当日取数并生成一行快照（Cron 调用）
 * @returns {Promise<Array>} 长度为 1 的 snapshots
 */
export async function computeSectorSnapshots(env, opt = {}) {
  const generatedAt = beijingNow()
  const base = await fetchTodayBase()
  const prev = await readPrevSnapshot(env, base.date)
  const industry = buildGroup(base.boards.industry, base.marketAmount, prev && prev.industry, true)
  const concept = buildGroup(base.boards.concept, base.marketAmount, prev && prev.concept, false)
  if (industry.count < 5 && concept.count < 5) throw new Error('当日有效板块不足，拒绝写入')
  return [{
    date: base.date,
    days: DAYS,
    marketAmount: Math.round(base.marketAmount),
    generatedAt,
    industry,
    concept,
  }]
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
 * POST /api/sector-share/refresh —— 手动触发当日快照（运维用，需 DXX_TOKEN 鉴权）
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
    const snapshots = await computeSectorSnapshots(env)
    const rows = await saveSectorSnapshots(env, snapshots)
    const last = snapshots[snapshots.length - 1]
    return Response.json({
      ok: true, rows, date: last && last.date,
      industry: last && last.industry.count,
      concept: last && last.concept.count,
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
