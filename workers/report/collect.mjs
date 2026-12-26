/**
 * 收盘日报 · 取数编排
 *
 * 交易日判定先行（上证日K最后一根 === 当日），通过后并行取数；
 * 每路独立 try/catch，单路失败不阻断（对应 section 标 ok:false，日报该段显示 --）。
 *
 * 数据源与降级见《收盘日报-钉钉推送-设计.md》§3、§7.6。
 */

import {
  fetchDaily,
  fetchPool,
  fetchQuoteList,
  fetchAllAChanges,
  fetchMarketBreadth,
  fetchIndustryBoards,
  fetchConceptBoards,
  stockSecid,
  fetchLiveSnapshot,
  fetchKaipanStockRows,
} from '../fetch/eastmoney.js'
import { fetchBillboard, fetchSeats } from '../fetch/lhb.js'
import { readSectorShare } from '../sector.js'
import { readHotStocks } from '../store.js'
import { readTodayAnalysisEvents } from './store.mjs'

/** 展示用指数（与设计 §3 一致） */
const INDEX_SECIDS = ['1.000001', '0.399001', '0.399006', '1.000300']

async function settle(fn) {
  try {
    return await fn()
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) }
  }
}

/** 北京时间 YYYY-MM-DD → YYYYMMDD（情绪池接口入参） */
function yyyymmdd(date) {
  return String(date).replace(/-/g, '')
}

/**
 * 交易日判定 + 上证/深证日K（近 2 根：当日成交额、昨日成交额、涨跌幅基数）
 * @returns {Promise<{tradingDay:boolean, sh:object|null, sz:object|null}>}
 */
async function gateAndIndexAmounts(date) {
  // 注意：push2his beg=0 是从历史最早处返回，limit 必须取够长度再用末两根（直接 limit:2 会拿到 1990 年的数据）
  const [sh, sz] = await Promise.all([
    settle(() => fetchDaily('1.000001', { limit: 12, attempts: 3 })),
    settle(() => fetchDaily('0.399001', { limit: 12, attempts: 3 })),
  ])
  // push2his 忽略 lmt、返回全历史；在末尾若干根里找目标日期那一根（兼容 cron 当日与手动回补历史日）
  const pick = (res) => {
    const bars = res && res.bars && res.bars.length ? res.bars.slice(-15) : []
    const i = bars.findIndex((b) => b.date === date)
    if (i < 0) return null
    const last = bars[i]
    const prev = i > 0 ? bars[i - 1] : null
    return {
      date: last.date,
      close: last.close,
      amount: last.amount,
      prevClose: prev ? prev.close : null,
      prevAmount: prev ? prev.amount : null,
    }
  }
  const shLast = sh && pick(sh)
  const szLast = sz && pick(sz)
  const tradingDay = !!(shLast && szLast)
  // 上一交易日：从上证日K序列里取目标日前一根（比自然日回退准，节假日自动跳过）
  let prevDate = null
  if (tradingDay && sh && Array.isArray(sh.bars)) {
    const idx = sh.bars.findIndex((b) => b.date === date)
    if (idx > 0) prevDate = sh.bars[idx - 1].date
  }
  return {
    tradingDay,
    sh: shLast,
    sz: szLast,
    prevDate,
    gateError: !tradingDay
      ? {
        sh: (sh && sh.error) || (sh && sh.bars && sh.bars.length ? `末根 ${sh.bars[sh.bars.length - 1].date}，未找到 ${date}` : '无数据'),
        sz: (sz && sz.error) || (sz && sz.bars && sz.bars.length ? `末根 ${sz.bars[sz.bars.length - 1].date}` : '无数据'),
      }
      : null,
  }
}

/**
 * 并行采集日报全部原始数据
 * @param {object} env
 * @param {string} date YYYY-MM-DD
 * @returns {Promise<object>} 各 section 带 ok 标记的原始数据集合
 */
