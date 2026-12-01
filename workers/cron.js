/**
 * 定时批量拉取日线并落表（Cloudflare Workers Cron）
 *
 * 触发：wrangler.jsonc triggers.crons
 *   - '5 7 * * 1-5'（07:05 UTC ≈ 15:05 北京，周一至周五）：日线增量落表
 *   - '0 * * * *'（每小时）：四源热门人气股（东财/同花顺/雪球/淘股吧）落 hot_stock
 * 催化分析（analyze/index.mjs）提取标的后也复用 pullOne 异步补拉日线；
 * HTTP 读接口（db/kline/intraday/feat）保持只读。
 *
 * 数据口径：
 *   - watchlist 标的：adjust = 'raw'
 *   - 基准指数：adjust = 'idx'
 *
 * 两种模式：
 *   - env.BACKFILL === 'on'：全量灌历史（首次建库用）
 *   - 默认：增量，仅 upsert 最近 UPSERT_TAIL 根（幂等，重复无害）
 */

import { fetchDaily, INDEXES, stockSecid, indexDbCode } from './fetch/eastmoney.js'
import { fetchAllHot } from './fetch/hot.js'
import { upsertDailyBars, upsertHotStocks } from './store.js'
import { computeSectorSnapshots, saveSectorSnapshots } from './sector.js'

function listOf(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

/** 批量拉取单个标的并落表 */
export async function pullOne(env, code, adjust, secid, tail) {
  const data = await fetchDaily(secid)
  if (!data) {
    console.log('[cron] 取数失败', code, adjust)
    return { code, adjust, ok: false, rows: 0 }
  }
  const bars = tail > 0 && data.bars.length > tail ? data.bars.slice(-tail) : data.bars
  try {
    const rows = await upsertDailyBars(env, code, adjust, bars)
    console.log('[cron] 落表', code, adjust, rows, '最新', bars[bars.length - 1].date)
    return { code, adjust, ok: true, rows }
  } catch (err) {
    console.log('[cron] 写库失败', code, adjust, err.code || err.message)
    return { code, adjust, ok: false, rows: 0, error: String(err.code || err.message) }
  }
}

/**
 * 每小时：并行拉四源热门人气股并整源刷新 hot_stock（单源失败保留旧数据）
 */
export async function pullHot(env) {
  const started = Date.now()
  const sources = await fetchAllHot()
  const results = []
  for (const s of sources) {
    if (!s.items.length) {
      results.push({ source: s.key, ok: false, rows: 0 })
      continue
    }
    try {
      const rows = await upsertHotStocks(env, s.key, s.items)
      results.push({ source: s.key, ok: true, rows })
    } catch (err) {
      console.log('[cron] 热榜写库失败', s.key, err.code || err.message)
      results.push({ source: s.key, ok: false, rows: 0, error: String(err.code || err.message) })
    }
  }
  const ok = results.filter((r) => r.ok).length
  console.log('[cron] 热榜完成 成功', ok + '/' + results.length, '耗时', (Date.now() - started) + 'ms',
    results.map((r) => r.source + ':' + r.rows).join(' '))
  return results
}

/**
 * 行业/概念板块成交额占比：回补最近 20 个交易日快照（17:30 北京定时刷新）
 * 单板块失败跳过，不影响整体；整批失败不动表内旧数据。
 */
export async function pullSectorShare(env) {
  const started = Date.now()
  try {
    // 免费版 Workers 单请求最多 50 个子请求，逐个拉 ~700 个板块日 K 会超限。
    // 改为 fetch 自己的 refresh 端点分批（每次独立 invocation 各有配额），merge 到同一张表。
    const selfUrl = 'https://stock.leesamjay.workers.dev/api/sector-share/refresh'
    const token = String(env.DXX_TOKEN || '')
    const BATCH = 30
    let totalRows = 0
    let firstDate = null
    let lastInfo = null
    // 行业+概念合计约 700 个，分 ~24 批（BATCH=30 给基础取数的重试留足子请求余量）
    for (let offset = 0; offset < 720; offset += BATCH) {
      const res = await fetch(selfUrl + '?offset=' + offset + '&limit=' + BATCH, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token },
      })
      if (!res.ok) {
        const e = await res.text().catch(() => '')
        throw new Error('分批 ' + offset + ' 失败 ' + res.status + ' ' + e.slice(0, 120))
      }
      const r = await res.json()
      if (!r.ok) throw new Error('分批 ' + offset + ' 返回错误: ' + r.error)
      totalRows += r.rows || 0
      if (!firstDate) firstDate = r.date
      lastInfo = r
      // 本批无板块则已到末尾
      if (!(r.industry > 0 || r.concept > 0)) break
      if ((r.industry || 0) + (r.concept || 0) < BATCH) break
    }
    console.log('[cron] 板块占比分批完成', totalRows, '行 最新', firstDate,
      '行业', lastInfo && lastInfo.industry, '概念', lastInfo && lastInfo.concept,
      '耗时', (Date.now() - started) + 'ms')
    return { ok: true, rows: totalRows, date: firstDate }
  } catch (err) {
    console.log('[cron] 板块占比失败', err && err.message)
    return { ok: false, error: String(err && err.message ? err.message : err) }
  }
}

