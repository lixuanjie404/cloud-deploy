/**
 * 收盘日报存储（MySQL via Hyperdrive / DB_* 直连）
 *
 * 表（首用时懒建，与 analyze/llmlog.mjs 同模式）：
 *   daily_report  日报主表，每交易日一行：payload 为完整结构化 JSON
 *   lhb_billboard 龙虎榜个股榜明细（当日全量，不限 TOP），一票一上榜理由一行
 *   lhb_seat      龙虎榜席位明细（买/卖前 5 席位）
 *
 * 口径：trade_date 均为北京时间交易日；upsert 幂等，重跑覆盖。
 */

import { createConnection } from 'mysql2/promise'
import { connectionOptions } from '../kline.js'

const DDL = [
  'CREATE TABLE IF NOT EXISTS daily_report (' +
  ' trade_date DATE NOT NULL,' +
  ' payload LONGTEXT NOT NULL,' +
  " sections_failed VARCHAR(200) NOT NULL DEFAULT ''," +
  ' pushed_at DATETIME NULL,' +
  " push_error VARCHAR(300) NULL," +
  ' created_at DATETIME NOT NULL,' +
  ' updated_at DATETIME NOT NULL,' +
  ' PRIMARY KEY (trade_date)' +
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
  'CREATE TABLE IF NOT EXISTS lhb_billboard (' +
  ' trade_date DATE NOT NULL,' +
  ' code CHAR(6) NOT NULL,' +
  ' explanation VARCHAR(128) NOT NULL,' +
  " name VARCHAR(64) NOT NULL DEFAULT ''," +
  ' change_pct DOUBLE NULL,' +
  ' close DOUBLE NULL,' +
  ' turnover DOUBLE NULL,' +
  ' buy_amt DOUBLE NULL,' +
  ' sell_amt DOUBLE NULL,' +
  ' net_amt DOUBLE NULL,' +
  ' deal_amt DOUBLE NULL,' +
  ' accum_amount DOUBLE NULL,' +
  ' deal_ratio DOUBLE NULL,' +
  " explain_text VARCHAR(255) NULL," +
  ' PRIMARY KEY (trade_date, code, explanation)' +
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
  'CREATE TABLE IF NOT EXISTS lhb_seat (' +
  ' trade_date DATE NOT NULL,' +
  ' code CHAR(6) NOT NULL,' +
  " side VARCHAR(4) NOT NULL," +
  ' seat_code VARCHAR(32) NOT NULL,' +
  " seat_name VARCHAR(128) NOT NULL DEFAULT ''," +
  " seat_type VARCHAR(8) NOT NULL DEFAULT 'dept'," +
  ' buy DOUBLE NULL,' +
  ' sell DOUBLE NULL,' +
  ' net DOUBLE NULL,' +
  ' PRIMARY KEY (trade_date, code, side, seat_code)' +
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
]

async function connect(env) {
  const opts = connectionOptions(env)
  if (!opts) throw new Error('未配置数据库连接（HYPERDRIVE 或 DB_* / MYSQL_*）')
  // DB_* 直连模式：uri 必须作为 createConnection 首参（见 store.js 同款处理）
  if (opts && typeof opts.uri === 'string') {
    const { uri, ...rest } = opts
    return createConnection(uri, rest)
  }
  return createConnection(opts)
}

let tablesReady = null

function ensureTables(conn) {
  if (!tablesReady) {
    tablesReady = Promise.all(DDL.map((sql) => conn.query(sql))).catch((err) => {
      tablesReady = null
      throw err
    })
  }
  return tablesReady
}

export function bjNow() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ')
}

/** 北京时间今天（YYYY-MM-DD） */
export function bjToday() {
  return bjNow().slice(0, 10)
}

/**
 * 保存日报（upsert，同日重跑覆盖 payload；pushed_at 不在此处改动）
 * @param {object} env
 * @param {{tradeDate:string, payload:object, sectionsFailed?:string[]}} data
 */
