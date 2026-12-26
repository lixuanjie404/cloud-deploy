/**
 * 分时量能接口（Cloudflare Workers）
 *
 *   GET /api/intraday/amount
 *   GET /api/intraday/stock/:code   个股分时（现价/均价/昨收/分钟量）
 *                                  ?days=1-5 连续多日分时（默认 1；多日时逐日昨收见响应 days）
 *
 * 返回「沪深两市合计」的分时成交额（口径：昨日量能 14421 亿 = 上证 6427.52 + 深证 7993.x）。
 * 单市数据不足以代表「量」，所以这里固定合并两个市场，不再支持单代码查询。
 * 除当日累计曲线外，同时返回上一交易日的分时累计（prevDay），供页面画「昨日同期」对照曲线。
 *
 * 数据源：东方财富分时接口（Worker 侧转发，带 UA/Referer 与一次重试）；
 * 上一交易日全天成交额与上一交易日分时均取自东方财富（前者日线接口，后者 push2his 多日分时）。
 */

import { createConnection } from 'mysql2/promise'
import { connectionOptions } from './kline.js'
import { getAmountProfile, forecastAt } from './forecast.js'
import { fetchMarketBreadth } from './fetch/eastmoney.js'

const EM = 'https://push2.eastmoney.com/api/qt/stock/trends2/get'
const EM_HIS = 'https://push2his.eastmoney.com/api/qt/stock/trends2/get'
const EM_DAILY = 'https://push2his.eastmoney.com/api/qt/stock/kline/get'
const MARKETS = [
  { secid: '1.000001', name: '上证指数' },
  { secid: '0.399001', name: '深证成指' },
]
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'

function json(body, status = 200, cache = 'no-store') {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cache,
      'Access-Control-Allow-Origin': '*',
    },
  })
}

/** 上游偶发 502/断连：双节点轮换 + 退避重试，重试绕过 CF 缓存避免命中缓存的错误响应 */
async function fetchWithRetry (url, init, attempts) {
  const total = attempts || 4
  let lastErr = null
  for (let i = 0; i < total; i++) {
    try {
      // push2 偶发 502；push2his 提供同一 trends2/kline 接口（单日含竞价段），可作备节点
      const target = i % 2 === 0 ? url : url.replace('push2.eastmoney.com', 'push2his.eastmoney.com')
      // 重试要绕过 CF 缓存，但 cf.cacheTtl 与 cache:'no-store' 不能共存（CF 直接抛错），
      // 所以重试时去掉 cf 配置，仅保留 no-store 走实时请求。
      let reqInit = init
      if (i > 0) {
        const { cf, ...rest } = init
        reqInit = { ...rest, cache: 'no-store' }
      }
      const res = await fetch(target, reqInit)
      if (res.ok) return res
      lastErr = new Error('上游返回 ' + res.status)
      // cacheEverything 会把 502 一并缓存，清掉避免后续请求持续命中错误响应
      try { await caches.default.delete(url) } catch {}
    } catch (err) {
      lastErr = err
    }
    if (i < total - 1) await new Promise((r) => setTimeout(r, 300 * (i + 1)))
  }
  throw lastErr || new Error('上游请求失败')
}

/** 一行样例：2026-10-22 09:30,3714.48,3714.48,3714.48,3714.48,3228780,5179731200.00,3715.890 */
function parseTrends (rows) {
  const byDate = new Map()
  for (const row of rows) {
    const parts = String(row).split(',')
    if (parts.length < 7) continue
    const stamp = parts[0].trim()
    const space = stamp.indexOf(' ')
    if (space < 0) continue
    const date = stamp.slice(0, space)
    const time = stamp.slice(space + 1, space + 6)
    const amount = Number(parts[6])
    if (!Number.isFinite(amount)) continue
    if (!byDate.has(date)) byDate.set(date, [])
    byDate.get(date).push({ time, amount: Number((amount / 1e8).toFixed(3)) })
  }

  const days = []
  for (const [date, points] of byDate) {
    let sum = 0
    const cumulative = points.map((p) => {
      sum += p.amount
      return Number(sum.toFixed(2))
    })
    days.push({ date, times: points.map((p) => p.time), minutes: points.map((p) => p.amount), cumulative })
  }
  days.sort((a, b) => (a.date < b.date ? -1 : 1))
  return days
}

