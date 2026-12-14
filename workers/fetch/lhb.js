/**
 * 龙虎榜取数（东财 datacenter-web，Cloudflare Workers）
 *
 * 数据源（2026-12-08 实测可用）：
 *   - RPT_DAILYBILLBOARD_DETAILSNEW      个股榜：一票一上榜理由，含净买额与席位成交占比
 *   - RPT_BILLBOARD_DAILYDETAILSBUY/SELL 席位榜：个股 × 前 5 买卖席位明细
 *
 * 口径约定（收盘日报-钉钉推送-设计.md §4）：
 *   - EXPLAIN（东财"成功率"文案）与 D1/D5/D10 上榜后涨幅是统计性预测字段，只存库不进日报
 *   - 连续三日榜的金额是三日累计，日报侧按 explanation 分组，不与单日榜混排
 *   - 交易所 17:00 后陆续公布，18:10 前可能不齐：返回 ok:false 而非抛错，由编排层兜底重试
 */

import { HEADERS } from './eastmoney.js'

const BASE = 'https://datacenter-web.eastmoney.com/api/data/v1/get'

function dateParam(date) {
  return String(date || '').slice(0, 10)
}

/** 通用分页拉取：reportName + filter(date)，按 sortColumns 降序 */
async function fetchReport(reportName, date, sortColumns, opt = {}) {
  const day = dateParam(date)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return { ok: false, rows: [], error: '日期格式应为 YYYY-MM-DD' }
  const pageSize = 500
  const maxPages = opt.maxPages || 5
  const columns = opt.columns || 'ALL'
  let totalPages = 1
  const rows = []
  let lastError = ''
  for (let pn = 1; pn <= Math.min(totalPages, maxPages); pn++) {
    const url =
      BASE +
      '?reportName=' + reportName +
      '&columns=' + columns +
      '&filter=' + encodeURIComponent("(TRADE_DATE='" + day + "')") +
      '&pageSize=' + pageSize +
      '&pageNumber=' + pn +
      '&sortColumns=' + sortColumns +
      '&sortTypes=-1&source=WEB&client=WEB'
    try {
      const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(15000) })
      if (!res.ok) { lastError = 'HTTP ' + res.status; break }
      const payload = await res.json()
      const result = payload && payload.result
      if (!result || !Array.isArray(result.data)) { lastError = '响应缺 result.data'; break }
      if (pn === 1) totalPages = Math.min(Number(result.pages) || 1, maxPages)
      rows.push(...result.data)
      if (rows.length >= Number(result.count) || pn >= totalPages) break
    } catch (err) {
      lastError = String(err.message || err)
      break
    }
  }
  return { ok: rows.length > 0 || !lastError, rows, error: lastError }
}

const finite = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v))

/**
 * 个股榜（汇总口径）：一票一上榜理由
 * @param {string} date YYYY-MM-DD
 * @returns {Promise<{ok:boolean, rows:Array, error:string}>}
 */
export async function fetchBillboard(date) {
  const res = await fetchReport('RPT_DAILYBILLBOARD_DETAILSNEW', date, 'BILLBOARD_NET_AMT', { maxPages: 6 })
  if (!res.ok && !res.rows.length) return res
  const rows = res.rows
    .map((r) => ({
      code: String(r.SECURITY_CODE || ''),
      name: String(r.SECURITY_NAME_ABBR || ''),
      explanation: String(r.EXPLANATION || ''),
      // 连续三日榜：金额为三日累计，日报侧单独分组展示
      isThreeDay: /连续三个交易日/.test(String(r.EXPLANATION || '')),
      changePct: finite(r.CHANGE_RATE),
      close: finite(r.CLOSE_PRICE),
      turnover: finite(r.TURNOVERRATE),
      buyAmt: finite(r.BILLBOARD_BUY_AMT),
      sellAmt: finite(r.BILLBOARD_SELL_AMT),
      netAmt: finite(r.BILLBOARD_NET_AMT),
      dealAmt: finite(r.BILLBOARD_DEAL_AMT),
      accumAmount: finite(r.ACCUM_AMOUNT),
      dealRatio: finite(r.DEAL_AMOUNT_RATIO),
      // 仅存库，不展示：东财统计性"成功率"文案
      explainText: String(r.EXPLAIN || ''),
    }))
    .filter((r) => /^\d{6}$/.test(r.code))
  return { ok: rows.length > 0, rows, error: rows.length ? '' : (res.error || '当日无上榜数据（可能未公布或非交易日）') }
}

/** 席位分类（按营业部名称，纯展示用） */
export function seatTypeOf(name) {
  const s = String(name || '')
  if (s.includes('机构专用')) return 'org'
  if (s.includes('沪股通') || s.includes('深股通')) return 'north'
  return 'dept'
}

/**
 * 席位榜（明细口径）：买卖两表合并
 * @param {string} date YYYY-MM-DD
 * @returns {Promise<{ok:boolean, rows:Array, error:string}>}
 */
export async function fetchSeats(date) {
  const buy = await fetchReport('RPT_BILLBOARD_DAILYDETAILSBUY', date, 'BUY', { maxPages: 10 })
  const sell = await fetchReport('RPT_BILLBOARD_DAILYDETAILSSELL', date, 'SELL', { maxPages: 10 })
  const map = (list, side) =>
    list.map((r) => ({
      code: String(r.SECURITY_CODE || ''),
      side,
      seatCode: String(r.OPERATEDEPT_CODE || ''),
      seatName: String(r.OPERATEDEPT_NAME || ''),
      seatType: seatTypeOf(r.OPERATEDEPT_NAME),
      buy: finite(r.BUY),
      sell: finite(r.SELL),
      net: finite(r.NET),
      explanation: String(r.EXPLANATION || ''),
    })).filter((r) => /^\d{6}$/.test(r.code))
  const rows = [...map(buy.rows, 'buy'), ...map(sell.rows, 'sell')]
  const errors = [buy.error, sell.error].filter(Boolean)
  return {
    ok: rows.length > 0,
    rows,
    error: rows.length ? '' : (errors.join('; ') || '当日无席位明细（可能未公布或非交易日）'),
  }
}
