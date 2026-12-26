/**
 * 定时批量拉取日线并落表（Cloudflare Workers Cron）
 *
 * 触发：wrangler.jsonc triggers.crons
 *   - '5 7 * * 1-5'（07:05 UTC ≈ 15:05 北京，周一至周五）：日线增量落表
 *   - '0 * * * *'（每小时）：四源热门人气股（东财/同花顺/雪球/淘股吧）落 hot_stock
 * 催化分析（analyze/index.mjs）提取标的后也复用 pullOne 异步补拉日线；
 * HTTP 读接口（db/intraday/feat）保持只读；kline 回退东方财富时同步落表。
 *
 * 数据口径：
 *   - 基准指数：adjust = 'idx'
 *
 * 增量模式：仅 upsert 最近 UPSERT_TAIL 根（幂等，重复无害）
 */

import { fetchDaily, INDEXES, stockSecid, indexDbCode } from './fetch/eastmoney.js'
import { fetchAllHot } from './fetch/hot.js'
import { upsertDailyBars, upsertHotStocks } from './store.js'
import { computeSectorSnapshots, saveSectorSnapshots } from './sector.js'
import { runDailyReport, retryDailyReport } from './report/index.mjs'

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
 * 行业/概念板块成交额占比：当日快照（17:30 北京定时刷新）
 * 东财只拉当日 clist 成交额（不再逐板块回拉历史日K），趋势从表内历史快照累积；
 * 单次调用子请求降为个位数，无需再分批自调用 refresh 端点。
 */
export async function pullSectorShare(env) {
  const started = Date.now()
  try {
    const snapshots = await computeSectorSnapshots(env)
    const rows = await saveSectorSnapshots(env, snapshots)
    const last = snapshots[snapshots.length - 1]
    console.log('[cron] 板块占比完成 当日', rows, '行 日期', last && last.date,
      '行业', last && last.industry.count, '概念', last && last.concept.count,
      '耗时', (Date.now() - started) + 'ms')
    return { ok: true, rows, date: last && last.date }
  } catch (err) {
    console.log('[cron] 板块占比失败', err && err.message)
    return { ok: false, error: String(err && err.message ? err.message : err) }
  }
}

/** 直接计算并落表（供本地脚本/测试使用，与 pullSectorShare 同源） */
export async function pullSectorShareDirect(env) {
  return pullSectorShare(env)
}

/**
 * Cron 入口：按触发器分发——每小时热榜 / 17:30 板块占比 / 18:10 收盘日报 / 19:10 日报兜底 / 每日日线批量落表（增量）
 */
export async function scheduled(controller, env, ctx) {
  const cron = controller && controller.cron
  if (cron === '0 * * * *' || cron === 'HOT') return pullHot(env)
  if (cron === '30 9 * * 1-5' || cron === 'SECTOR') return pullSectorShare(env)
  // 10:10 UTC = 18:10 北京：收盘日报生成并推钉钉；11:10 UTC = 19:10 北京：兜底重推 / 龙虎榜补发
  if (cron === '10 10 * * 1-5' || cron === 'REPORT') return runDailyReport(env)
  if (cron === '10 11 * * 1-5' || cron === 'REPORT_RETRY') return retryDailyReport(env)

  const started = Date.now()
  const indexes = listOf(env.INDEX_CODES)
  const tail = Math.max(60, Number(env.UPSERT_TAIL) || 120)

  if (!indexes.length) {
    console.log('[cron] 未配置 INDEX_CODES，跳过')
    return
  }

  const results = []

  for (const code of indexes) {
    if (!/^\d{6}$/.test(code)) { console.log('[cron] 非法指数代码跳过', code); continue }
    // 落表 code 必须与读侧一致（indexDbCode → idx_sh000300），否则因子接口读的那组永远不更新
    const dbCode = indexDbCode(code) || code
    results.push(await pullOne(env, dbCode, 'idx', INDEXES[code] || stockSecid(code), tail))
  }

  const ok = results.filter((r) => r.ok).length
  console.log('[cron] 完成 增量 成功', ok + '/' + results.length, '耗时', (Date.now() - started) + 'ms')
}

/** 供本地脚本与诊断复用的全量灌历史导出（不暴露 HTTP） */
export async function runBackfill(env) {
  const indexes = listOf(env.INDEX_CODES)
  const results = []
  for (const code of indexes) {
    if (/^\d{6}$/.test(code)) results.push(await pullOne(env, indexDbCode(code) || code, 'idx', INDEXES[code] || stockSecid(code), 0))
  }
  return results
}