async function fetchMarketIntraday (secid) {
  const target = EM +
    '?secid=' + encodeURIComponent(secid) +
    '&fields1=f1,f2,f3,f4,f5,f6,f7,f8' +
    '&fields2=f51,f52,f53,f54,f55,f56,f57,f58' +
    '&ndays=1&iscr=0'

  const res = await fetchWithRetry(target, {
    headers: {
      'User-Agent': UA,
      Referer: 'https://quote.eastmoney.com/',
      Accept: 'application/json,text/plain,*/*',
    },
    cf: { cacheTtl: 20, cacheEverything: true },
  })
  if (!res.ok) throw new Error(`上游返回 ${res.status}`)

  const payload = await res.json()
  const rows = payload && payload.data && payload.data.trends
  if (!Array.isArray(rows) || !rows.length) throw new Error('上游无分时数据')
  return parseTrends(rows)
}

/** 上一交易日的全天成交额（亿） */
async function fetchPrevDayTotal (secid, todayDate) {
  const target = EM_DAILY +
    '?secid=' + encodeURIComponent(secid) +
    '&fields1=f1,f2,f3,f4,f5,f6' +
    '&fields2=f51,f52,f53,f54,f55,f56,f57' +
    '&klt=101&fqt=0&lmt=2&end=20500101'

  const res = await fetchWithRetry(target, {
    headers: { 'User-Agent': UA, Referer: 'https://quote.eastmoney.com/' },
    cf: { cacheTtl: 300, cacheEverything: true },
  })
  if (!res.ok) return null

  const daily = await res.json()
  const list = (daily && daily.data && daily.data.klines) || []
  const prior = list.filter((row) => String(row).slice(0, 10) !== todayDate)
  const pick = prior.length ? prior[prior.length - 1] : null
  if (!pick) return null

  const cols = String(pick).split(',')
  const amt = Number(cols[6])
  if (!Number.isFinite(amt) || cols[0] === todayDate) return null
  return { date: cols[0], total: Number((amt / 1e8).toFixed(2)) }
}

/**
 * 上一交易日的分时累计，用于画「昨日同期」对照曲线。
 * 多日分时只能在 push2his 拿到（push2 无论 ndays 都只回当日），故 ndays=2 取回最近两个交易日，
 * 再按日期挑出最新且早于今日的那一天。
 *
 * 注意 todayDate 传的是**当日数据所属日期**（latestDate），不是浏览器当天的日历日期：
 * 周末/假期上游返回的是最近一个交易日的全天数据，若按日历当天过滤，基准会挑到数据当天自己，
 * 出现「今日与昨日完全重合、增幅恒为 0」的错误对照。
 */
async function fetchPrevDayIntraday (secid, todayDate) {
  const target = EM_HIS +
    '?secid=' + encodeURIComponent(secid) +
    '&fields1=f1,f2,f3,f4,f5,f6,f7,f8' +
    '&fields2=f51,f52,f53,f54,f55,f56,f57,f58' +
    '&ndays=2&iscr=0'

  const res = await fetchWithRetry(target, {
    headers: {
      'User-Agent': UA,
      Referer: 'https://quote.eastmoney.com/',
      Accept: 'application/json,text/plain,*/*',
    },
    cf: { cacheTtl: 300, cacheEverything: true },
  })
  if (!res.ok) throw new Error(`上游返回 ${res.status}`)

  const payload = await res.json()
  const rows = payload && payload.data && payload.data.trends
  if (!Array.isArray(rows) || !rows.length) throw new Error('上游无分时数据')

  // parseTrends 按日期升序返回，取最新且早于今日的一天
  const days = parseTrends(rows)
  const prior = days.filter((d) => d.date < todayDate)
  return prior.length ? prior[prior.length - 1] : null
}

async function withMysql (env, fn) {
  const opts = connectionOptions(env)
  if (!opts) throw new Error('未配置数据库')
  // 直连模式返回 { uri, ssl, ... }：uri 必须作为 createConnection 首参，否则 mysql2 不认 uri 键（连到默认 localhost）
  const { uri, ...rest } = opts
  const conn = await (uri ? createConnection(uri, rest) : createConnection(opts))
  try { return await fn(conn) } finally { try { await conn.end() } catch {} }
}

function secidFor (code) {
  // 沪市 6 开头走市场 1；深市 0/3、北交所 4/8/92 开头走市场 0
  if (/^6\d{5}$/.test(code)) return '1.' + code
  return '0.' + code
}

/** 近 N 个交易日的日线收盘（升序），供多日分时逐日昨收 */
async function fetchDailyCloses (secid, lmt) {
  const target = EM_DAILY +
    '?secid=' + encodeURIComponent(secid) +
    '&fields1=f1,f2,f3,f4,f5,f6' +
    '&fields2=f51,f52,f53,f54,f55,f56,f57' +
    '&klt=101&fqt=0&lmt=' + lmt + '&end=20500101'

  const res = await fetchWithRetry(target, {
    headers: { 'User-Agent': UA, Referer: 'https://quote.eastmoney.com/' },
    cf: { cacheTtl: 300, cacheEverything: true },
  })
  if (!res.ok) return []

  const daily = await res.json()
  const list = (daily && daily.data && daily.data.klines) || []
  return list
    .map(function (row) {
      const cols = String(row).split(',')
      return { date: cols[0], close: Number(cols[2]) }
    })
    .filter(function (d) { return Number.isFinite(d.close) })
}

