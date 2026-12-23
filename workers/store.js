/**
 * 日线落表模块（Cloudflare Workers）
 *
 * 写入发生在 Cron、后台补全，以及 kline 接口回退东方财富后的落库；
 * 常规读接口只读表内已有数据。
 * 表结构：主键 (code, adjust, trade_date)。
 *
 * 口径约定（本系统）：
 *   - 标的：code = 6 位数字，adjust = 'raw'
 *   - 指数：code = 6 位数字，adjust = 'idx'（如 000300 / idx）
 */

import { createConnection } from 'mysql2/promise'
import { connectionOptions } from './kline.js'

const UPSERT_SQL =
  'INSERT INTO daily_bar (code, adjust, trade_date, open, high, low, close, volume, amount) ' +
  'VALUES ? ON DUPLICATE KEY UPDATE ' +
  'open=VALUES(open), high=VALUES(high), low=VALUES(low), close=VALUES(close), volume=VALUES(volume), amount=VALUES(amount)'

/** 建表 DDL：日线、标的映射、热榜。全部 CREATE TABLE IF NOT EXISTS，首次使用自动建。
 *  daily_bar / stock_list 此前缺失建表语句，迁到新库（空库）时会因表不存在报错，现补齐。
 */
const DDL = [
  'CREATE TABLE IF NOT EXISTS daily_bar (' +
  ' code CHAR(6) NOT NULL,' +
  ' adjust VARCHAR(8) NOT NULL,' +
  ' trade_date DATE NOT NULL,' +
  ' open DOUBLE NULL,' +
  ' high DOUBLE NULL,' +
  ' low DOUBLE NULL,' +
  ' close DOUBLE NULL,' +
  ' volume DOUBLE NULL,' +
  ' amount DOUBLE NULL,' +
  ' PRIMARY KEY (code, adjust, trade_date)' +
  ') DEFAULT CHARSET=utf8mb4',
  'CREATE TABLE IF NOT EXISTS stock_list (' +
  ' code CHAR(6) NOT NULL PRIMARY KEY,' +
  " name VARCHAR(64) NOT NULL DEFAULT ''" +
  ') DEFAULT CHARSET=utf8mb4',
  'CREATE TABLE IF NOT EXISTS hot_stock (' +
  ' source VARCHAR(16) NOT NULL,' +
  ' code CHAR(6) NOT NULL,' +
  " name VARCHAR(64) NOT NULL DEFAULT ''," +
  ' rank_no INT NOT NULL,' +
  ' heat DOUBLE NOT NULL DEFAULT 0,' +
  ' fetched_at DATETIME NOT NULL,' +
  ' PRIMARY KEY (source, code)' +
  ') DEFAULT CHARSET=utf8mb4',
]

let tablesReady = null

/** 建表只做一次；失败后清空 promise，下次请求可重试 */
function ensureTables(conn) {
  if (!tablesReady) {
    tablesReady = Promise.all(DDL.map((sql) => conn.query(sql))).catch((err) => {
      tablesReady = null
      throw err
    })
  }
  return tablesReady
}

/** 建立连接（复用 kline.js 的 HYPERDRIVE / DB_* 逻辑） */
async function connect(env) {
  const opts = connectionOptions(env)
  if (!opts) throw new Error('未配置数据库连接（HYPERDRIVE 或 DB_* / MYSQL_*）')
  // DB_* 直连模式返回 { uri, ssl, ... }：uri 必须作为 createConnection 的独立参数传入，
  // 否则 mysql2 不认 uri 键（会连到默认 localhost 且不走 TLS）；Hyperdrive 分支已是对象形态
  if (opts && typeof opts.uri === 'string') {
    const { uri, ...rest } = opts
    return createConnection(uri, rest)
  }
  return createConnection(opts)
}

function toRow(code, adjust, b) {
  const date = String(b.date).slice(0, 10)
  return [code, adjust, date, b.open, b.high, b.low, b.close, b.volume, b.amount]
}

