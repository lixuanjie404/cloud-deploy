/**
 * 收盘日报 · 纯函数组装（collect 原始数据 → 结构化 report 对象）
 *
 * 不取数、不写库、不调 LLM，可用固定夹具单测（tests/report.test.mjs）。
 * 数字只在此层做单位换算与去重分组；文案渲染在 render.mjs。
 *
 * 口径（设计 §4.3 / §7.6）：
 *   - 龙虎榜同一票多上榜理由：去重保留净买额绝对值最大的一条
 *   - 热门股 = hot_stock 四源任一在榜 ∪ 当日涨停池 ∪ 当日炸板池
 *   - 热度分 = 在榜来源数 + 连板加成（≥2 板 +1），同分按东财人气排名
 */

const INDEX_NAMES = { '000001': '上证', '399001': '深成', '399006': '创业板', '000300': '沪深300' }
const SOURCE_LABELS = { em: '东财', ths: '同花顺', xq: '雪球', tgb: '淘股吧' }

/** 人气榜按 code 聚合：sources（来源数组）、bestRank（最好名次）、bestSource */
function aggregateHot(hotRows) {
  const map = new Map()
  for (const r of hotRows || []) {
    if (!r.code || !/^\d{6}$/.test(r.code)) continue
    let it = map.get(r.code)
    if (!it) {
      it = { code: r.code, name: r.name || '', sources: [], bestRank: 999, bestSource: '' }
      map.set(r.code, it)
    }
    if (r.name && !it.name) it.name = r.name
    if (!it.sources.includes(r.source)) it.sources.push(r.source)
    if (Number(r.rank) < it.bestRank) {
      it.bestRank = Number(r.rank)
      it.bestSource = r.source
    }
  }
  return map
}

/**
 * 组装日报结构化对象
 * @param {object} c collect() 结果
 * @param {string} date YYYY-MM-DD
 * @param {object} opt { lhbHotTop, lhbOtherTop, hotTop }
 */