/**
 * 指定代码的分时走势（含集合竞价）
 *
 * 东方财富 trends2 加 iscr=1 才会把 09:15-09:25 的竞价虚拟撮合价一并返回：
 *   09:15-09:25  11 个点，成交量为 0，均价锚在昨收
 *   09:26        带 9:25 的撮合成交量（上游把它记在这一分钟）
 *   09:27-09:30  无成交的占位点，价格恒定
 *   09:31 起     连续竞价
 * 前端据此用 auction 标记画出竞价区，并在竞价段断开均价线。
 */
async function stockIntraday (env, code, url) {
  if (!/^\d{6}$/.test(code)) return json({ ok: false, error: '代码需为 6 位数字' }, 400)

  // days=1 当日分时（含集合竞价）；days=2-5 连续多日分时。
  // 注意：ndays>1 上游不返回竞价段（含当日），每天从 09:30 到 15:00 首尾相接；
  // 且多日只能在 push2his 拿到（push2 无论 ndays 都只回当日）。
  let days = 1
  const daysParam = parseInt(url && url.searchParams.get('days'), 10)
  if (Number.isFinite(daysParam)) days = Math.min(5, Math.max(1, daysParam))

  const secid = secidFor(code)
  const target = (days > 1 ? EM_HIS : EM) +
    '?secid=' + encodeURIComponent(secid) +
    '&fields1=f1,f2,f3,f4,f5,f6,f7,f8' +
    '&fields2=f51,f52,f53,f54,f55,f56,f57,f58' +
    '&ndays=' + days + '&iscr=1'

  let res
  try {
    res = await fetchWithRetry(target, {
      headers: {
        'User-Agent': UA,
        Referer: 'https://quote.eastmoney.com/',
        Accept: 'application/json,text/plain,*/*',
      },
      cf: { cacheTtl: 20, cacheEverything: true },
    })
  } catch (err) {
    return json({ ok: false, error: `上游请求失败：${err.message}` }, 502)
  }
  if (!res.ok) return json({ ok: false, error: `上游返回 ${res.status}` }, 502)

  let payload
  try { payload = await res.json() } catch { return json({ ok: false, error: '上游返回非 JSON' }, 502) }

  const rows = payload && payload.data && payload.data.trends
  if (!Array.isArray(rows) || !rows.length) return json({ ok: false, error: `未找到 ${code} 的分时数据` }, 404)

  const preClose = payload.data.preClose != null ? Number(payload.data.preClose) : null

  // 按时间判定竞价段，不写死下标，上游某天缺点也不会错位
  let auctionEnd = -1
  const points = rows.map(function (row, i) {
    const parts = String(row).split(',')
    const stamp = parts[0].trim()
    const space = stamp.indexOf(' ')
    const date = space >= 0 ? stamp.slice(0, space) : ''
    const time = space >= 0 ? stamp.slice(space + 1, space + 6) : stamp
    const auction = time >= '09:15' && time <= '09:25'
    if (auction) auctionEnd = i
    return {
      date,
      time,
      price: Number(parts[2]),
      avg: Number(parts[7]),
      volume: Number(parts[5]),
      auction,
    }
  })

  // 多日分时：逐日昨收（前一交易日收盘价），前端按日着色成交量/算涨跌
  let dayMeta = []
  if (days > 1) {
    try {
      const closes = await fetchDailyCloses(secid, 10)
      const seen = [...new Set(points.map(function (p) { return p.date }))].sort()
      dayMeta = seen.map(function (d) {
        const idx = closes.findIndex(function (c) { return c.date === d })
        return { date: d, preClose: idx > 0 ? closes[idx - 1].close : null }
      })
    } catch { dayMeta = [] }
  }

  // 中文名优先从本地 MySQL stock_list 回查；查不到不影响主图
  let name = null
  try {
    name = await withMysql(env, async (conn) => {
      const [rows2] = await conn.query('SELECT name FROM stock_list WHERE code = ?', [code])
      return rows2.length ? rows2[0].name : null
    })
  } catch { name = null }

  return json(
    {
      ok: true,
      code,
      name,
      preClose,
      auctionEnd,
      days: dayMeta,
      updatedAt: new Date().toISOString(),
      points,
    },
    200,
    'public, max-age=20, s-maxage=30',
  )
}

