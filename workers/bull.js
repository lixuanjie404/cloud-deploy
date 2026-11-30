/**
 * 牛市选股工作台（四步流程）
 *
 * ①定主线：读 sector_share 表（二级行业成交额占比 TOP3，带 slope>0）
 * ②定阶段：qxlive 三指标（涨停家数 ZT / 炸板率 100-PB / 晋级率用东财情绪池跨日配对）
 * ③选标的：每主线拉成分股，按身位/资金/弹性/突破四维打分，每方向 1-2 只
 * ④仓位与兑现：按阶段映射单票/总仓/弹性，末期信号触发降仓
 *
 * 写入只发生在 Cron / 手动 refresh；HTTP 读接口只读 bull_snapshot 表内已有结果。
 * 所有现拉均带失败降级：qxlive 失败仍可用东财情绪池算晋级率；两融失败则资金项不抬分。
 */

import { createConnection } from 'mysql2/promise'
import {
  fetchPool,
  fetchMainFlow,
  fetchBoardStocks,
  fetchFinancing,
  fetchLive,
  fetchDaily,
  stockSecid,
  indexDbCode,
} from './fetch/eastmoney.js'
import { readSectorShare, listSectorDates } from './sector.js'
import { readBarsWithNames } from './store.js'
import {
  computeKlineFactors,
  mktCapPercentile,
  FACTOR_SPEC,
} from './factors.js'
import { connectionOptions } from './kline.js'

const MAX_PICKS_PER_LINE = 2
const MIN_LISTED_DAYS = 60

const DDL =
  'CREATE TABLE IF NOT EXISTS bull_snapshot (' +
  ' trade_date DATE NOT NULL,' +
  ' payload LONGTEXT NOT NULL,' +
  ' updated_at DATETIME NOT NULL,' +
  ' PRIMARY KEY (trade_date)' +
  ') DEFAULT CHARSET=utf8mb4'

const UPSERT =
  'INSERT INTO bull_snapshot (trade_date, payload, updated_at) VALUES ? AS new ' +
  'ON DUPLICATE KEY UPDATE payload=new.payload, updated_at=new.updated_at'

function beijingNow() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ')
}

/** 最近有数据的日期 YYYYMMDD（北京时间），用于情绪池按 date 回拉 */
function recentTradeDate(offsetDays = 0) {
  const d = new Date(Date.now() + 8 * 3600 * 1000 + offsetDays * 86400000)
  return d.toISOString().slice(0, 10).replace(/-/g, '')
}