export async function collect(env, date) {
  const gate = await gateAndIndexAmounts(date)

  // 交易日判定失败即退出，不浪费子请求（手动 force 场景由调用方自行处理）
  const rest = gate.tradingDay
    ? await Promise.all([
      settle(() => fetchQuoteList(INDEX_SECIDS)),
      settle(() => fetchAllAChanges()),
      settle(() => Promise.all([fetchPool('zt', yyyymmdd(date)), fetchPool('dt', yyyymmdd(date)), fetchPool('zb', yyyymmdd(date))])),
      settle(() => fetchPool('zt', yyyymmdd(gate.prevDate || prevTradeDateGuess(date)))),
      settle(async () => {
        // readSectorShare 抛异常（如库不可达）不能阻断 liveSectorFallback：各自接错
        const snap = await readSectorShare(env, date).catch(() => null)
        return snap || liveSectorFallback()
      }),
      settle(() => readHotStocks(env)),
      settle(() => fetchBillboard(date)),
      settle(() => fetchSeats(date)),
      collectSnapshot(),
      settle(() => readTodayAnalysisEvents(env, date)),
    ])
    : new Array(10).fill(null)

  const [quotes, breadth, pools, poolsPrev, sectors, hot, lhb, seats, snapshot, events] = rest

  // 涨跌家数回退链：clist 被截断/不可达 → 指数快照 f104/f105/f106（东财沪深两市场合计）
  // → duanxianxia 快照 SZ/XD（渲染时标注来源）
  let breadthOut = breadth || { ok: false, error: '未取数', chg: new Map() }
  let ibDebug = 'skip'
  if (!breadthOut.ok) {
    const ib = await settle(() => fetchMarketBreadth())
    ibDebug = ib && ib.ok ? 'ok' : `fail:${(ib && ib.error) || 'no-data'}`
    if (ib && ib.ok) {
      breadthOut = {
        ok: true,
        source: 'eastmoney-index',
        up: ib.up,
        down: ib.down,
        flat: ib.flat,
        chg: new Map(),
        fallbackReason: breadthOut.error || '',
      }
    }
  }
  if (!breadthOut.ok && snapshot && snapshot.ok) {
    breadthOut = breadthFromSnapshot(snapshot, breadthOut.error)
  }
  // 逐标的涨幅映射为空时（clist 不可达）：用 ulist 按昨日涨停池代码补一次，供「昨日涨停今日表现」计算
  const prevZtItems = (poolsPrev && poolsPrev[0]) || []
  if (breadthOut.chg.size === 0 && Array.isArray(prevZtItems) && prevZtItems.length) {
    const secids = prevZtItems.slice(0, 120).map((it) => stockSecid(it.code))
    const q = await settle(() => fetchQuoteList(secids))
    if (q instanceof Map) {
      for (const [code, v] of q) if (v && v.chgPct != null) breadthOut.chg.set(code, v.chgPct)
    }
  }

  return {
    tradeDate: date,
    tradingDay: gate.tradingDay,
    gateError: gate.gateError,
    breadthFrom: breadthOut.ok ? (breadthOut.source || 'eastmoney') : 'none',
    ibDebug,
    prevDate: gate.prevDate,
    sh: gate.sh,
    sz: gate.sz,
    quotes: quotes || { ok: false, error: '未取数' },
    breadth: breadthOut,
    pools: { zt: wrapPool(pools && pools[0]), dt: wrapPool(pools && pools[1]), zb: wrapPool(pools && pools[2]) },
    poolsPrev: { zt: wrapPool(poolsPrev) },
    sectors: sectors || { ok: false, error: '未取数' },
    hot: Array.isArray(hot) ? { ok: hot.length > 0, rows: hot } : (hot || { ok: false, rows: [], error: '未取数' }),
    lhb: lhb || { ok: false, error: '未取数' },
    seats: seats || { ok: false, error: '未取数' },
    snapshot: snapshot || { ok: false, error: '未取数' },
    events: events || [],
  }
}

/** fetchPool 返回数组（空数组=无数据/失败），统一为 {ok, items} */
function wrapPool(res) {
  if (Array.isArray(res)) return { ok: res.length > 0, items: res }
  return { ok: false, items: [], error: (res && res.error) || '取数失败' }
}

/** 自然日回退 1 天作为「昨日」的兜底（日K序列不可用时的近似） */
function prevTradeDateGuess(date) {
  const d = new Date(date + 'T00:00:00Z')
  d.setUTCDate(d.getUTCDate() - 1)
  return d.toISOString().slice(0, 10)
}

/** 涨跌家数回退：取今日市场快照 series 的 SZ / XD 最后一点（无逐标的涨幅映射） */
function breadthFromSnapshot(snapshot, reason) {
  const s = snapshot.strong && snapshot.strong.series
  const lastOf = (k) => {
    const arr = s && s[k]
    const v = Array.isArray(arr) && arr.length ? arr[arr.length - 1] : null
       return v == null || isNaN(Number(v)) ? null : Number(v)
  }
  const up = lastOf('SZ')
  const down = lastOf('XD')
  if (up == null || down == null) return { ok: false, error: reason || '取数失败', chg: new Map() }
  return { ok: true, source: 'duanxianxia', up, down, flat: null, chg: new Map(), fallbackReason: reason || '' }
}

/** 板块占比快照缺失时（17:30 cron 未跑）：现拉当日板块成交额 TOP5 */
async function liveSectorFallback() {
  const [industry, concept] = await Promise.all([fetchIndustryBoards(), fetchConceptBoards()])
  const all = [...industry, ...concept]
    .filter((b) => Number(b.amount) >= 8e8)
    .sort((a, b) => Number(b.amount) - Number(a.amount))
    .slice(0, 5)
    .map((b) => ({ name: b.name, amount: Number(b.amount), changePct: Number(b.changePct) }))
  if (!all.length) return { ok: false, error: '板块快照与实时板块均不可用' }
  return { live: true, boards: all }
}

/**
 * 今日市场快照：板块强度 + 主力流入两次调用 + 首位板块标的明细
 * duanxianxia 有日限额，任一路失败即降级，不重试。
 */
async function collectSnapshot() {
  const strong = await settle(() => fetchLiveSnapshot('strong'))
  const money = strong.ok ? await settle(() => fetchLiveSnapshot('money')) : { ok: false, error: '板块强度未取到' }
  let topStocks = { ok: false, rows: [], error: '无首位板块' }
  const plates = strong.plates || {}
  const firstKey = Object.keys(plates).sort((a, b) => Number(a) - Number(b))[0]
  if (firstKey && plates[firstKey] && plates[firstKey].code) {
    topStocks = await settle(() => fetchKaipanStockRows(plates[firstKey].code, 5))
  }
  const ok = strong.ok || money.ok
  return {
    ok,
    error: ok ? '' : (strong.error || money.error || '快照不可用'),
    strong,
    money,
    topStocks,
    topPlateName: firstKey && plates[firstKey] ? plates[firstKey].name : '',
  }
}
