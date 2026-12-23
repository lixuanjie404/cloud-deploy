/**
 * 辨识度因子只读接口（Cloudflare Workers）
 *
 *   GET /api/feat/factor?codes=600127,002242&bench=000300
 *   GET /api/feat/candidates?limit=30&date=YYYYMMDD   自动扫描全市场涨停/炸板/热门池
 *   GET /api/feat/spec
 *
 * 数据策略：候选池自动扫描全市场（不局限库内标的）；涨停/炸板池按 date 现拉，
 * 热门人气股读 hot_stock 表（每小时 Cron 聚合东财/同花顺/雪球/淘股吧四源，表空回退东财现拉），
 * 涨幅/成交额榜补充非涨停强势股（辨识度不以涨停为前提）。
 * K 线只读 daily_bar 表；缺失（候选池票几乎都不在表内）或过期（最新日 < 表内最晚日）的序列
 * 由 backfill.js 在 ctx.waitUntil 里后台补全：缺失全量落表、过期增量补尾；本次响应不阻塞，
 * 待补全时响应 pending>0 且缓存缩短到 15s，下一次请求即有值。基准与标的按日期对齐（factors.independence）。
 * 名称优先读 stock_list 映射，缺失才查东财。
 *
 * 安全边界（沿用 db.js）：只允许 GET；代码走 6 位数字校验；codes 数量上限；
 * 带 Cache-Control 与数据截止日，明示新鲜度。
 */

import { fetchDaily, fetchPool, fetchHotRank, fetchRankList, fetchQuoteList, fetchName, INDEXES, indexDbCode, stockSecid } from './fetch/eastmoney.js'
import { fetchLimitUpReasons } from './fetch/ths.js'
import { fetchDxxThemes } from './fetch/dxx.js'
import { getDxxToken } from './fetch/dxx-auth.js'
import { HOT_SOURCES } from './fetch/hot.js'
import { readDailyBarsBatch, readBarsWithNames, readHotStocks } from './store.js'
import { diffBars, latestBarDate, dbCodeOf, scheduleBackfill } from './backfill.js'
import { computeKlineFactors, FACTOR_SPEC } from './factors.js'

const CODE = /^\d{6}$/
const MAX_CODES = 20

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

/** GET /api/feat/spec —— 返回单一因子口径表（JS 与 Prompt 共用） */
export function handleSpec() {
  return json({ ok: true, spec: FACTOR_SPEC }, 200, 'public, max-age=300')
}

/**
 * 同步现拉一批缺口并合并进 tableData，让本次响应即可算出 K 线因子。
 *
 * 与 runBarFill 的区别：这里只改本次响应用的内存数据，不写库；写库由后台 backfill 负责。
 *
 * 尾部拉取：「过期」作业（带 lastDate）只保留 ≥ lastDate 的那几根，而不是整段历史。
 * 同步现拉的目的是补上交易日当天那根（以及刷新昨日盘中变动），不是为了重拉全历史；
 * 全历史会让每只标的的响应体大两个数量级，在子请求数受限时只能覆盖少量标的，
 * 结果就是：交易日当天大部分标的的因子仍算在昨天那根上，而响应整体标注为「今天」。
 * 只取尾部则每只标的只增加 1~2 根，同样预算下可以把候选池全部覆盖，本次响应各标的口径一致。
 * 「缺失」作业（表内无数据、无 lastDate）只能全量拉，仍是正确行为。
 *
 * 基准（idx）始终优先，否则日期对齐守卫会把独立性置 null。
 */