export async function saveDailyReport(env, data) {
  const now = bjNow()
  const conn = await connect(env)
  try {
    await ensureTables(conn)
    await conn.query(
      'INSERT INTO daily_report (trade_date, payload, sections_failed, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ' +
      'ON DUPLICATE KEY UPDATE payload=VALUES(payload), sections_failed=VALUES(sections_failed), updated_at=VALUES(updated_at)',
      [data.tradeDate, JSON.stringify(data.payload), (data.sectionsFailed || []).join(',').slice(0, 200), now, now],
    )
    return true
  } finally {
    try { await conn.end() } catch { /* 忽略 */ }
  }
}

/** 读取某日日报 payload；无数据返回 null */
export async function getDailyReport(env, date) {
  const conn = await connect(env)
  try {
    await ensureTables(conn)
    const [rows] = await conn.query(
      "SELECT payload, sections_failed, DATE_FORMAT(pushed_at, '%Y-%m-%d %H:%i') AS pushed_at, push_error FROM daily_report WHERE trade_date = ?",
      [date],
    )
    if (!rows.length) return null
    const r = rows[0]
    let payload = null
    try { payload = JSON.parse(r.payload) } catch { payload = null }
    return {
      tradeDate: String(date).slice(0, 10),
      payload,
      sectionsFailed: String(r.sections_failed || '').split(',').filter(Boolean),
      pushedAt: r.pushed_at || null,
      pushError: r.push_error || null,
    }
  } finally {
    try { await conn.end() } catch { /* 忽略 */ }
  }
}

/** 最新一份日报（不指定日期时给 /api/report 默认返回） */
export async function getLatestDailyReport(env) {
  const conn = await connect(env)
  try {
    await ensureTables(conn)
    const [rows] = await conn.query('SELECT trade_date FROM daily_report ORDER BY trade_date DESC LIMIT 1')
    if (!rows.length) return null
    return getDailyReport(env, String(rows[0].trade_date).slice(0, 10))
  } finally {
    try { await conn.end() } catch { /* 忽略 */ }
  }
}

/** 最近 N 个交易日的日报（升序返回，供持续性指标做近 5 日对比） */
export async function listRecentReports(env, beforeDate, n = 5) {
  const conn = await connect(env)
  try {
    await ensureTables(conn)
    const [rows] = await conn.query(
      "SELECT trade_date, payload FROM daily_report WHERE trade_date < ? ORDER BY trade_date DESC LIMIT ?",
      [beforeDate, Math.max(1, Math.min(20, Number(n) || 5))],
    )
    const out = []
    for (const r of rows) {
      try { out.push({ tradeDate: String(r.trade_date).slice(0, 10), payload: JSON.parse(r.payload) }) } catch { /* 跳过坏行 */ }
    }
    return out.reverse()
  } finally {
    try { await conn.end() } catch { /* 忽略 */ }
  }
}

/** 回写推送结果（成功写 pushed_at，失败只记原因） */
export async function markPushed(env, date, ok, error) {
  const conn = await connect(env)
  try {
    await ensureTables(conn)
    if (ok) {
      await conn.query('UPDATE daily_report SET pushed_at = ?, push_error = NULL, updated_at = ? WHERE trade_date = ?', [bjNow(), bjNow(), date])
    } else {
      await conn.query('UPDATE daily_report SET push_error = ?, updated_at = ? WHERE trade_date = ?', [String(error || '').slice(0, 300), bjNow(), date])
    }
  } finally {
    try { await conn.end() } catch { /* 忽略 */ }
  }
}

const BILLBOARD_UPSERT =
  'INSERT INTO lhb_billboard (trade_date, code, explanation, name, change_pct, close, turnover, buy_amt, sell_amt, net_amt, deal_amt, accum_amount, deal_ratio, explain_text) ' +
  'VALUES ? ON DUPLICATE KEY UPDATE name=VALUES(name), change_pct=VALUES(change_pct), close=VALUES(close), turnover=VALUES(turnover), ' +
  'buy_amt=VALUES(buy_amt), sell_amt=VALUES(sell_amt), net_amt=VALUES(net_amt), deal_amt=VALUES(deal_amt), accum_amount=VALUES(accum_amount), ' +
  'deal_ratio=VALUES(deal_ratio), explain_text=VALUES(explain_text)'