export function buildReport(c, date, opt = {}) {
  const lhbHotTop = Math.max(1, Number(opt.lhbHotTop) || 10)
  const lhbOtherTop = Math.max(1, Number(opt.lhbOtherTop) || 5)
  const hotTop = Math.max(1, Number(opt.hotTop) || 8)

  // ---- 指数 ----
  // 实时快照只对「当天」有效；回补历史日时上证/深成用日K收盘，创业板/沪深300 显示 --
  const sameDay = !opt.today || opt.today === date
  const quoteMap = sameDay && c.quotes instanceof Map ? c.quotes : new Map()
  const indexes = INDEX_SECID_ORDER.map((secid) => {
    const q = quoteMap.get(secid.slice(2))
    if (!q) return { name: INDEX_NAMES[secid.slice(2)], price: null, chgPct: null }
    return { name: q.name || INDEX_NAMES[secid.slice(2)], price: q.price, chgPct: q.chgPct }
  })

  // 两市成交额（口径与 intraday.js 一致：上证 + 深证日K amount）与指数涨跌幅
  const sh = c.sh || {}
  const sz = c.sz || {}
  const amountToday = (Number(sh.amount) || 0) + (Number(sz.amount) || 0)
  const amountPrev = (Number(sh.prevAmount) || 0) + (Number(sz.prevAmount) || 0)
  const pctOf = (bar) => {
    if (!bar || !bar.prevClose || !bar.close) return null
    return +(((bar.close - bar.prevClose) / bar.prevClose) * 100).toFixed(2)
  }
  if (indexes[0]) indexes[0].chgPct = pctOf(sh)
  if (indexes[1]) indexes[1].chgPct = pctOf(sz)
  if (sh && sh.close) indexes[0].price = sh.close
  if (sz && sz.close) indexes[1].price = sz.close

  // ---- 涨跌家数 ----
  const breadth = c.breadth && c.breadth.ok
    ? { up: c.breadth.up, down: c.breadth.down, flat: c.breadth.flat, chg: c.breadth.chg, source: c.breadth.source || 'eastmoney' }
    : { up: null, down: null, flat: null, chg: new Map(), source: '' }

  // ---- 涨跌停 / 炸板 / 连板梯队 ----
  // 某池为空但当日涨停池有数据 → 视为 0 只（如无跌停）；涨停池也空才是取数失败
  const zt = (c.pools && c.pools.zt && c.pools.zt.items) || []
  const dt = (c.pools && c.pools.dt && c.pools.dt.items) || []
  const zb = (c.pools && c.pools.zb && c.pools.zb.items) || []
  const poolCount = (pool, len) => (pool && pool.ok ? len : (zt.length ? 0 : null))
  const lianbanMap = new Map()
  for (const it of zt) {
    const ban = Number(it.lianban) || 1
    if (ban < 2) continue
    let g = lianbanMap.get(ban)
    if (!g) { g = { ban, count: 0, names: [] }; lianbanMap.set(ban, g) }
    g.count++
    if (g.names.length < 6) g.names.push(it.name || it.code)
  }
  const lianban = [...lianbanMap.values()].sort((a, b) => b.ban - a.ban)

  // ---- 板块占比 TOP（sector_share 当日快照；17:30 cron 已落）----
  const sectorPayload = c.sectors ? unwrapSector(c.sectors) : null
  const sectorTop = pickSectorTop(sectorPayload, 5)

  // ---- 人气榜（四源去重 TOP N）----
  const hotAgg = aggregateHot(c.hot && c.hot.ok ? c.hot.rows : [])
  const hot = [...hotAgg.values()]
    .sort((a, b) => b.sources.length - a.sources.length || a.bestRank - b.bestRank)
    .slice(0, hotTop)
    .map((h) => ({ ...h, sourceLabels: h.sources.map((s) => SOURCE_LABELS[s] || s) }))

  // ---- 热门股集合 ----
  const hotSet = new Set(hotAgg.keys())
  for (const it of zt) hotSet.add(it.code)
  for (const it of zb) hotSet.add(it.code)

  // ---- 龙虎榜 ----
  const lhbRows = (c.lhb && Array.isArray(c.lhb.rows)) ? c.lhb.rows : []
  const lhbOk = !!(c.lhb && c.lhb.ok && lhbRows.length)
  const seatRows = (c.seats && Array.isArray(c.seats.rows)) ? c.seats.rows : []

  // 席位分类净额：code → {orgNet, northNet}
  const seatNet = new Map()
  for (const s of seatRows) {
    let m = seatNet.get(s.code)
    if (!m) { m = { orgNet: 0, northNet: 0, orgCount: 0, northCount: 0 }; seatNet.set(s.code, m) }
    const net = s.net != null ? s.net : (s.buy || 0) - (s.sell || 0)
    if (s.seatType === 'org') { m.orgNet += net; m.orgCount++ }
    else if (s.seatType === 'north') { m.northNet += net; m.northCount++ }
  }

  // 同票多理由去重：保留 |净买额| 最大的一条
  const byCode = new Map()
  for (const r of lhbRows) {
    const prev = byCode.get(r.code)
    if (!prev || Math.abs(r.netAmt || 0) > Math.abs(prev.netAmt || 0)) byCode.set(r.code, r)
  }
  const deduped = [...byCode.values()]

  const heatOf = (code) => {
    const h = hotAgg.get(code)
    const ztItem = zt.find((it) => it.code === code)
    const ban = ztItem ? (Number(ztItem.lianban) || 1) : 0
    const sourceCount = h ? h.sources.length : 0
    return { sourceCount, ban, score: sourceCount + (ban >= 2 ? 1 : 0), bestRank: h ? h.bestRank : 999, bestSource: h ? h.bestSource : '' }
  }

  const lhbHot = deduped
    .filter((r) => hotSet.has(r.code))
    .map((r) => {
      const heat = heatOf(r.code)
      const seat = seatNet.get(r.code) || { orgNet: null, northNet: null, orgCount: 0, northCount: 0 }
      return {
        code: r.code,
        name: r.name,
        changePct: r.changePct,
        explanation: r.explanation,
        isThreeDay: r.isThreeDay,
        netAmt: r.netAmt,
        dealRatio: r.dealRatio,
        sourceCount: heat.sourceCount,
        ban: heat.ban,
        orgNet: seat.orgCount ? seat.orgNet : null,
        northNet: seat.northCount ? seat.northNet : null,
        score: heat.score,
        bestRank: heat.bestRank,
      }
    })
    .sort((a, b) => b.score - a.score || a.bestRank - b.bestRank || Math.abs(b.netAmt || 0) - Math.abs(a.netAmt || 0))
    .slice(0, lhbHotTop)

  const hotCodes = new Set(lhbHot.map((r) => r.code))
  const lhbOther = deduped
    .filter((r) => !hotCodes.has(r.code) && !r.isThreeDay)
    .sort((a, b) => (b.netAmt || 0) - (a.netAmt || 0))
    .slice(0, lhbOtherTop)
    .map((r) => ({ code: r.code, name: r.name, changePct: r.changePct, netAmt: r.netAmt, explanation: r.explanation }))

  const lhb = {
    ok: lhbOk,
    // 18:10 未公布时置 pending，19:10 兜底只补发龙虎榜
    pending: !lhbOk,
    error: lhbOk ? '' : ((c.lhb && c.lhb.error) || '席位数据未更新'),
    hot: lhbHot,
    other: lhbOther,
    // 补发重建用：热门股集合 + 全部热门股的热度（避免 19:10 重拉人气榜/涨停池；未公布时 hot 为空也要带上）
    hotCodes: [...hotSet],
    heatByCode: Object.fromEntries([...hotSet].map((code) => {
      const h = heatOf(code)
      return [code, { sourceCount: h.sourceCount, ban: h.ban, bestRank: h.bestRank }]
    })),
  }

  // ---- 今日市场快照（§7.6）----
  const snap = c.snapshot || { ok: false }
  const marketSnapshot = {
    ok: !!snap.ok,
    error: snap.error || '',
    source: 'duanxianxia.com',
    topPlateName: snap.topPlateName || '',
    strong: snap.strong && snap.strong.ok ? snap.strong : null,
    money: snap.money && snap.money.ok ? snap.money : null,
    topStocks: (snap.topStocks && snap.topStocks.rows) || [],
  }

  return {
    tradeDate: date,
    indexes,
    marketAmount: { today: amountToday || null, prev: amountPrev || null },
    breadth: { up: breadth.up, down: breadth.down, flat: breadth.flat, source: breadth.source },
    pools: { ztCount: poolCount(c.pools && c.pools.zt, zt.length), dtCount: poolCount(c.pools && c.pools.dt, dt.length), zbCount: poolCount(c.pools && c.pools.zb, zb.length), lianban },
    sectors: { top: sectorTop, ok: !!sectorTop, live: !!(c.sectors && c.sectors.live) },
    hot,
    lhb,
    marketSnapshot,
    events: Array.isArray(c.events) ? c.events : [],
  }
}