/**
 * 批量 upsert 日线（幂等，同主键覆盖）
 * @param {string} code 6 位代码
 * @param {'raw'|'idx'} adjust 口径
 * @param {Array} bars [{date,open,high,low,close,volume,amount}]
 * @returns {Promise<number>} 写入行数
 */
export async function upsertDailyBars(env, code, adjust, bars) {
  if (!Array.isArray(bars) || !bars.length) return 0
  const rows = bars.map((b) => toRow(code, adjust, b))
  const conn = await connect(env)
  try {
    await ensureTables(conn)
    // 分批，避免单条 SQL 过大（每批 500 行）
    let written = 0
    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500)
      await conn.query(UPSERT_SQL, [chunk])
      written += chunk.length
    }
    return written
  } finally {
    try { await conn.end() } catch { /* 忽略关闭异常 */ }
  }
}

/**
 * 把交易日归一成 'YYYY-MM-DD'（按北京时间的日历日）。
 *
 * mysql2 默认把 DATE/DATETIME 列解析成 JS Date（本机时区），直接 String() 会得到
 * 'Fri Dec 18 2026 00:00:00 GMT+0800' 这类整串，slice 出的是 "Fri Dec 18" 而非日期；
 * 而 toISOString() 走 UTC，会把北京时间当日的行错一天回退（本机库内 trade_date 存的是
 * 当日 00:00 北京时间 = 前一日 16:00 UTC）。故统一按 UTC+8 取日历日，字符串入参则原样取前 10 位。
 */
function toBarDate(v) {
  if (v == null) return ''
  if (typeof v === 'string') return v.slice(0, 10)
  if (v instanceof Date) return new Date(v.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10)
  return String(v).slice(0, 10)
}

function rowToBar(r) {
  return {
    date: toBarDate(r.trade_date),
    open: Number(r.open),
    close: Number(r.close),
    high: Number(r.high),
    low: Number(r.low),
    volume: Number(r.volume),
    amount: Number(r.amount),
  }
}

/**
 * 读取日线（按时间升序），返回与 fetchDaily 一致的 bars 结构
 * @returns {Promise<Array>}
 */
export async function readDailyBars(env, code, adjust, limit = 90) {
  const conn = await connect(env)
  try {
    await ensureTables(conn)
    const [rows] = await conn.query(READ_SQL, [code, adjust, limit])
    return rows.map(rowToBar).filter((b) => b.close > 0)
  } finally {
    try { await conn.end() } catch { /* 忽略关闭异常 */ }
  }
}

/**
 * 批量读取多个序列（单连接、单条 UNION ALL SQL），避免逐序列查询的多次远端往返。
 * @param {Array<{code:string,adjust:string}>} specs
 * @returns {Promise<Map<string, Array>>} key = code + '|' + adjust → bars[]（升序）
 */
export async function readDailyBarsBatch(env, specs, limit = 90) {
  if (!specs || !specs.length) return new Map()
  const conn = await connect(env)
  try {
    return await queryBarsBatch(conn, specs, limit)
  } finally {
    try { await conn.end() } catch { /* 忽略关闭异常 */ }
  }
}

const BAR_COLS = 'code, adjust, trade_date, open, high, low, close, volume, amount'

async function queryBarsBatch(conn, specs, limit) {
  await ensureTables(conn)
  const part = '(SELECT ' + BAR_COLS + ' FROM daily_bar WHERE code = ? AND adjust = ? ORDER BY trade_date DESC LIMIT ?)'
  const sql = specs.map(() => part).join(' UNION ALL ')
  const params = specs.flatMap((s) => [s.code, s.adjust, limit])
  const [rows] = await conn.query(sql, params)
  const groups = new Map()
  for (const r of rows) {
    const key = r.code + '|' + r.adjust
    let arr = groups.get(key)
    if (!arr) { arr = []; groups.set(key, arr) }
    arr.push(r)
  }
  const out = new Map()
  for (const spec of specs) {
    const key = spec.code + '|' + spec.adjust
    const arr = (groups.get(key) || []).reverse()
    out.set(key, arr.map(rowToBar).filter((b) => b.close > 0))
  }
  return out
}