/** 直接计算并落表（供本地脚本/测试使用，单次调用受子请求上限约束） */
export async function pullSectorShareDirect(env) {
  const started = Date.now()
  try {
    const snapshots = await computeSectorSnapshots(env)
    const rows = await saveSectorSnapshots(env, snapshots)
    const last = snapshots[snapshots.length - 1]
    console.log('[cron] 板块占比完成 回补', rows, '日 最新', last && last.date,
      '行业', last && last.industry.count, '概念', last && last.concept.count,
      '耗时', (Date.now() - started) + 'ms')
    return { ok: true, rows, date: last && last.date }
  } catch (err) {
    console.log('[cron] 板块占比失败', err && err.message)
    return { ok: false, error: String(err && err.message ? err.message : err) }
  }
}

/**
 * Cron 入口：按触发器分发——每小时热榜 / 17:30 板块占比 / 每日日线批量落表
 * 可通过 controller.cron === 'BACKFILL' 或 env.BACKFILL === 'on' 切换全量模式
 */
export async function scheduled(controller, env, ctx) {
  const cron = controller && controller.cron
  if (cron === '0 * * * *' || cron === 'HOT') return pullHot(env)
  if (cron === '30 9 * * 1-5' || cron === 'SECTOR') return pullSectorShare(env)

  const started = Date.now()
  const watchlist = listOf(env.WATCHLIST)
  const indexes = listOf(env.INDEX_CODES)
  const backfill = env.BACKFILL === 'on' || (controller && controller.cron === 'BACKFILL')
  const tail = backfill ? 0 : Math.max(60, Number(env.UPSERT_TAIL) || 120)

  if (!watchlist.length && !indexes.length) {
    console.log('[cron] 未配置 WATCHLIST / INDEX_CODES，跳过')
    return
  }

  const results = []

  for (const code of watchlist) {
    if (!/^\d{6}$/.test(code)) { console.log('[cron] 非法代码跳过', code); continue }
    results.push(await pullOne(env, code, 'raw', stockSecid(code), tail))
  }

  for (const code of indexes) {
    if (!/^\d{6}$/.test(code)) { console.log('[cron] 非法指数代码跳过', code); continue }
    // 落表 code 必须与读侧一致（indexDbCode → idx_sh000300），否则因子接口读的那组永远不更新
    const dbCode = indexDbCode(code) || code
    results.push(await pullOne(env, dbCode, 'idx', INDEXES[code] || stockSecid(code), tail))
  }

  const ok = results.filter((r) => r.ok).length
  console.log('[cron] 完成', mode(backfill), '成功', ok + '/' + results.length, '耗时', (Date.now() - started) + 'ms')
}

function mode(backfill) {
  return backfill ? '全量' : '增量'
}

/** 供本地 test-scheduled 与诊断复用的导出（不暴露 HTTP） */
export async function runBackfill(env) {
  const watchlist = listOf(env.WATCHLIST)
  const indexes = listOf(env.INDEX_CODES)
  const results = []
  for (const code of watchlist) {
    if (/^\d{6}$/.test(code)) results.push(await pullOne(env, code, 'raw', stockSecid(code), 0))
  }
  for (const code of indexes) {
    if (/^\d{6}$/.test(code)) results.push(await pullOne(env, indexDbCode(code) || code, 'idx', INDEXES[code] || stockSecid(code), 0))
  }
  return results
}