/** GET /api/intraday/breadth —— 沪深两市涨跌家数当前快照（东方财富指数 f104/f105/f106）
 *  880005 视图数据源；短线侠 getLiveByStrong 已弃用，改走东财快照。
 *  快照只有当前值，前端按分钟累积采样画当日走势线，故带上 date（北京时间日历日）供跨日重置。 */
async function breadth(url) {
  const b = await fetchMarketBreadth()
  if (!b.ok) {
    return json({ ok: false, error: '涨跌家数快照不可用' }, 502)
  }
  const date = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
  return json({ ok: true, up: b.up, down: b.down, flat: b.flat, date, source: 'eastmoney' }, 200, 'public, max-age=30, s-maxage=60')
}

export async function handleIntradayRequest (request, env, url) {
  if (request.method !== 'GET') return json({ ok: false, error: '仅支持 GET' }, 405)

  const stockMatch = url.pathname.match(/^\/api\/intraday\/stock\/([^/]+)$/)
  if (stockMatch) return stockIntraday(env, decodeURIComponent(stockMatch[1]), url)

  if (url.pathname === '/api/intraday/breadth') {
    return breadth(url)
  }

  if (!url.pathname.startsWith('/api/intraday/amount')) {
    return json({ ok: false, error: '用法：/api/intraday/amount、/api/intraday/stock/:code、/api/intraday/breadth' }, 404)
  }

  let marketDays
  try {
    marketDays = await Promise.all(MARKETS.map((m) => fetchMarketIntraday(m.secid)))
  } catch (err) {
    return json({ ok: false, error: `上游请求失败：${err.message}` }, 502)
  }

  // 基准 = 两个市场里最新的日期（正常情况下两者相同）
  const latestDate = marketDays
    .map((d) => (d.length ? d[d.length - 1].date : ''))
    .sort()
    .pop()

  // 按时间对齐后逐分钟求和
  const buckets = new Map()
  marketDays.forEach((days) => {
    const day = days.find((d) => d.date === latestDate)
    if (!day) return
    day.times.forEach((time, i) => {
      if (!buckets.has(time)) buckets.set(time, 0)
      buckets.set(time, buckets.get(time) + day.minutes[i])
    })
  })

  const times = [...buckets.keys()].sort()
  let sum = 0
  const minutes = times.map((t) => {
    sum += buckets.get(t)
    return Number(sum.toFixed(2))
  })
  const cumulative = minutes.map((v) => Number(v.toFixed(2)))

  let prevTotal = null
  let prevDate = null
  try {
    const prevs = await Promise.all(MARKETS.map((m) => fetchPrevDayTotal(m.secid, latestDate)))
    const valid = prevs.filter((p) => p && p.total != null)
    if (valid.length === MARKETS.length) {
      prevDate = valid[0].date
      prevTotal = Number(valid.reduce((s, p) => s + p.total, 0).toFixed(2))
    }
  } catch {
    // 参照值取不到不影响主图
  }

  // 昨日同期曲线：两市场各取上一交易日分时，按时间对齐后逐分钟求和
  let prevDay = null
  try {
    const prevs = await Promise.all(MARKETS.map((m) => fetchPrevDayIntraday(m.secid, latestDate)))
    const valid = prevs.filter((p) => p && p.cumulative && p.cumulative.length)
    if (valid.length === MARKETS.length && valid.every((p) => p.date === valid[0].date)) {
      const buckets = new Map()
      valid.forEach((day) => {
        day.times.forEach((time, i) => {
          if (!buckets.has(time)) buckets.set(time, 0)
          buckets.set(time, buckets.get(time) + day.minutes[i])
        })
      })

      const prevTimes = [...buckets.keys()].sort()
      let prevSum = 0
      prevDay = {
        date: valid[0].date,
        times: prevTimes,
        cumulative: prevTimes.map((t) => {
          prevSum += buckets.get(t)
          return Number(prevSum.toFixed(2))
        }),
      }
    }
  } catch {
    // 昨日曲线取不到不影响今日主图，页面按无对照降级
  }

  // 全天成交额预测：按当前时刻的「历史同刻比率」实时推算。
  // 剖面只依赖已收盘的历史日、按日期缓存，盘中每次只是一次乘法，随页面轮询实时重算。
  let forecast = null
  try {
    const profile = await getAmountProfile()
    forecast = forecastAt(profile, times[times.length - 1], cumulative[cumulative.length - 1])
  } catch {
    // 预测取不到不影响主图与昨日对照曲线
  }

  return json(
    {
      ok: true,
      code: 'sh000001+sz399001',
      name: '沪深两市',
      updatedAt: new Date().toISOString(),
      prevTotal,
      prevDate,
      prevDay,
      forecast,
      days: [{ date: latestDate, times, minutes, cumulative }],
    },
    200,
    'public, max-age=20, s-maxage=30',
  )
}