/**
 * 候选池专用：单连接一次读齐日线批量 + 名称映射（两次查询，一次握手）。
 * @returns {Promise<{bars:Map<string,Array>, names:Map<string,string>}>}
 */
export async function readBarsWithNames(env, specs, codes, limit = 90) {
  const conn = await connect(env)
  try {
    await ensureTables(conn)
    const bars = await queryBarsBatch(conn, specs, limit)
    const names = new Map()
    if (codes && codes.length) {
      const ph = codes.map(() => '?').join(',')
      const [rows] = await conn.query('SELECT code, name FROM stock_list WHERE code IN (' + ph + ')', codes)
      for (const r of rows) names.set(r.code, r.name)
    }
    return { bars, names }
  } finally {
    try { await conn.end() } catch { /* 忽略关闭异常 */ }
  }
}

const HOT_UPSERT_SQL =
  'INSERT INTO hot_stock (source, code, name, rank_no, heat, fetched_at) VALUES ? ' +
  'ON DUPLICATE KEY UPDATE name=VALUES(name), rank_no=VALUES(rank_no), heat=VALUES(heat), fetched_at=VALUES(fetched_at)'

/**
 * 整源刷新热榜（每小时 Cron 调用）：upsert 本批 + 删除掉榜标的 + 清理 3 天前的陈旧行。
 * items 为空视为本源拉取失败，不动表内旧数据。
 * @param {string} source 源 key（em/ths/xq/tgb）
 * @param {Array<{code,name,rank,heat}>} items
 * @returns {Promise<number>} 写入行数
 */
export async function upsertHotStocks(env, source, items) {
  if (!Array.isArray(items) || !items.length) return 0
  const now = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ')
  const rows = items.map((it) => [source, it.code, it.name || '', it.rank, it.heat || 0, now])
  const conn = await connect(env)
  try {
    await ensureTables(conn)
    await conn.query(HOT_UPSERT_SQL, [rows])
    const ph = items.map(() => '?').join(',')
    await conn.query(
      'DELETE FROM hot_stock WHERE source = ? AND code NOT IN (' + ph + ')',
      [source, ...items.map((it) => it.code)],
    )
    await conn.query('DELETE FROM hot_stock WHERE fetched_at < DATE_SUB(?, INTERVAL 3 DAY)', [now])
    return rows.length
  } finally {
    try { await conn.end() } catch { /* 忽略关闭异常 */ }
  }
}

/**
 * 读全部热榜行（每源最新一批，按源内名次升序）
 * @returns {Promise<Array<{source,code,name,rank,heat,fetchedAt}>>}
 */
export async function readHotStocks(env) {
  const conn = await connect(env)
  try {
    await ensureTables(conn)
    const [rows] = await conn.query(
      "SELECT source, code, name, rank_no, heat, DATE_FORMAT(fetched_at, '%Y-%m-%d %H:%i') AS fetched_at FROM hot_stock ORDER BY source, rank_no",
    )
    return rows.map((r) => ({
      source: r.source,
      code: r.code,
      name: r.name,
      rank: Number(r.rank_no),
      heat: Number(r.heat),
      fetchedAt: String(r.fetched_at),
    }))
  } finally {
    try { await conn.end() } catch { /* 忽略关闭异常 */ }
  }
}

/**
 * 返回某序列的最新日期（用于增量判断），无数据返回 null
 */
export async function latestDate(env, code, adjust) {
  const conn = await connect(env)
  try {
    await ensureTables(conn)
    const [rows] = await conn.query(
      'SELECT MAX(trade_date) AS d FROM daily_bar WHERE code = ? AND adjust = ?',
      [code, adjust],
    )
    return rows[0] && rows[0].d ? String(rows[0].d).slice(0, 10) : null
  } finally {
    try { await conn.end() } catch { /* 忽略关闭异常 */ }
  }
}