const SYNC_FETCH_LIMIT = 24
export async function syncFetchGaps(env, tableData, plan, refDate) {
  if (!plan) return
  const gaps = plan.missing.concat(plan.stale)
  if (!gaps.length) return

  const syncJobs = []
  const benchGap = gaps.find((it) => it.adjust === 'idx')
  if (benchGap) syncJobs.push(benchGap)
  for (const it of gaps) {
    if (syncJobs.length >= SYNC_FETCH_LIMIT) break
    if (syncJobs.indexOf(it) < 0) syncJobs.push(it)
  }
  if (!syncJobs.length) return

  const fetched = await Promise.all(syncJobs.map(async (job) => {
    const data = await fetchDaily(job.secid, { attempts: 1, timeout: 5000 })
    return { job, data }
  }))

  for (const item of fetched) {
    const d = item.data
    if (!d || !d.bars || !d.bars.length) {
      console.log('[feat] 同步现拉失败', item.job.code, item.job.adjust)
      continue
    }
    const key = dbCodeOf(item.job.code, item.job.adjust) + '|' + item.job.adjust
    const prev = tableData.get(key) || []
    // 上游日K的 date 是 'YYYY-MM-DD HH:mm:ss'，表内是 'YYYY-MM-DD'。不归一会让同一天在
    // 按日期合并时被当成两天（各留一份），末根取到带时分秒那份，污染 asOf 与日期对齐。
    const normLast = asOfDate(item.job.lastDate) || (prev.length ? asOfDate(prev[prev.length - 1].date) : null)
    const bars = normLast ? d.bars.filter((b) => asOfDate(b.date) >= normLast) : d.bars
    if (!bars.length) continue

    const byDate = new Map()
    // 归一到 bar 对象本身：只归一 Map 键的话，存进去的对象仍带 'YYYY-MM-DD HH:mm:ss'，
    // 末根取出来还是带时分秒，asOf 与日期对齐照样被污染。
    for (const b of prev) byDate.set(asOfDate(b.date), b)
    for (const b of bars) byDate.set(asOfDate(b.date), Object.assign({}, b, { date: asOfDate(b.date) }))  // 同日覆盖（刷新盘中变动），保留历史
    const merged = Array.from(byDate.values()).sort((a, b) => String(a.date).localeCompare(String(b.date)))
    tableData.set(key, merged)
  }
}

/**
 * GET /api/feat/factor —— 现拉全历史并计算 K 线类因子
 * @param {string} codes 逗号分隔的 6 位标的代码
 * @param {string} bench 基准指数代码（默认 000300 沪深300）
 */
export async function handleFactor(url, env, ctx) {
  const codesRaw = url.searchParams.get('codes') || ''
  const bench = url.searchParams.get('bench') || '000300'

  const codes = codesRaw.split(',').map((s) => s.trim()).filter(Boolean)
  if (!codes.length) return json({ ok: false, error: '缺少 codes 参数' }, 400)
  if (codes.length > MAX_CODES) return json({ ok: false, error: `codes 最多 ${MAX_CODES} 个` }, 400)
  const bad = codes.filter((c) => !CODE.test(c))
  if (bad.length) return json({ ok: false, error: `非法代码: ${bad.join(', ')}` }, 400)
  if (!CODE.test(bench)) return json({ ok: false, error: '基准指数代码需为 6 位数字' }, 400)

  // 一次连接批量读表：基准候选 + 所有标的
  const min = FACTOR_SPEC.window.breakout + FACTOR_SPEC.window.ret + 1
  const benchCandidates = [bench, indexDbCode(bench)]
  const specs = []
  for (const c of benchCandidates) specs.push({ code: c, adjust: 'idx' })
  for (const code of codes) specs.push({ code, adjust: 'raw' })

  let tableData = new Map()
  try {
    tableData = await readDailyBarsBatch(env, specs)
  } catch {
    // 表不可读时全部回退现拉
  }

  // 与候选池同一口径：交易日判定先行，用实际交易日当补全参照（表内最新日对「今天」是过期的）
  let refDate = null
  try {
    // 上游不可达时的兜底用表内最新日，而不是日历日：非交易日拿日历日当交易日会重演原 bug
    const resolved = await resolveTradeDate(env, recentTradeDate(), latestBarDate(tableData))
    refDate = resolved.lastBar || null
  } catch { /* 判定失败则退回表内最新日 */ }
  let plan = null
  try {
    plan = diffBars(tableData, [{ code: bench, adjust: 'idx' }, ...codes.map((code) => ({ code, adjust: 'raw' }))], refDate || latestBarDate(tableData), min)
    pending = plan.missing.length + plan.stale.length
    scheduleBackfill(env, ctx, plan.missing, plan.stale)
  } catch { /* 补全失败不影响返回 */ }

  // 同步现拉缺口：交易日当天标的的日K尚未由 Cron 落表，只靠后台补全的话本次响应的因子
  // 仍会算在昨天那根上。这里同步补齐（含基准），本次响应即按今天的日K计算。
  await syncFetchGaps(env, tableData, plan, refDate)

  function pickTable(candidateCodes, adjust) {
    for (const c of candidateCodes) {
      const bars = tableData.get(c + '|' + adjust)
      if (bars && bars.length >= min) return { bars, source: 'table' }
    }
    return null
  }

  const benchHit = pickTable(benchCandidates, 'idx')
  const benchData = benchHit || await fetchDaily(INDEXES[bench] || stockSecid(bench), { attempts: 1, timeout: 4000 })
  if (!benchData) return json({ ok: false, error: `基准 ${bench} 历史取数失败（已安排后台补全，稍后重试）`, pending }, 502)
  if (benchData && !benchData.source) benchData.source = 'live'

  const results = []
  for (const code of codes) {
    const hit = pickTable([dbCodeOf(code, 'raw')], 'raw')
    const data = hit
    if (!data) {
      results.push({ code, ok: false, error: '表内无日线，已安排后台补全，稍后重试' })
      continue
    }
    const factors = computeKlineFactors(data.bars, benchData.bars)
    const indep = factors.independence
    const label = indep != null && indep > FACTOR_SPEC.thresholds.independence
      ? '独立走势'
      : '普通'
    results.push({
      code,
      ok: true,
      name: data.name || code,
      source: data.source,
      label,
      ...factors,
    })
  }

  const anyOk = results.some((r) => r.ok)
  const asOf = asOfDate(results.find((r) => r.asOf)?.asOf) || asOfDate(benchData.bars[benchData.bars.length - 1].date)

  return json(
    {
      ok: anyOk,
      specVersion: FACTOR_SPEC.version,
      bench,
      benchName: benchData.name || bench,
      asOf,
      pending,
      cacheDaysHint: '情绪池类因子仅约14个日线，K线类因子全历史',
      rows: results,
    },
    200,
    'public, max-age=60, s-maxage=120',
  )
}

