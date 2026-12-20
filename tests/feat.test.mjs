// 辨识度候选池（/api/feat/candidates、/api/feat/factor）的日期口径单测。
//
// 回归背景：候选池日期曾经不准，根因有三：
//   1) recentTradeDate() 盲取北京日历日，不做交易日校验 —— 周末也拿当天当 date 去拉情绪池，
//      而上游 fetchPool 对非交易日日期不报错、直接回吐最近一个交易日的池子，于是「日期写周日、数据是周五」。
//   2) diffBars 的 refDate 取 latestBarDate(tableData)（表内各序列最晚日的最大值）。交易日盘中当天的日K
//      尚未由 Cron 落表，表内最新日还是昨天，refDate=昨天 → 没有序列被判 stale → 当天的日K永远拉不到，
//      因子实际算在昨天那根上，与展示的「今天」错位。
//   3) 库读路径把 DATE 解析成 JS Date，rowToBar 里 String(date).slice(0,10) 产出 "Fri Dec 18" 这类
//      星期片段而非日期，泄进 JSON 的 asOf。
//
// 这里不连库、不依赖真实上游：上游日K用构造序列，通过替换 globalThis.fetch 桩住。
import test from 'node:test'
import assert from 'node:assert/strict'
import { diffBars, latestBarDate } from '../workers/backfill.js'
import { resolveTradeDate, clearTradeDateMemo, syncFetchGaps } from '../workers/feat.js'

const TODAY = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
const yyyymmdd = (d) => d.replace(/-/g, '')

/** 构造升序日线，date 为 'YYYY-MM-DD' */
function bars (dates) {
  return dates.map((d, i) => ({
    date: d, open: 100 + i, close: 101 + i, high: 102 + i, low: 99 + i, volume: 100, amount: 1000,
  }))
}

/** 用构造的指数日K桩住上游 push2his 请求；其余请求一律拒绝（测试内不发真实网络请求） */
function stubIndexKline (dates) {
  const realFetch = globalThis.fetch
  const klines = dates.map((d) => [d + ' 15:00:00', '100', '101', '102', '99', '1000', '1000'].join(','))
  globalThis.fetch = async (url) => {
    if (String(url).includes('push2his.eastmoney.com')) {
      return new Response(JSON.stringify({ data: { name: '沪深300', klines } }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('unexpected request: ' + url, { status: 502 })
  }
  return realFetch
}

/** 桩住全部上游请求使其不可达 */
function stubUpstreamDown () {
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('upstream down') }
  return realFetch
}

/**
 * 每个用例前清空交易日判定记忆。判定结果依赖「今天」，记忆键虽已带上日历日，
 * 但同一日历日内的多个用例（如先测交易日、再测非交易日）仍会串用上一次的判定结果。
 */
function beforeEachClear () {
  clearTradeDateMemo()
}

test('交易日判定：末根含今天 → 交易日，date 取今天', async () => {
  beforeEachClear()
  const prev = []
  for (let i = 1; i <= 9; i++) {
    prev.push(new Date(Date.now() + 8 * 3600 * 1000 - i * 86400000).toISOString().slice(0, 10))
  }
  const restore = stubIndexKline([...prev, TODAY])

  const r = await resolveTradeDate({}, undefined)
  assert.equal(r.tradingToday, true)
  assert.equal(r.date, yyyymmdd(TODAY))
  assert.equal(r.lastBar, TODAY)
  assert.equal(r.requested, yyyymmdd(TODAY))
  globalThis.fetch = restore
})

test('非交易日（周末/假期）：回落到上游末根真实交易日，不伪装成日历当天', async () => {
  beforeEachClear()
  const friday = new Date(Date.now() + 8 * 3600 * 1000 - 2 * 86400000).toISOString().slice(0, 10)
  const friday2 = new Date(Date.now() + 8 * 3600 * 1000 - 9 * 86400000).toISOString().slice(0, 10)
  // 末根是周五（今天周日，末根里没有今天）
  const restore = stubIndexKline([friday2, friday])

  const r = await resolveTradeDate({}, undefined)
  assert.equal(r.tradingToday, false)
  assert.equal(r.date, yyyymmdd(friday))
  assert.equal(r.date !== yyyymmdd(TODAY), true, '非交易日不得返回日历当天')
  globalThis.fetch = restore
})

test('指定历史交易日：上游覆盖到该日则原样遵从（支持历史下钻）', async () => {
  beforeEachClear()
  const target = new Date(Date.now() + 8 * 3600 * 1000 - 3 * 86400000).toISOString().slice(0, 10)
  const older = new Date(Date.now() + 8 * 3600 * 1000 - 6 * 86400000).toISOString().slice(0, 10)
  const restore = stubIndexKline([older, target])

  const r = await resolveTradeDate({}, yyyymmdd(target))
  assert.equal(r.date, yyyymmdd(target))
  assert.equal(r.source, 'requested')
  globalThis.fetch = restore
})

test('指定日期超出上游覆盖范围：回落到最新交易日，不硬用指定日', async () => {
  beforeEachClear()
  const friday = new Date(Date.now() + 8 * 3600 * 1000 - 2 * 86400000).toISOString().slice(0, 10)
  const restore = stubIndexKline([friday])

  const r = await resolveTradeDate({}, '19990101')
  assert.equal(r.date, yyyymmdd(friday))
  assert.equal(r.source, 'upstream')
  globalThis.fetch = restore
})

test('上游不可达且无兜底日：退化为请求日期，不抛异常，source=fallback', async () => {
  beforeEachClear()
  const restore = stubUpstreamDown()

  const r = await resolveTradeDate({}, undefined)
  assert.equal(r.source, 'fallback')
  assert.equal(r.date, yyyymmdd(TODAY))
  // 无兜底日时不能假装「今天就是交易日」
  assert.equal(r.tradingToday, false)
  globalThis.fetch = restore
})

test('上游不可达时用调用方给的兜底日（表内最新日），不用日历日', async () => {
  beforeEachClear()
  // 今天周日、上游挂掉：兜底日必须是周五，绝不能把周日当交易日（原 bug 的成因）
  const friday = new Date(Date.now() + 8 * 3600 * 1000 - 2 * 86400000).toISOString().slice(0, 10)
  const restore = stubUpstreamDown()

  const r = await resolveTradeDate({}, undefined, friday)
  assert.equal(r.source, 'fallback')
  assert.equal(r.date, yyyymmdd(friday))
  assert.notEqual(r.date, yyyymmdd(TODAY), '非交易日不得返回日历当天')
  assert.equal(r.tradingToday, false)
  globalThis.fetch = restore
})

test('上游返回空日K（fetchDaily 返回 null 不抛错）：同样走兜底日而非报 source=upstream', async () => {
  beforeEachClear()
  const friday = new Date(Date.now() + 8 * 3600 * 1000 - 2 * 86400000).toISOString().slice(0, 10)
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('push2his.eastmoney.com')) {
      return new Response(JSON.stringify({ data: { name: '沪深300', klines: [] } }), { headers: { 'content-type': 'application/json' } })
    }
    return new Response('x', { status: 502 })
  }

  const r = await resolveTradeDate({}, undefined, friday)
  assert.equal(r.source, 'fallback')
  assert.equal(r.date, yyyymmdd(friday))
  assert.equal(r.lastBar, null)
  globalThis.fetch = realFetch
})

