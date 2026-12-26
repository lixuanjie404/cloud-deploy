/**
 * 收盘日报 · 编排（设计 §2、§8）
 *
 * Cron 18:10（北京）runDailyReport：交易日判定 → 并行取数 → 组装落库 → 持续性指标 → LLM 明日看点
 *   → 落库 → 渲染 → 推钉钉 → 回写推送状态。
 * Cron 19:10 retryDailyReport：日报不存在则补跑；龙虎榜 pending 则重取并只补发一条；未推送成功则重推整份。
 *
 * 任何单路取数失败都不阻断日报；LLM 失败走规则版；推送失败留待 19:10 重推。
 */

import { fetchBillboard, fetchSeats } from '../fetch/lhb.js'
import { sendDingTalk } from '../push.js'
import { verifyOpsAuth } from '../fetch/dxx-auth.js'
import { collect } from './collect.mjs'
import { buildReport, rebuildLhb } from './build.mjs'
import { computeIndicators, ruleFallback } from './persistence.mjs'
import { runOutlook } from './outlook.mjs'
import { renderParts, renderLhbSupplement, renderReport } from './render.mjs'
import {
  bjToday,
  saveDailyReport,
  getDailyReport,
  getLatestDailyReport,
  listRecentReports,
  markPushed,
  upsertLhbBillboard,
  upsertLhbSeats,
  readLhbBillboard,
} from './store.mjs'

function lhbTop(env) {
  return {
    lhbHotTop: Number(env.REPORT_LHB_HOT_TOP) || 10,
    lhbOtherTop: Number(env.REPORT_LHB_OTHER_TOP) || 5,
    today: bjToday(),
  }
}

/** 供「明日看点」引用的日报摘要（只放客观数字与名称） */
export function buildDigest(report) {
  const num = (v, d = 2) => (v == null ? null : +Number(v).toFixed(d))
  return {
    tradeDate: report.tradeDate,
    indexes: report.indexes.map((i) => ({ name: i.name, chgPct: num(i.chgPct) })),
    marketAmountYi: { today: num(report.marketAmount.today / 1e8, 0), prev: num(report.marketAmount.prev / 1e8, 0) },
    breadth: report.breadth,
    pools: { ztCount: report.pools.ztCount, zbCount: report.pools.zbCount, dtCount: report.pools.dtCount },
    lianban: (report.pools.lianban || []).slice(0, 3).map((g) => ({ ban: g.ban, count: g.count, names: g.names.slice(0, 3) })),
    sectors: (report.sectors.top || []).map((s) => ({ name: s.name, latest: s.latest, delta: s.delta })),
    hot: report.hot.slice(0, 6).map((h) => ({ name: h.name, sources: h.sources.length, bestRank: h.bestRank })),
    lhbHot: report.lhb.hot.slice(0, 6).map((r) => ({
      name: r.name, changePct: num(r.changePct), netAmtWan: num(r.netAmt / 1e4, 0), orgNetWan: r.orgNet == null ? null : num(r.orgNet / 1e4, 0), northNetWan: r.northNet == null ? null : num(r.northNet / 1e4, 0),
    })),
    snapshotPlates: snapshotPlateNames(report),
  }
}

function snapshotPlateNames(report) {
  const s = report.marketSnapshot
  if (!s || !s.ok) return []
  const out = []
  for (const m of [s.strong, s.money]) {
    if (!m || !m.plates) continue
    const keys = Object.keys(m.plates).sort((a, b) => Number(a) - Number(b)).slice(0, 5)
    for (const k of keys) {
      const p = m.plates[k]
      if (p && p.name && !out.some((x) => x.name === p.name)) out.push({ name: p.name, val: p.val, ztcount: p.ztcount || 0 })
    }
  }
  return out
}

/** 取数失败板块清单（写入 daily_report.sections_failed） */
function failedSections(report) {
  const failed = []
  if (!report.marketSnapshot.ok) failed.push('snapshot')
  if (report.breadth.up == null) failed.push('breadth')
  if (report.pools.ztCount == null) failed.push('pools')
  if (!report.sectors.ok) failed.push('sectors')
  if (!report.hot.length) failed.push('hot')
  if (!report.lhb.ok) failed.push('lhb')
  return failed
}