/** date(YYYY-MM-DD) → YYYYMMDD */
function compactDate(date) {
  return String(date || '').replace(/-/g, '')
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

/** qxlive.series 的值是数组（如 ['226']），取末尾有效值 */
function lastValue(arr) {
  if (!Array.isArray(arr) || !arr.length) return null
  for (let i = arr.length - 1; i >= 0; i--) {
    const v = Number(arr[i])
    if (Number.isFinite(v)) return v
  }
  return null
}

/**
 * ①定主线：从 sector 快照取占比靠前且趋势向上的二级行业 TOP3
 * @param {object} snapshot sector_share 快照（readSectorShare 返回）
 * @returns {Array<{code,name,share,slope,delta,series}>}
 */
export function pickMainlines(snapshot) {
  const boards = (snapshot && snapshot.industry && snapshot.industry.boards) || []
  const rising = boards.filter((b) => Number(b.slope) > 0 && Number(b.latest) > 0)
  const pool = rising.length >= 3 ? rising : boards
  return pool.slice(0, 3).map((b) => ({
    code: b.code,
    name: b.name,
    share: b.latest,
    slope: b.slope,
    delta: b.delta,
    series: b.series,
  }))
}

/**
 * ②定阶段：qxlive + 情绪池聚合三指标并判定阶段
 * @param {object|null} qxlive qxlive.series
 * @param {Array} zt 今日涨停池
 * @param {Array} ztPrev 昨日涨停池（用于晋级率配对）
 * @returns {object} {name,ztCount,zhabanRate,promotionRate,signals,position,qxliveRaw}
 */
export function computeStage(qxlive, zt, ztPrev) {
  const ztCount = lastValue(qxlive && qxlive.ZT)
  const pb = lastValue(qxlive && qxlive.PB)
  const zhabanRate = pb != null ? Math.max(0, 100 - pb) : null
  const ztb = lastValue(qxlive && qxlive.ZTBX)
  const lbb = lastValue(qxlive && qxlive.LBBX)
  const lbHeight = lastValue(qxlive && qxlive.LBGD)

  // 晋级率：昨日涨停池中今日仍在涨停池（连板≥2）的占比
  let promotionRate = null
  if (Array.isArray(ztPrev) && ztPrev.length && Array.isArray(zt)) {
    const todayCodes = new Set(zt.map((x) => x.code))
    const promoted = ztPrev.filter((x) => todayCodes.has(x.code)).length
    promotionRate = (promoted / ztPrev.length) * 100
  }

  const signals = []
  const ztHigh = ztCount != null && ztCount >= 60
  if (ztHigh) signals.push('涨停家数高位')
  if (zhabanRate != null && zhabanRate < 25) signals.push('炸板率低于25%')
  if (promotionRate != null && promotionRate > 40) signals.push('晋级率高于40%')
  if (zhabanRate != null && zhabanRate > 35) signals.push('炸板率高于35%')
  if (promotionRate != null && promotionRate < 30) signals.push('晋级率低于30%')

  let name = '震荡期'
  let single = '10%-15%'
  let total = '5-6成'
  let elasticity = '中弹性'
  let discipline = '主线未明，控制仓位，低吸为主'
  // 主升期：涨停高位 + 炸板率<25% + 晋级率>40%
  if (ztHigh && zhabanRate != null && zhabanRate < 25 && promotionRate != null && promotionRate > 40) {
    name = '主升期'
    single = '20%-30%'
    total = '7-8成'
    elasticity = '高弹性'
    discipline = '主线龙头集中持有，允许高 beta，放量滞涨再减'
  } else if ((zhabanRate != null && zhabanRate > 35) || (promotionRate != null && promotionRate < 30)) {
    name = '扩散/退潮期'
    single = '10%-15%'
    total = '5-6成'
    elasticity = '低弹性'
    discipline = '降弹性、收紧兑现，分批了结涨幅过大标的'
  }

  // 末期信号：炸板率持续高位 + 连板高度回落
  if (zhabanRate != null && zhabanRate > 35 && lbHeight != null && lbHeight <= 3) {
    name = '末期（退潮）'
    single = '不选新标的'
    total = '3成以下'
    elasticity = '防御'
    discipline = '龙头断板放巨量、炸板率高位，空仓或轻仓等待'
    signals.push('末期信号：连板高度回落')
  }

  return {
    name,
    ztCount,
    zhabanRate: zhabanRate != null ? +zhabanRate.toFixed(1) : null,
    promotionRate: promotionRate != null ? +promotionRate.toFixed(1) : null,
    ztb: ztb != null ? +ztb.toFixed(2) : null,
    lbb: lbb != null ? +lbb.toFixed(2) : null,
    lbHeight,
    signals,
    position: { single, total, elasticity, discipline },
    qxliveRaw: qxlive || null,
  }
}

/** 资金分：融资余额增幅 + 10日融资净买入 + 主力净流入 + 成交额占板块比 */
function fundScoreOf(code, fin, mainFlow, stock, boardAmount) {
  let score = 0
  const f = fin.get(code)
  if (f) {
    score += f.balanceGr > 0 ? 1 : 0
    score += f.rzjme10d > 0 ? 1 : 0
  }
  const mf = mainFlow.get(code)
  if (mf != null && mf > 0) score += 1
  const ratio = boardAmount > 0 ? stock.amount / boardAmount : 0
  if (ratio > 0.05) score += 1
  return {
    score,
    balanceGr: f ? +f.balanceGr.toFixed(2) : null,
    rzjme10d: f ? Math.round(f.rzjme10d) : null,
    mainNet: mf != null ? Math.round(mf) : null,
    amountRatio: +ratio.toFixed(4),
  }
}

/**
 * ③选标的：每主线按四维打分，取每方向 1-2 只
 * @param {Array} lines pickMainlines 结果
 * @param {object} ctx {date, ztMap, fin, mainFlow, tableData, names, benchBars, stocksByLine}
 * @returns {Array<object>} 主线 + picks
 */
export async function buildCandidates(lines, ctx) {
  const benchBars = ctx.benchBars || []
  const out = []
  // 表内缺日线的候选票，按代码去重后现拉一次补全因子（最多补 30 只，控制子请求）
  const missingCodes = new Set()
  for (const line of lines) {
    const stocks = (ctx.stocksByLine && ctx.stocksByLine.get(line.code)) || []
    for (const s of stocks) {
      if (!/ST|退/i.test(s.name) && !/^8|^4/.test(s.code) && !(ctx.tableData.get(s.code + '|raw') || []).length) {
        missingCodes.add(s.code)
      }
    }
  }
  const liveBars = new Map()
  const toFetch = [...missingCodes].slice(0, 30)
  await Promise.all(toFetch.map(async (code) => {
    try {
      const data = await fetchDaily(stockSecid(code), { limit: 90, attempts: 1 })
      if (data && data.bars && data.bars.length) liveBars.set(code, data.bars)
    } catch { /* 降级 */ }
  }))
  for (const line of lines) {
    const stocks = (ctx.stocksByLine && ctx.stocksByLine.get(line.code)) || []
    const boardAmount = stocks.reduce((s, x) => s + (x.amount || 0), 0)
    const caps = stocks.map((x) => x.floatMv || x.totalMv || 0).filter((v) => v > 0)
    const candidates = stocks
      .filter((s) => !/ST|退/i.test(s.name) && !/^8|^4/.test(s.code))
      .map((s) => {
        const bars = ctx.tableData.get(s.code + '|raw') || liveBars.get(s.code) || []
        const factors = bars.length >= MIN_LISTED_DAYS && benchBars.length >= MIN_LISTED_DAYS
          ? computeKlineFactors(bars, benchBars)
          : { breakout60: null, std20: null, beta: null }
        const fund = fundScoreOf(s.code, ctx.fin, ctx.mainFlow, s, boardAmount)
        const capPct = mktCapPercentile(s.floatMv || s.totalMv, caps)
        const lianban = ctx.ztMap.get(s.code) || 0
        // 四维打分：身位(2) + 资金(0~4) + 弹性(beta>1.2 且市值中低分位) + 突破(breakout60)
        const score =
          (lianban >= 2 ? 2 : lianban === 1 ? 1 : 0) +
          fund.score +
          (factors.beta != null && factors.beta > FACTOR_SPEC.thresholds.beta ? 1 : 0) +
          (capPct != null && capPct > 0.2 && capPct < 0.7 ? 1 : 0) +
          (factors.breakout60 ? 1 : 0)
        return {
          code: s.code,
          name: ctx.names.get(s.code) || s.name,
          lianban,
          chg: s.chg,
          amount: s.amount,
          floatMv: s.floatMv,
          ...factors,
          mktCapPct: capPct != null ? +capPct.toFixed(3) : null,
          fundScore: fund.score,
          fundDetail: fund,
          score,
        }
      })
      .sort((a, b) => b.score - a.score || (b.lianban - a.lianban))
      .slice(0, MAX_PICKS_PER_LINE)
    out.push({ ...line, picks: candidates })
  }
  return out
}

/**
 * 编排四步生成快照（Cron / refresh 调用）
 * @param {object} env Worker env
 * @param {string} date YYYY-MM-DD（可选，默认最近交易日）
 * @returns {Promise<object>} payload
 */
export async function computeBullSnapshot(env, date) {
  const targetDate = date || recentTradeDate().replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3')
  // ①定主线：读 sector 快照，失败则主线为空但阶段/仓位仍可产出
  let mainlines = []
  let prevDate = ''
  try {
    const sec = await readSectorShare(env, targetDate)
    mainlines = pickMainlines(sec)
    // 昨日交易日从 sector 日期表取（倒序，下一条即前一交易日），避免自然日减 1 落在周末/节假日
    const dates = await listSectorDates(env, 10)
    const idx = dates.indexOf(targetDate)
    if (idx >= 0 && dates[idx + 1]) prevDate = dates[idx + 1]
  } catch (err) {
    console.log('[bull] 主线取数失败', err && err.message)
  }

  // ②定阶段：qxlive + 情绪池（今日/昨日涨停）
  const compact = compactDate(targetDate)
  const [qxlive, zt, ztPrev] = await Promise.all([
    fetchLive().catch(() => null),
    fetchPool('zt', compact).catch(() => []),
    prevDate ? fetchPool('zt', compactDate(prevDate)).catch(() => []) : Promise.resolve([]),
  ])
  const stage = computeStage(qxlive, zt, ztPrev)
  const ztMap = new Map()
  for (const x of zt) ztMap.set(x.code, Number(x.lianban) || 1)

  // ③选标的：融资 + 主力净流入 + 日线因子
  const [fin, mainFlow] = await Promise.all([
    fetchFinancing(targetDate).catch(() => new Map()),
    fetchMainFlow().catch(() => new Map()),
  ])
  // 成分股只拉一次：既用于确定待补全 codes，也供 buildCandidates 复用
  const stocksByLine = new Map()
  const codes = []
  await Promise.all(mainlines.map(async (line) => {
    const stocks = await fetchBoardStocks(line.code, { extended: true })
    stocksByLine.set(line.code, stocks)
    for (const s of stocks) codes.push(s.code)
  }))
  const uniqCodes = [...new Set(codes)].slice(0, 600)

  let tableData = new Map()
  let names = new Map()
  if (uniqCodes.length) {
    try {
      ;({ bars: tableData, names } = await readBarsWithNames(
        env,
        [{ code: indexDbCode('000300'), adjust: 'idx' }, ...uniqCodes.map((c) => ({ code: c, adjust: 'raw' }))],
        uniqCodes,
        90,
      ))
    } catch { /* 表不可读则空 */ }
  }
  const benchBars = tableData.get(indexDbCode('000300') + '|idx') || []

  const withPicks = await buildCandidates(mainlines, {
    date: targetDate, zt, ztMap, fin, mainFlow, tableData, names, benchBars, stocksByLine,
  })

  return {
    date: targetDate,
    generatedAt: beijingNow(),
    stage,
    position: stage.position,
    mainlines: withPicks,
  }
}

/** 落表（每日一行，payload 存完整四步快照） */
export async function saveBullSnapshot(env, payload) {
  if (!payload || !payload.date || !Array.isArray(payload.mainlines)) {
    throw new Error('拒绝写入空的选股快照')
  }
  const conn = await connect(env)
  try {
    await conn.query(DDL)
    await conn.query(UPSERT, [[[payload.date, JSON.stringify(payload), payload.generatedAt || beijingNow()]]])
    return 1
  } finally {
    try { await conn.end() } catch { /* 忽略关闭异常 */ }
  }
}

/** 读取指定日期快照；不传取最新 */
export async function readBullSnapshot(env, date) {
  const conn = await connect(env)
  try {
    await conn.query(DDL)
    let rows
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      ;[rows] = await conn.query('SELECT payload FROM bull_snapshot WHERE trade_date = ?', [date])
    } else {
      ;[rows] = await conn.query('SELECT payload FROM bull_snapshot ORDER BY trade_date DESC LIMIT 1')
    }
    return rows.length ? JSON.parse(rows[0].payload) : null
  } finally {
    try { await conn.end() } catch { /* 忽略关闭异常 */ }
  }
}