test('diffBars：交易日当天（refDate=今天）必须把「表内止于昨天」的序列判为 stale', () => {
  // 这是修复的核心：旧口径 refDate 取表内最新日（昨天），stale 恒为 0，当天日K永远拉不到
  const yesterday = new Date(Date.now() + 8 * 3600 * 1000 - 86400000).toISOString().slice(0, 10)
  const table = new Map([['600000|raw', bars(Array.from({ length: 20 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`).concat(yesterday))]])

  const staleWithTableRef = diffBars(table, [{ code: '600000', adjust: 'raw' }], latestBarDate(table), 12)
  assert.equal(staleWithTableRef.stale.length, 0, '旧口径：不判 stale（正是要修的陷阱）')

  const staleWithTradeDay = diffBars(table, [{ code: '600000', adjust: 'raw' }], TODAY, 12)
  assert.equal(staleWithTradeDay.stale.length, 1)
  assert.equal(staleWithTradeDay.stale[0].lastDate, yesterday)
})

test('diffBars：非交易日（refDate=表内最新日）不误判 stale', () => {
  const friday = new Date(Date.now() + 8 * 3600 * 1000 - 2 * 86400000).toISOString().slice(0, 10)
  const table = new Map([['600000|raw', bars([`2026-12-14`, `2026-12-15`, friday])]])
  const plan = diffBars(table, [{ code: '600000', adjust: 'raw' }], friday, 12)
  // 数据不足 minBars 走 missing，但不因日期判 stale
  assert.equal(plan.stale.length, 0)
})

test('diffBars：不足 minBars 的序列判 missing，不与 stale 混淆', () => {
  const yesterday = new Date(Date.now() + 8 * 3600 * 1000 - 86400000).toISOString().slice(0, 10)
  const table = new Map([['600001|raw', bars(['2026-12-17', yesterday])]])
  const plan = diffBars(table, [{ code: '600001', adjust: 'raw' }], TODAY, 12)
  assert.equal(plan.missing.length, 1)
  assert.equal(plan.stale.length, 0)
})

test('latestBarDate：空表返回 null，不抛异常', () => {
  assert.equal(latestBarDate(new Map()), null)
})

/**
 * 桩住 push2his，按 secid 返回构造日K。用于验证 syncFetchGaps 的尾部拉取与合并。
 * @param {Object<string, string[]>} map secid（如 '1.600000' / '1.000300'）→ 日期数组
 */
function stubKlineBySecid (map) {
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const su = String(url)
    if (su.includes('push2his.eastmoney.com')) {
      const m = /secid=([^&]+)/.exec(su)
      const dates = m ? map[m[1]] : null
      if (!dates) return new Response(JSON.stringify({ data: { name: '', klines: [] } }), { headers: { 'content-type': 'application/json' } })
      const klines = dates.map((d, i) => [d + ' 15:00:00', String(100 + i), String(101 + i), String(102 + i), String(99 + i), '1000', '1000'].join(','))
      return new Response(JSON.stringify({ data: { name: 'MOCK', klines } }), { headers: { 'content-type': 'application/json' } })
    }
    return new Response('unexpected', { status: 502 })
  }
  return realFetch
}

test('syncFetchGaps：过期作业只拉尾部（≥ lastDate），不重拉整段历史', async () => {
  const yesterday = new Date(Date.now() + 8 * 3600 * 1000 - 86400000).toISOString().slice(0, 10)
  // 表内 20 根、末根为昨天（尚未落今天的日K，即交易日盘内的实际状态）
  const history = []
  for (let i = 20; i >= 1; i--) history.push(new Date(Date.now() + 8 * 3600 * 1000 - i * 86400000).toISOString().slice(0, 10))
  const table = new Map([['600000|raw', bars(history)]])
  const plan = {
    missing: [],
    stale: [{ code: '600000', adjust: 'raw', secid: '1.600000', lastDate: yesterday }],
  }
  // 上游返回 30 根，但只需尾部 2 根（昨日 + 今天）
  const upstream = Array.from({ length: 9 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`)
  const restore = stubKlineBySecid({ '1.600000': [...upstream, yesterday, TODAY] })

  await syncFetchGaps({}, table, plan, TODAY)

  const merged = table.get('600000|raw')
  const dates = merged.map((b) => b.date)
  assert.equal(dates[dates.length - 1], TODAY, '末根应为今天（本次响应即按今天计算）')
  assert.equal(dates[dates.length - 2], yesterday, '次末根应为昨天（同日覆盖刷新，不新增）')
  // 表内 20 根（末根=昨天）+ 尾部新增今天的 1 根；昨天那根是覆盖而非新增
  assert.equal(dates.length, 21, '只应新增今天的一根，不应被上游整段历史覆盖')
  globalThis.fetch = restore
})

test('syncFetchGaps：缺失作业（表内无数据）全量拉取', async () => {
  const table = new Map()
  const plan = {
    missing: [{ code: '600001', adjust: 'raw', secid: '1.600001' }],
    stale: [],
  }
  const dates = Array.from({ length: 15 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`)
  const restore = stubKlineBySecid({ '1.600001': dates })

  await syncFetchGaps({}, table, plan, TODAY)

  assert.equal(table.get('600001|raw').length, 15)
  globalThis.fetch = restore
})

test('syncFetchGaps：基准（idx）优先，保证独立性日期对齐有基准可用', async () => {
  const table = new Map()
  const plan = {
    missing: [
      { code: '000300', adjust: 'idx', secid: '1.000300' },
      { code: '600002', adjust: 'raw', secid: '1.600002' },
    ],
    stale: [],
  }
  const dates = Array.from({ length: 15 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`)
  const restore = stubKlineBySecid({ '1.000300': dates, '1.600002': dates })

  await syncFetchGaps({}, table, plan, TODAY)

  assert.ok(table.get('idx_sh000300|idx'), '基准必须被拉取')
  assert.ok(table.get('600002|raw'), '标的也被拉取')
  globalThis.fetch = restore
})

test('syncFetchGaps：空 plan / 无缺口不发请求', async () => {
  const realFetch = globalThis.fetch
  let called = 0
  globalThis.fetch = async () => { called++; return new Response('x', { status: 502 }) }

  const table = new Map()
  await syncFetchGaps({}, table, null, TODAY)
  await syncFetchGaps({}, table, { missing: [], stale: [] }, TODAY)

  assert.equal(called, 0)
  globalThis.fetch = realFetch
})