/** 落库龙虎榜明细（当日全量，供站内页与重试判断） */
async function persistLhb(env, date, lhbRows, seatRows) {
  const out = { billboard: 0, seats: 0 }
  try { out.billboard = await upsertLhbBillboard(env, date, lhbRows) } catch (err) { console.log('[report] 个股榜落库失败', err.message) }
  try { out.seats = await upsertLhbSeats(env, date, seatRows) } catch (err) { console.log('[report] 席位落库失败', err.message) }
  return out
}

/** 推送整份（按长度自动拆条）；全部成功才标记 pushed */
async function pushFull(env, date, report, outlook) {
  const parts = renderParts(report, outlook)
  for (const part of parts) {
    const res = await sendDingTalk(env, part)
    if (!res.ok) {
      await markPushed(env, date, false, res.error).catch(() => {})
      return { ok: false, error: res.error }
    }
  }
  await markPushed(env, date, true).catch(() => {})
  return { ok: true, parts: parts.length }
}

/**
 * 生成并（可选）推送日报
 * @param {object} env
 * @param {object} opt { date?, force?(已推送也重发), noPush?(只生成), skipOutlook? }
 */
export async function runDailyReport(env, opt = {}) {
  const started = Date.now()
  const date = opt.date || bjToday()
  // 当日已成功推送且未要求强制：直接退出，不重复取数与调用 LLM（龙虎榜补发由 retryDailyReport 负责）
  if (!opt.force && !opt.noPush && String(env.REPORT_PUSH) !== 'false') {
    const done = await getDailyReport(env, date).catch(() => null)
    if (done && done.pushedAt && !(done.payload && done.payload.report && done.payload.report.lhb && done.payload.report.lhb.pending)) {
      return { ok: true, skipped: true, reason: '当日已推送', date }
    }
  }
  const c = await collect(env, date)
  if (!c.tradingDay && !opt.force) {
    return { ok: true, skipped: true, reason: '非交易日或上证日K未更新', date }
  }

  const report = buildReport(c, date, lhbTop(env))
  const failed = failedSections(report)
  // 先落一版（无看点），保证 19:10 兜底与 /api/report 至少有数据可读
  await saveDailyReport(env, { tradeDate: date, payload: { report, outlook: null, indicators: [] }, sectionsFailed: failed }).catch((err) =>
    console.log('[report] 首次落库失败', err.message),
  )

  // 持续性指标（规则层）：近 5 日报 + 热榜原始行
  const prevReports = await listRecentReports(env, date, 5).catch(() => [])
  const { indicators, watchPool } = computeIndicators({ report, collect: c, prevReports, hotRows: (c.hot && c.hot.rows) || [] })

  // 明日看点：LLM 归纳（可关）或规则版
  let outlook
  if (opt.skipOutlook || String(env.REPORT_OUTLOOK_LLM) === 'false') {
    outlook = { ...ruleFallback(indicators, watchPool), model: '', fallback: true }
  } else {
    outlook = await runOutlook(env, { indicators, watchPool, digest: buildDigest(report) }, date)
  }

  const payload = { report, outlook, indicators, generatedAt: new Date().toISOString() }
  await saveDailyReport(env, { tradeDate: date, payload, sectionsFailed: failed })

  // 龙虎榜明细落表（当日全量）
  let lhbRows = 0
  if (c.lhb && c.lhb.ok) lhbRows = (await persistLhb(env, date, c.lhb.rows, c.seats.rows || [])).billboard

  let push = { ok: null, skipped: true }
  if (!opt.noPush && String(env.REPORT_PUSH) !== 'false') {
    const existing = await getDailyReport(env, date).catch(() => null)
    if (existing && existing.pushedAt && !opt.force) {
      push = { ok: true, skipped: true, reason: '当日已推送' }
    } else {
      push = await pushFull(env, date, report, outlook)
    }
  }

  console.log('[report] 完成', date, '失败板块', failed.join(',') || '无', '看点', outlook.fallback ? '规则版' : 'AI', '推送', JSON.stringify(push), '耗时', (Date.now() - started) + 'ms')
  return { ok: true, date, report, outlook, push, sectionsFailed: failed, lhbRows }
}

