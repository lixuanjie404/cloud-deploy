/**
 * K 线只读接口（Cloudflare Workers）
 *
 *   GET /api/kline/:code?days=120&adjust=raw
 *
 * 与 workers/db.js 的关系：db.js 是通用表浏览器，这里针对日线场景做窄口查询，
 * 只读 daily_bar，未同步或数据库不可用时回退东方财富；只认 6 位代码 + raw/hfq 两种口径。
 *
 * 连接方式：
 *   - 生产：展开 env.HYPERDRIVE 绑定对象直接作为连接参数
 *   - 本地：从 DB_* / MYSQL_* 拼 URI（.dev.vars 里已有 MYSQL_*）
 */

import { createConnection } from 'mysql2/promise'
import { fetchDaily, stockSecid } from './fetch/eastmoney.js'
import { upsertDailyBars } from './store.js'

const CODE = /^\d{6}$/
const ADJUSTS = new Set(['raw', 'hfq'])
const MAX_DAYS = 300
const DEFAULT_DAYS = 120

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

/** 构建 SSL 配置：支持 off / require / verify-ca / verify-identity
 *  - off/disable：不启用 SSL（连本地明文 MySQL 用）
 *  - require：启用 SSL，不校验证书（无需 CA，TiDB Cloud 快速可用）
 *  - verify-ca / verify-identity：校验证书，需配合 MYSQL_SSL_CA 提供 CA 证书内容
 * TiDB Cloud 默认 sslMode=VERIFY_IDENTITY，但 require 模式不校验证书也能连通，无需下载 CA。
 */
function buildSsl(env) {
  const mode = String(env.MYSQL_SSL_MODE || '').trim().toLowerCase()
  if (!mode || mode === 'off' || mode === 'disable') return undefined
  // workerd 的 mysql2 要求 ssl 是对象（不能是 true/false），且不支持 rejectUnauthorized。
  // require / verify-ca / verify-identity 统一返回 {}（启用 SSL + 系统 CA 校验）；
  // verify-ca / verify-identity 配了 MYSQL_SSL_CA 时返回 { ca } 指定 CA。
  if (mode === 'verify-ca' || mode === 'verify-identity') {
    if (env.MYSQL_SSL_CA) return { ca: env.MYSQL_SSL_CA }
  }
  return {}
}

export function connectionOptions(env) {
  if (env.HYPERDRIVE && env.HYPERDRIVE.host) {
    // 逐字段取 mysql2 认识的连接参数。不要整对象展开：wrangler dev 注入的
    // Hyperdrive 绑定可能带 connectionString 等非 mysql2 字段，展开会触发
    // "Ignoring invalid configuration option passed to Connection" 警告。
    const h = env.HYPERDRIVE
    const opts = {
      host: h.host,
      port: Number(h.port) || 3306,
      user: h.user,
      password: h.password,
      disableEval: true,
      dateStrings: true,
      connectTimeout: 10000,
    }
    // 本地模拟的 Hyperdrive 绑定可能不带库名，用环境变量补上
    const database = h.database || env.MYSQL_DATABASE
    if (database) opts.database = database
    return opts
  }

  const host = env.MYSQL_HOST
  if (!host) return null

  // 用对象模式而非 URI：mysql2 的 createConnection(uri, opts) 对 SSL 的传递在部分版本不可靠，
  // TiDB Cloud 强制 TLS，对象模式（ssl 直接挂在连接参数上）与 sync-dingtalk.mjs 一致，已验证可连通。
  // 各模块的 connect() 保留 uri 分支兼容 Hyperdrive，无 uri 时直接 createConnection(opts)。
  return {
    host,
    port: Number(env.MYSQL_PORT) || 3306,
    user: env.MYSQL_USERNAME,
    password: env.MYSQL_PASSWORD,
    database: env.MYSQL_DATABASE,
    ssl: buildSsl(env),
    disableEval: true,
    dateStrings: true,
    connectTimeout: 10000,
  }
}

function intParam(value, fallback, min, max) {
  if (value === null || value === undefined || value === '') return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n < min || n > max) return null
  return n
}

export async function handleKlineRequest(request, env, url) {
  if (request.method !== 'GET') return json({ ok: false, error: '仅支持 GET' }, 405)

  const m = url.pathname.match(/^\/api\/kline\/([^/]+)$/)
  if (!m) return json({ ok: false, error: '用法：/api/kline/:code?days=120&adjust=raw' }, 404)

  const code = decodeURIComponent(m[1])
  if (!CODE.test(code)) return json({ ok: false, error: '股票代码需为 6 位数字' }, 400)

  const days = intParam(url.searchParams.get('days'), DEFAULT_DAYS, 10, MAX_DAYS)
  if (days === null) return json({ ok: false, error: `days 需为 10-${MAX_DAYS} 的整数` }, 400)

  const adjust = url.searchParams.get('adjust') || 'raw'
  if (!ADJUSTS.has(adjust)) return json({ ok: false, error: 'adjust 仅支持 raw 或 hfq' }, 400)

  function success(bars, source) {
    const last = bars[bars.length - 1]
    const prev = bars.length > 1 ? bars[bars.length - 2] : null
    const changePct = prev
      ? Number((((last.close - prev.close) / prev.close) * 100).toFixed(2))
      : null
    return json(
      {
        ok: true,
        code,
        adjust,
        count: bars.length,
        range: { from: bars[0].date, to: last.date },
        latest: { date: last.date, close: last.close, changePct, volume: last.volume },
        source,
        bars,
      },
      200,
      'public, max-age=60, s-maxage=120',
    )
  }

  let bars = []
  const opts = connectionOptions(env)
  if (opts) {
    let conn
    const { uri, ...dbOpts } = opts
    try {
      conn = uri ? await createConnection(uri, dbOpts) : await createConnection(dbOpts)
      const [rows] = await conn.query(
        `SELECT trade_date, open, high, low, close, volume, amount
           FROM daily_bar
          WHERE code = ? AND adjust = ? AND close > 0
          ORDER BY trade_date DESC
          LIMIT ?`,
        [code, adjust, days],
      )
      bars = rows.slice().reverse().map((r) => ({
        date: String(r.trade_date).slice(0, 10),
        open: Number(r.open),
        high: Number(r.high),
        low: Number(r.low),
        close: Number(r.close),
        volume: Number(r.volume),
        amount: Number(r.amount),
      }))
    } catch (err) {
      console.log('[kline] MySQL 读取失败，回退东方财富', err.code || err.message)
    } finally {
      if (conn) { try { await conn.end() } catch { /* 忽略关闭异常 */ } }
    }
  }

  if (bars.length) return success(bars, 'mysql')

  const fallback = await fetchDaily(stockSecid(code), {
    limit: days,
    fqt: adjust === 'hfq' ? 2 : 0,
    attempts: 3,
    timeout: 6000,
  })
  if (!fallback) {
    return json({ ok: false, error: `暂未获取到 ${code} 的 ${adjust} 日线数据，请稍后重试` }, 502)
  }
  try {
    await upsertDailyBars(env, code, adjust, fallback.bars)
  } catch (err) {
    console.log('[kline] 东方财富日线写库失败', code, adjust, err.code || err.message)
  }
  return success(fallback.bars, 'eastmoney')
}