/** 批量 upsert 龙虎榜个股榜（当日全量） */
export async function upsertLhbBillboard(env, date, rows) {
  if (!Array.isArray(rows) || !rows.length) return 0
  const conn = await connect(env)
  try {
    await ensureTables(conn)
    let written = 0
    const values = rows.map((r) => [
      date, r.code, String(r.explanation || '').slice(0, 128), r.name || '',
      r.changePct, r.close, r.turnover, r.buyAmt, r.sellAmt, r.netAmt, r.dealAmt, r.accumAmount, r.dealRatio,
      String(r.explainText || '').slice(0, 255) || null,
    ])
    for (let i = 0; i < values.length; i += 500) {
      const chunk = values.slice(i, i + 500)
      await conn.query(BILLBOARD_UPSERT, [chunk])
      written += chunk.length
    }
    return written
  } finally {
    try { await conn.end() } catch { /* 忽略 */ }
  }
}

const SEAT_UPSERT =
  'INSERT INTO lhb_seat (trade_date, code, side, seat_code, seat_name, seat_type, buy, sell, net) ' +
  'VALUES ? ON DUPLICATE KEY UPDATE seat_name=VALUES(seat_name), seat_type=VALUES(seat_type), buy=VALUES(buy), sell=VALUES(sell), net=VALUES(net)'

/** 批量 upsert 席位明细 */
export async function upsertLhbSeats(env, date, rows) {
  if (!Array.isArray(rows) || !rows.length) return 0
  const conn = await connect(env)
  try {
    await ensureTables(conn)
    let written = 0
    const values = rows.map((r) => [
      date, r.code, r.side, r.seatCode, r.seatName || '', r.seatType || 'dept', r.buy, r.sell, r.net,
    ])
    for (let i = 0; i < values.length; i += 500) {
      const chunk = values.slice(i, i + 500)
      await conn.query(SEAT_UPSERT, [chunk])
      written += chunk.length
    }
    return written
  } finally {
    try { await conn.end() } catch { /* 忽略 */ }
  }
}

/** 读某日个股榜（供重试时判断当日是否已有数据 / 站内页查询） */
export async function readLhbBillboard(env, date) {
  const conn = await connect(env)
  try {
    await ensureTables(conn)
    const [rows] = await conn.query('SELECT * FROM lhb_billboard WHERE trade_date = ? ORDER BY net_amt DESC', [date])
    return rows.map((r) => ({
      code: r.code,
      name: r.name,
      explanation: r.explanation,
      changePct: r.change_pct == null ? null : Number(r.change_pct),
      netAmt: r.net_amt == null ? null : Number(r.net_amt),
      buyAmt: r.buy_amt == null ? null : Number(r.buy_amt),
      sellAmt: r.sell_amt == null ? null : Number(r.sell_amt),
      dealRatio: r.deal_ratio == null ? null : Number(r.deal_ratio),
    }))
  } finally {
    try { await conn.end() } catch { /* 忽略 */ }
  }
}

/** 当日催化推演任务标题（只读；表未建或查询失败返回空数组） */
export async function readTodayAnalysisEvents(env, date) {
  try {
    const conn = await connect(env)
    try {
      const [rows] = await conn.query(
        "SELECT title, status, event_key FROM catalyst_analysis_task " +
        "WHERE DATE(CONVERT_TZ(created_at,'+00:00','+08:00')) = ? OR DATE(created_at) = ? ORDER BY id DESC LIMIT 40",
        [date, date],
      )
      const seen = new Set()
      const out = []
      for (const r of rows) {
        if (seen.has(r.event_key)) continue
        seen.add(r.event_key)
        out.push({ title: String(r.title || '').slice(0, 80), status: String(r.status || '') })
      }
      return out.slice(0, 6)
    } finally {
      try { await conn.end() } catch { /* 忽略 */ }
    }
  } catch {
    return []
  }
}