/** 19:10 兜底：补跑 / 补发龙虎榜 / 重推 */
export async function retryDailyReport(env, opt = {}) {
  const date = opt.date || bjToday()
  let existing = await getDailyReport(env, date).catch(() => null)
  if (!existing || !existing.payload) {
    return runDailyReport(env, { ...opt, date })
  }
  const payload = existing.payload
  const report = payload.report

  // 1) 龙虎榜当时未公布：重取并只补发一条
  if (report.lhb && report.lhb.pending) {
    const [billboard, seats] = await Promise.all([fetchBillboard(date), fetchSeats(date)])
    if (billboard.ok && billboard.rows.length) {
      report.lhb = rebuildLhb(report, billboard.rows, seats.rows, lhbTop(env))
      await persistLhb(env, date, billboard.rows, seats.rows)
      await saveDailyReport(env, { tradeDate: date, payload, sectionsFailed: existing.sectionsFailed })
      if (existing.pushedAt && String(env.REPORT_PUSH) !== 'false' && !opt.noPush) {
        const res = await sendDingTalk(env, { title: '龙虎榜补发', text: renderLhbSupplement(report) })
        console.log('[report] 龙虎榜补发', date, res.ok ? '成功' : res.error)
        return { ok: res.ok, date, action: 'lhb_supplement', error: res.error }
      }
      // 日报本身还没推成功：走下面的整份重推
    } else {
      return { ok: false, date, action: 'none', reason: '龙虎榜仍未公布：' + (billboard.error || seats.error) }
    }
  }

  // 2) 18:10 未推送成功：重推整份
  if (!existing.pushedAt && String(env.REPORT_PUSH) !== 'false' && !opt.noPush) {
    const push = await pushFull(env, date, report, payload.outlook)
    return { ok: push.ok, date, action: 'repush', error: push.error }
  }
  return { ok: true, date, action: 'none' }
}

/** GET /api/report：?date= 指定日期，缺省读最新 */
export async function handleGetReport(request, env, url) {
  if (request.method !== 'GET') return new Response('Method Not Allowed', { status: 405 })
  const date = url.searchParams.get('date')
  const row = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? await getDailyReport(env, date) : await getLatestDailyReport(env)
  if (!row) return Response.json({ ok: false, error: '暂无日报' }, { status: 404 })
  return Response.json({
    ok: true,
    tradeDate: row.tradeDate,
    pushedAt: row.pushedAt,
    pushError: row.pushError,
    sectionsFailed: row.sectionsFailed,
    report: row.payload && row.payload.report,
    outlook: row.payload && row.payload.outlook,
    indicators: row.payload && row.payload.indicators,
    markdown: row.payload ? renderReport(row.payload.report, row.payload.outlook) : '',
  }, { headers: { 'Cache-Control': 'no-store' } })
}

/**
 * POST /api/report/push?date=&force=1&push=0 —— 手动生成 / 重推（运维用，登录 token 鉴权）
 * push=0 只生成落库不推送；force=1 已推送也重发
 */
export async function handlePushReport(request, env, url) {
  if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 })
  if (!(await verifyOpsAuth(request, env))) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const date = url.searchParams.get('date') || undefined
  const opt = {
    date,
    force: url.searchParams.get('force') === '1',
    noPush: url.searchParams.get('push') === '0',
  }
  try {
    const res = date && !opt.force && !opt.noPush ? await retryDailyReport(env, opt) : await runDailyReport(env, opt)
    return Response.json({ ok: res.ok, ...res, report: undefined, outlook: undefined }, { status: res.ok ? 200 : 502 })
  } catch (err) {
    // 运维接口带首行栈，便于线上定位（有登录鉴权，不外泄）
    return Response.json({ ok: false, error: String(err && err.message ? err.message : err), detail: String((err && err.stack) || err).split('\n').slice(0, 4).join(' | ').slice(0, 900) }, { status: 500 })
  }
}

export { readLhbBillboard }