/** 可用日期列表 */
export async function listBullDates(env, limit = 60) {
  const conn = await connect(env)
  try {
    await conn.query(DDL)
    const [rows] = await conn.query(
      'SELECT DATE_FORMAT(trade_date, \'%Y-%m-%d\') AS d FROM bull_snapshot ORDER BY trade_date DESC LIMIT ' +
        Math.max(1, Math.min(365, Number(limit) || 60)),
    )
    return rows.map((r) => r.d)
  } finally {
    try { await conn.end() } catch { /* 忽略关闭异常 */ }
  }
}

/** GET /api/bull/overview?date= */
export async function handleBullOverview(request, env, url) {
  if (request.method !== 'GET') return new Response('Method Not Allowed', { status: 405 })
  try {
    const payload = await readBullSnapshot(env, url?.searchParams?.get('date') || '')
    if (!payload) return Response.json({ error: '暂无数据，等待每日定时刷新后查看' }, { status: 404 })
    return Response.json(payload, { headers: { 'Cache-Control': 'public, max-age=600' } })
  } catch (err) {
    return Response.json({ error: String(err && err.message ? err.message : err) }, { status: 500 })
  }
}

/** GET /api/bull/dates */
export async function handleBullDates(request, env) {
  if (request.method !== 'GET') return new Response('Method Not Allowed', { status: 405 })
  try {
    return Response.json({ dates: await listBullDates(env) }, { headers: { 'Cache-Control': 'public, max-age=600' } })
  } catch (err) {
    return Response.json({ error: String(err && err.message ? err.message : err) }, { status: 500 })
  }
}

/** POST /api/bull/refresh —— 手动重算（Bearer DXX_TOKEN） */
export async function handleBullRefresh(request, env) {
  if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 })
  const token = String(env.DXX_TOKEN || '')
  if (!token || request.headers.get('Authorization') !== 'Bearer ' + token) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const started = Date.now()
  try {
    const payload = await computeBullSnapshot(env)
    await saveBullSnapshot(env, payload)
    return Response.json({
      ok: true,
      date: payload.date,
      stage: payload.stage.name,
      mainlines: payload.mainlines.length,
      picks: payload.mainlines.reduce((s, l) => s + l.picks.length, 0),
      elapsedMs: Date.now() - started,
    })
  } catch (err) {
    return Response.json({ ok: false, error: String(err && err.message ? err.message : err) }, { status: 500 })
  }
}