const INDEX_SECID_ORDER = ['1.000001', '0.399001', '0.399006', '1.000300']

/**
 * 19:10 兜底补发：用新拉的龙虎榜原始行重建 report.lhb 段（复用已存的热门股集合与热度）
 * @param {object} report 已存 payload 里的 report
 * @param {Array} lhbRows fetchBillboard() 新行
 * @param {Array} seatRows fetchSeats() 新行
 * @param {object} opt { lhbOtherTop }
 * @returns {object} 新的 lhb 段
 */
export function rebuildLhb(report, lhbRows, seatRows, opt = {}) {
  const lhbOtherTop = Math.max(1, Number(opt.lhbOtherTop) || 5)
  const hotCodes = new Set((report.lhb && report.lhb.hotCodes) || [])
  const heatByCode = (report.lhb && report.lhb.heatByCode) || {}
  const seatNet = new Map()
  for (const s of seatRows || []) {
    let m = seatNet.get(s.code)
    if (!m) { m = { orgNet: 0, northNet: 0, orgCount: 0, northCount: 0 }; seatNet.set(s.code, m) }
    const net = s.net != null ? s.net : (s.buy || 0) - (s.sell || 0)
    if (s.seatType === 'org') { m.orgNet += net; m.orgCount++ }
    else if (s.seatType === 'north') { m.northNet += net; m.northCount++ }
  }
  const byCode = new Map()
  for (const r of lhbRows || []) {
    const prev = byCode.get(r.code)
    if (!prev || Math.abs(r.netAmt || 0) > Math.abs(prev.netAmt || 0)) byCode.set(r.code, r)
  }
  const heat = (code) => heatByCode[code] || { sourceCount: 0, ban: 0, bestRank: 999 }
  const hot = [...byCode.values()]
    .filter((r) => hotCodes.has(r.code))
    .map((r) => {
      const h = heat(r.code)
      const seat = seatNet.get(r.code) || { orgNet: null, northNet: null, orgCount: 0, northCount: 0 }
      return {
        code: r.code, name: r.name, changePct: r.changePct, explanation: r.explanation, isThreeDay: r.isThreeDay,
        netAmt: r.netAmt, dealRatio: r.dealRatio,
        sourceCount: h.sourceCount, ban: h.ban, bestRank: h.bestRank,
        orgNet: seat.orgCount ? seat.orgNet : null,
        northNet: seat.northCount ? seat.northNet : null,
        score: h.sourceCount + (h.ban >= 2 ? 1 : 0),
      }
    })
    .sort((a, b) => b.score - a.score || a.bestRank - b.bestRank || Math.abs(b.netAmt || 0) - Math.abs(a.netAmt || 0))
    .slice(0, Math.max(1, Number(opt.lhbHotTop) || 10))
  const hotCodes2 = new Set(hot.map((r) => r.code))
  const other = [...byCode.values()]
    .filter((r) => !hotCodes2.has(r.code) && !r.isThreeDay)
    .sort((a, b) => (b.netAmt || 0) - (a.netAmt || 0))
    .slice(0, lhbOtherTop)
    .map((r) => ({ code: r.code, name: r.name, changePct: r.changePct, netAmt: r.netAmt, explanation: r.explanation }))
  return { ok: true, pending: false, error: '', hot, other, hotCodes: [...hotCodes], heatByCode }
}

function unwrapSector(sectors) {
  if (!sectors) return null
  if (sectors.live && Array.isArray(sectors.boards)) return { live: true, boards: sectors.boards }
  if (sectors.industry && sectors.concept) return sectors
  return null
}

/** 板块占比 TOP：行业 + 概念合并按占比排序（delta 为环比 pt）；无快照时回退当日成交额 TOP */
function pickSectorTop(payload, n) {
  if (!payload) return null
  if (payload.live) {
    return payload.boards.map((b) => ({ name: b.name, amountYi: +(b.amount / 1e8).toFixed(0), changePct: b.changePct }))
  }
  const all = []
  for (const group of [payload.industry, payload.concept]) {
    for (const b of (group && group.boards) || []) {
      all.push({ name: b.name, latest: b.latest, delta: b.delta, upDays: b.upDays })
    }
  }
  if (!all.length) return null
  all.sort((a, b) => b.latest - a.latest)
  return all.slice(0, n)
}