/**
 * 最近有数据的日期 YYYYMMDD（按北京时间）。仅作为候选池 date 的缺省初值，
 * 真正的交易日由 resolveTradeDate 用指数日K判定，这里不做交易日校验。
 */
function recentTradeDate() {
  const d = new Date(Date.now() + 8 * 3600 * 1000)
  return d.toISOString().slice(0, 10).replace(/-/g, '')
}

/**
 * 归一化日期为 'YYYY-MM-DD'。接受 'YYYYMMDD'、'YYYY-MM-DD' 以及带时分秒的
 * 'YYYY-MM-DD HH:mm:ss'（上游日K与表内 trade_date 都是这套格式），只取日历日部分。
 */
function toDash(v) {
  const s = String(v == null ? '' : v).replace(/-/g, '')
  return /^(\d{4})(\d{2})(\d{2})/.exec(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : ''
}

/** 北京时间 YYYY-MM-DD */
function beijingToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

/**
 * 归一化日线日期为 'YYYY-MM-DD'。
 * 表内读出的 date 是 Date 对象（本机时区），直接用会破坏 JSON 序列化并污染日期对齐，
 * 统一按北京时间取日历日，字符串入参原样取前 10 位。
 */
function asOfDate(v) {
  if (v == null || v === '') return null
  if (v instanceof Date) return new Date(v.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10)
  return String(v).slice(0, 10)
}

/**
 * 交易日判定：以沪深300日K为基准，判断「今天」是否为交易日，并给出实际应展示的交易日。
 *
 * 为什么不能直接用日历日期：fetchPool 对非交易日的 date 不做区分，一律回吐最近一个交易日的池子
 * （实测 date=今天/昨天/前天返回完全相同的 50 涨停/17 炸板），所以 date 传错不会报错，只会静默给错日期。
 * 这里用上游指数日K末根判定，与《收盘日报》collect.mjs 的 gateAndIndexAmounts 同一口径：
 * 今天能在日K里找到 → 今天就是交易日（盘中即为当日进行中）；找不到 → 展示表内/上游最新的一个交易日。
 *
 * 结果按分钟记忆：判定本身需要一次上游请求，记忆后同一分钟内的多次调用不重复取数；
 * 判定结果（今天是否交易日）在当日内不会翻转，短记忆只影响「今天」这一天的边界，够用且省子请求。
 */
const TRADE_DATE_MEMO_MS = 60 * 1000
const tradeDateMemo = new Map()

/**
 * @param {string} env
 * @param {string} [requested] 调用方请求的日期 YYYYMMDD（缺省即今天）
 * @param {string} [fallbackDate] 上游不可达时的兜底交易日 'YYYY-MM-DD'（通常传表内最新日）。
 *        缺省时退化为请求日期——那在非交易日会把日历日当交易日，正是本次要修的错，故调用方应尽量传。
 * @returns {Promise<{date:string, requested:string, today:string, tradingToday:boolean, source:string, lastBar:string|null}>}
 *   date —— 实际用于拉情绪池与展示的交易日（YYYYMMDD）
 *   requested —— 调用方原始请求日期（YYYYMMDD）
 *   today —— 北京时间今天的日历日
 *   tradingToday —— 今天是否为交易日
 *   source —— 'requested'（指定日即为交易日，按指定日）/ 'upstream'（今天判定，取上游最新交易日）/ 'fallback'（上游不可达，用兜底日）
 */
export async function resolveTradeDate(env, requested, fallbackDate) {
  const today = beijingToday()
  const want = toDash(requested || today)
  // 记忆键必须带上今天的日历日：判定结果取决于「今天」，只按请求日期记忆会让不同日历日
  // （或测试里先后运行的场景）互相串用上一次的判定结果。
  const memoKey = (env && env.TRADE_DATE_CACHE_KEY ? env.TRADE_DATE_CACHE_KEY + '|' : '') + today + '|' + want
  const cached = tradeDateMemo.get(memoKey)
  if (cached && Date.now() - cached.at < TRADE_DATE_MEMO_MS) return cached.value

  // 上游不可达时用兜底日，绝不用日历日顶替交易日（非交易日会把周日当交易日，重演原 bug）
  const fallback = toDash(fallbackDate) || want
  let value
  try {
    // 指数日K作为交易日历：limit 取小值，实测上游忽略 lmt 返回全历史，取回后再截尾
    const bench = await fetchDaily(INDEXES['000300'], { attempts: 2, timeout: 6000 })
    const bars = (bench && bench.bars) || []
    const recent = bars.slice(-15)
    const lastBar = recent.length ? toDash(recent[recent.length - 1].date) : null

    // fetchDaily 失败时返回 null 而非抛错，无日K即视为上游不可用，走与 catch 一致的退化路径
    // （否则会带着 lastBar=null 报 source='upstream'，让下游以为判定成功）
    if (!recent.length) {
      value = { date: fallback.replace(/-/g, ''), requested: want.replace(/-/g, ''), today, tradingToday: false, source: 'fallback', lastBar: null }
    } else if (want === today) {
      // 今天：末根里能找到今天 → 今天就是交易日（盘中即当日进行中）；找不到 → 展示最近一个真实交易日
      const tradingToday = recent.some((b) => toDash(b.date) === today)
      value = {
        date: (tradingToday ? today : (lastBar || today)).replace(/-/g, ''),
        requested: want.replace(/-/g, ''),
        today,
        tradingToday,
        source: 'upstream',
        lastBar,
      }
    } else {
      // 指定历史日期：必须该日在日K里真实存在才按指定日（支持历史下钻）。
      // 不能用 want <= lastBar 这类字符串比较——它对几十年前的日期同样成立，会把明显无效的日期当成交易日。
      const exists = recent.some((b) => toDash(b.date) === want)
      value = {
        date: (exists ? want : (lastBar || want)).replace(/-/g, ''),
        requested: want.replace(/-/g, ''),
        today,
        tradingToday: false,
        source: exists ? 'requested' : 'upstream',
        lastBar,
      }
    }
  } catch {
    // 上游不可达时用兜底日（表内最新日），不退化成日历日：非交易日若拿日历日当交易日，
    // fetchPool 会静默回吐最近交易日的池子，正好重演「日期写周日、数据是周五」的错。
    value = { date: fallback.replace(/-/g, ''), requested: want.replace(/-/g, ''), today, tradingToday: false, source: 'fallback', lastBar: null }
  }

  tradeDateMemo.set(memoKey, { at: Date.now(), value })
  return value
}

/** 清空交易日判定记忆（测试用） */
export function clearTradeDateMemo() {
  tradeDateMemo.clear()
}

/**
 * GET /api/feat/candidates —— 自动扫描全市场候选池
 * 数据源：东财涨停池 + 炸板池（现拉）+ 热门人气股（hot_stock 表，每小时四源聚合：
 * 东财/同花顺/雪球/淘股吧；表空回退东财人气榜现拉）+ 涨幅/成交额榜（补非涨停强势股，剔除 ST）。
 * 辨识度不以涨停为前提：保留约 1/4 名额给未上情绪池/热榜的强势股，
 * 最终按独立性因子降序展示；标注看独立性/连板/炸板，涨停本身不再单独定性。
 * 因子：优先读 daily_bar 缓存，缺失回退现拉；名称优先 stock_list 映射。
 * themes 优先 duanxianxia 异动解析（token 动态获取，带缓存与现拉预算），
 * 回退同花顺涨停池 reason_type；两者皆无为 null，前端回退 industry。
 * 响应级 SWR 缓存：60s内直接命中；10min内先回旧数据并后台刷新（ctx.waitUntil）
 */
const CAND_FRESH_MS = 60 * 1000
const CAND_STALE_MS = 10 * 60 * 1000
const candCache = new Map()

export async function handleCandidates(url, env, ctx) {
  const limit = Math.min(40, Math.max(5, Number(url.searchParams.get('limit')) || 24))
  const requested = url.searchParams.get('date') || recentTradeDate()
  // 交易日判定先行：date 传错（周末/假期）不会让 fetchPool 报错，只会静默回吐最近一个交易日的池子，
  // 所以必须用指数日K把「实际该展示的交易日」定下来，再拿它做缓存键与拉取口径。
  // 上游不可达时用表内基准指数最新日兜底，而不是日历日——非交易日拿日历日当交易日会重演原 bug。
  let fallbackDate = null
  try {
    const benchBars = await readDailyBarsBatch(env, [{ code: indexDbCode('000300'), adjust: 'idx' }], 90)
    fallbackDate = latestBarDate(benchBars)
  } catch { /* 表不可读则无兜底，退化为请求日期 */ }
  const resolved = await resolveTradeDate(env, requested, fallbackDate)
  const date = resolved.date
  const key = date + '|' + limit
  const now = Date.now()
  const hit = candCache.get(key)

  // 待补全的响应不走 stale 复用：补全完成后下一次请求必须立即重算，否则已入库的数据还要多等一轮
  const fresh = hit ? (hit.body.pending ? 15000 : CAND_FRESH_MS) : 0
  if (hit && now - hit.at < fresh) return cachedJson(hit.body, 'hit')
  if (hit && !hit.body.pending && now - hit.at < CAND_STALE_MS) {
    if (!hit.busy) {
      hit.busy = true
      const p = computeCandidates(limit, date, env, ctx, resolved)
        .then(({ body }) => { if (body.ok) candCache.set(key, { at: Date.now(), body }) })
        .catch(() => {})
        .finally(() => { hit.busy = false })
      if (ctx && ctx.waitUntil) ctx.waitUntil(p)
    }
    return cachedJson(hit.body, 'stale')
  }
  const { status, body } = await computeCandidates(limit, date, env, ctx, resolved)
  if (body.ok) candCache.set(key, { at: Date.now(), body })
  return json(body, status, body.pending ? 'public, max-age=15, s-maxage=15' : 'public, max-age=60, s-maxage=120')
}

function cachedJson(body, tag) {
  const res = json(body, 200, body.pending ? 'public, max-age=15, s-maxage=15' : 'public, max-age=60, s-maxage=120')
  res.headers.set('X-Cache', tag)
  return res
}

async function computeCandidates(limit, date, env, ctx, resolved) {
  // refDate：用交易日判定给出的实际交易日当参照，而不是表内最新日。
  // 交易日当天的日K要等收盘后 Cron 才落表，盘内表内最新日仍是昨天，用表内最新日当参照不会标记任何序列
  // 为过期，当天的日K就永远拉不到，因子会一直停在昨天那根上。
  const refDate = (resolved && resolved.lastBar) || toDash(date)

  // 1. 涨停/炸板池、涨幅/成交额榜、热榜落表并行拉取；同花顺涨停解析补炒作题材
  const [zt, zb, rankUp, rankAmt, thsReasons, hotRows0] = await Promise.all([
    fetchPool('zt', date),
    fetchPool('zb', date),
    fetchRankList('f3', 100),
    fetchRankList('f6', 50),
    fetchLimitUpReasons(date).catch(() => new Map()),
    readHotStocks(env).catch(() => []),
  ])

  let hotRows = hotRows0
  const hotFallback = !hotRows.length
  if (hotFallback) {
    const live = await fetchHotRank(50)
    hotRows = live.map((it) => ({ source: 'em', code: it.code, name: '', rank: it.rank, fetchedAt: null }))
  }

  if (!zt.length && !zb.length && !hotRows.length && !rankUp.length && !rankAmt.length) {
    return { status: 502, body: { ok: false, error: '情绪池、热度榜与排行均无数据（可能休市或上游不可达）' } }
  }

  // 热榜聚合：code → { name, sources: [{key,label,rank}], bestRank }
  const labelOf = Object.fromEntries(HOT_SOURCES.map((s) => [s.key, s.label]))
  const hotAgg = new Map()
  const hotBySource = {}
  let hotAsOf = null
  for (const r of hotRows) {
    if (!CODE.test(r.code)) continue
    hotBySource[r.source] = (hotBySource[r.source] || 0) + 1
    if (r.fetchedAt && (!hotAsOf || r.fetchedAt > hotAsOf)) hotAsOf = r.fetchedAt
    let agg = hotAgg.get(r.code)
    if (!agg) {
      agg = { name: '', sources: [], bestRank: Infinity }
      hotAgg.set(r.code, agg)
    }
    if (!agg.name && r.name) agg.name = r.name
    agg.sources.push({ key: r.source, label: labelOf[r.source] || r.source, rank: r.rank })
    if (r.rank < agg.bestRank) agg.bestRank = r.rank
  }

  // 2. 合并去重，打来源标签
  const byCode = new Map()
  function add(item, src, extra) {
    if (!item.code || !CODE.test(item.code)) return
    const prev = byCode.get(item.code)
    const tags = prev ? prev.tags.slice() : []
    if (!tags.includes(src)) tags.push(src)
    byCode.set(item.code, Object.assign({}, prev, item, { tags }, extra || {}))
  }
  for (const it of zt) add(it, '涨停', { lianban: it.lianban, firstSeal: it.firstSeal, industry: it.industry, broken: it.broken })
  for (const it of zb) add(it, '炸板', { lianban: it.lianban, firstSeal: it.firstSeal, industry: it.industry, broken: it.broken })
  for (const [code, agg] of hotAgg) {
    add(agg.name ? { code, name: agg.name } : { code }, '热门', { hotRank: agg.bestRank, hotSources: agg.sources })
  }

  // 涨幅/成交额榜：已入池标的补涨幅/成交额；未入池的进强势股通道
  const rankInfo = new Map()
  for (const it of [...rankUp, ...rankAmt]) {
    const prev = rankInfo.get(it.code)
    if (!prev || (it.changePct || 0) > (prev.changePct || 0)) rankInfo.set(it.code, it)
  }
  for (const [code, it] of rankInfo) {
    const c = byCode.get(code)
    if (c) {
      c.changePct = it.changePct
      c.amount = it.amount
    }
  }
  const strongPool = Array.from(rankInfo.values())
    .filter((it) => !byCode.has(it.code) && it.changePct != null && !/ST/i.test(it.name))
    .sort((a, b) => b.changePct - a.changePct)

  // 3. 选股：热度主通道 + 强势股保留名额（约 1/4，辨识度不以涨停为前提）
  function heatSort(a, b) {
    const ha = hotAgg.get(a.code)
    const hb = hotAgg.get(b.code)
    const na = ha ? ha.sources.length : 0
    const nb = hb ? hb.sources.length : 0
    if (na !== nb) return nb - na
    const ra = ha ? ha.bestRank : Infinity
    const rb = hb ? hb.bestRank : Infinity
    if (ra !== rb) return ra - rb
    if ((b.lianban || 0) !== (a.lianban || 0)) return (b.lianban || 0) - (a.lianban || 0)
    return (b.changePct || 0) - (a.changePct || 0)
  }
  const mainPool = Array.from(byCode.values()).sort(heatSort)
  const strongQuota = Math.max(2, Math.round(limit / 4))
  const picked = mainPool.slice(0, Math.max(0, limit - strongQuota))
  const pickedCodes = new Set(picked.map((c) => c.code))
  let strongPicked = 0
  for (const it of strongPool) {
    if (picked.length >= limit) break
    add({ code: it.code, name: it.name }, '强势', { changePct: it.changePct, amount: it.amount })
    picked.push(byCode.get(it.code))
    pickedCodes.add(it.code)
    strongPicked++
  }
  for (const c of mainPool) {
    if (picked.length >= limit) break
    if (!pickedCodes.has(c.code)) {
      picked.push(c)
      pickedCodes.add(c.code)
    }
  }
  let candidates = picked

  // 4. 单连接一次读齐日线批量 + 名称；并行拉 duanxianxia 异动题材（内部带缓存/预算，不抛出）
  const specs = []
  for (const c of candidates) specs.push({ code: c.code, adjust: 'raw' })
  specs.push({ code: indexDbCode('000300'), adjust: 'idx' })
  // token 动态获取：账号密码登录（进程内缓存，3 天内不重复登录）
  const dxxPromise = getDxxToken(env).then((token) => fetchDxxThemes(candidates.map((c) => c.code), token, date))
  // 补涨幅：涨停/炸板池自带涨幅（fetchPool 的 zdp）；热门股入池时不带涨幅，而涨幅榜（clist 前100）
  // 只覆盖涨幅最高的少数标的，成交额榜（前50）同理——涨幅未进榜的非涨停标的此前 changePct 缺失，
  // 前端显示 --。用 ulist 批量行情（含 f3 涨幅与 f6 成交额）一次补齐，与日线读表、异动题材并行，不阻塞响应。
  const needChg = candidates.filter((c) => c.changePct == null && CODE.test(c.code))
  const quotePromise = needChg.length
    ? fetchQuoteList(needChg.map((c) => stockSecid(c.code)))
    : Promise.resolve(new Map())
  let tableData = new Map()
  let names = new Map()
  try {
    ({ bars: tableData, names } = await readBarsWithNames(env, specs, candidates.map((c) => c.code), 90))
  } catch { /* 回退现拉 */ }
  const dxxThemes = await dxxPromise
  const quotes = await quotePromise
  for (const c of needChg) {
    const q = quotes.get(c.code)
    if (q && q.chgPct != null) {
      c.changePct = q.chgPct
      if (c.amount == null && q.amount != null) c.amount = q.amount
    }
  }

  // 缺失（候选池票几乎都不在表内）→ 后台全量拉取落表；过期 → 后台增量补尾。
  // 本次响应只用表内已有数据，不阻塞；下一次请求（缓存新鲜期已按 pending 缩短）即有值。
  const min = FACTOR_SPEC.window.breakout + FACTOR_SPEC.window.ret + 1
  let pending = 0
  let plan = null
  try {
    plan = diffBars(tableData, [{ code: '000300', adjust: 'idx' }, ...candidates.map((c) => ({ code: c.code, adjust: 'raw' }))], refDate, min)
    pending = plan.missing.length + plan.stale.length
    scheduleBackfill(env, ctx, plan.missing, plan.stale)
  } catch { /* 补全失败不影响返回 */ }

  // 同步现拉一批缺口，让本次响应即可出 K 线因子（含独立性），其余由后台 backfill 落表、下一次请求生效。
  // 限量避免 Workers 子请求超限与响应过慢。
  await syncFetchGaps(env, tableData, plan, refDate)

  const benchKey = indexDbCode('000300') + '|idx'
  const bench = { bars: tableData.get(benchKey) || [] }

  // 名称兜底并行补齐（stock_list 与池内名称都缺的少数标的）
  const needName = candidates.filter((c) => !names.get(c.code) && !c.name)
  await Promise.all(needName.map(async (c) => {
    const n = await fetchName(c.code)
    if (n) names.set(c.code, n)
  }))

  // 5. 逐标的算 K 线因子（只用表内数据；基准与标的按日期对齐，见 factors.independence）
  const rows = []
  for (const c of candidates) {
    const bars = tableData.get(c.code + '|raw')
    const source = bars && bars.length >= min ? 'table' : null
    const name = names.get(c.code) || c.name || ''

    const factors = bars && bars.length >= min && bench.bars.length >= min
      ? computeKlineFactors(bars, bench.bars)
      : { breakout60: null, ret20: null, std20: null, independence: null, asOf: bars && bars.length ? asOfDate(bars[bars.length - 1].date) : null }
    const indep = factors.independence
    const label = indep != null && indep > FACTOR_SPEC.thresholds.independence
      ? '独立走势'
      : ((c.lianban || 0) >= 2 ? '身位核心' : c.tags.includes('炸板') ? '退潮观察' : '普通')

    const dxx = dxxThemes.get(c.code)
    const reason = (dxx && dxx.topic) || thsReasons.get(c.code)
    const themes = reason ? reason.split('+').map((t) => t.trim()).filter(Boolean) : null

    // barDate：该标的因子实际用到的日线末根。与响应顶层的 asOf（= 本次展示的交易日）不同时，
    // 说明该标的的日K还没补到当天，因子算在更早那根上。单独暴露，避免「整体标今天、个别标的其实是昨天」
    // 这种口径不一致被读成全部按今天计算。
    const barDate = bars && bars.length ? asOfDate(bars[bars.length - 1].date) : null

    rows.push({
      code: c.code,
      name,
      tags: c.tags,
      hotRank: c.hotRank || null,
      hotSources: c.hotSources || null,
      lianban: c.lianban || 0,
      firstSeal: c.firstSeal || null,
      industry: c.industry || '',
      themes,
      broken: c.broken || 0,
      changePct: c.changePct != null ? c.changePct : null,
      amount: c.amount != null ? c.amount : null,
      source,
      barDate,
      label,
      ...factors,
    })
  }

  // 展示按独立性降序（辨识度优先，无因子的保持选股顺序排后）
  rows.sort((a, b) => (b.independence ?? -Infinity) - (a.independence ?? -Infinity))

  // asOf 取本次展示的交易日，而不是某一行实际用到的日线末根：顶层 date/asOf 表达「按哪天计算」，
  // 个别标的日K尚未补到当天的情况由各自的 barDate 表达，两者不混在一个字段里。
  // 全部标的日线都缺时（无从计算），回落到实际出现的最晚日线日期。
  const asOf = toDash(date) || rows.find((r) => r.asOf)?.asOf
  // 有多少标的的因子确实按当天日K计算（口径一致性的客观指标，供前端提示与排查）
  const onDateCount = rows.filter((r) => r.barDate === toDash(date)).length
  return {
    status: 200,
    body: {
      ok: true,
      specVersion: FACTOR_SPEC.version,
      // date 为实际用于拉情绪池与计算的交易日（周末/假期自动回落到最近交易日，见 resolveTradeDate）
      date,
      // requested 为调用方原始请求日期，与 date 不同即说明发生过交易日回落，前端可据此提示
      requested: (resolved && resolved.requested) || date,
      tradingToday: !!(resolved && resolved.tradingToday),
      asOf,
      // 因子确实按本次展示的交易日日K计算的标的数（与 count 一致即全部口径统一）
      onDateCount,
      scanned: { zt: zt.length, zb: zb.length, hot: hotAgg.size, strong: strongPicked, hotBySource, hotFallback },
      hotAsOf,
      pending,
      count: rows.length,
      rows,
    },
  }
}

export async function handleFeatRequest(request, env, url, ctx) {
  if (request.method !== 'GET') return json({ ok: false, error: '仅支持 GET' }, 405)

  if (url.pathname === '/api/feat/spec') return handleSpec()
  if (url.pathname === '/api/feat/factor') return await handleFactor(url, env, ctx)
  if (url.pathname === '/api/feat/candidates') return await handleCandidates(url, env, ctx)

  return json({ ok: false, error: '未知接口。可用：/api/feat/factor、/api/feat/candidates、/api/feat/spec' }, 404)
}
