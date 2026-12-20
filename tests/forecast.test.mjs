// 量能全天预测（workers/forecast.js）单测：剖面构建的防泄漏规则、比率查找与插值、边界降级。
// 不取数、不连库——buildAmountProfile 通过注入的取数函数喂构造数据。
import test from 'node:test'
import assert from 'node:assert/strict'
import { forecastAt, buildAmountProfile } from '../workers/forecast.js'
import { parseMinuteKlines } from '../workers/fetch/eastmoney.js'

const pad2 = (v) => String(v).padStart(2, '0')
const fmtTime = (m) => pad2(Math.floor(m / 60)) + ':' + pad2(m % 60)

/** 5 分钟线时刻：09:35…11:30、13:05…15:00，共 48 根 */
function gridTimes () {
  const out = []
  for (let m = 9 * 60 + 35; m <= 11 * 60 + 30; m += 5) out.push(fmtTime(m))
  for (let m = 13 * 60 + 5; m <= 15 * 60; m += 5) out.push(fmtTime(m))
  return out
}

/** 1 分钟分时时刻：09:30…11:30、13:01…15:00，共 241 根 */
function minuteTimes () {
  const out = []
  for (let m = 9 * 60 + 30; m <= 11 * 60 + 30; m += 1) out.push(fmtTime(m))
  for (let m = 13 * 60 + 1; m <= 15 * 60; m += 1) out.push(fmtTime(m))
  return out
}

/** 均匀分布的一日：每根成交额相同，第 k 根（1 起）累计 = total×k/n，比率 = n/k */
function uniformRows (date, total, times) {
  const step = total / times.length
  return times.map((t) => ({ date, time: t, amount: step }))
}

/** 比率由除法得出，存在浮点尾差，用容差比较 */
function eqRatio (actual, expected, msg) {
  assert.ok(Math.abs(actual - expected) < 1e-9, (msg || '比率不符') + `：期望 ${expected}，实际 ${actual}`)
}

// 用实测比率构造的剖面：开市段 5 天样本，5 分钟网格 31 天样本
const profile = {
  grid: [
    { t: '09:35', ratio: 9.28, lo: 7.78, hi: 10.66, n: 31 },
    { t: '09:40', ratio: 7.60, lo: 6.40, hi: 9.10, n: 31 },
    { t: '15:00', ratio: 1.01, lo: 1.00, hi: 1.03, n: 31 },
  ],
  open: [
    { t: '09:30', ratio: 111.59, lo: 97.76, hi: 125.55, n: 5 },
    { t: '09:31', ratio: 22.25, lo: 19.28, hi: 25.78, n: 5 },
    { t: '09:34', ratio: 10.0, lo: 8.5, hi: 11.6, n: 5 },
  ],
}

test('forecastAt：网格整点直接取该时刻比率，区间按 P10/P90 同步缩放', () => {
  const fc = forecastAt(profile, '09:35', 1000)
  assert.equal(fc.value, 9280)
  assert.equal(fc.low, 7780)
  assert.equal(fc.high, 10660)
  assert.equal(fc.samples, 31)
  assert.equal(fc.source, 'grid5m')
})

test('forecastAt：开市段走 1 分钟剖面（9:30 累计 150 亿 → 约 1.67 万亿）', () => {
  const fc = forecastAt(profile, '09:30', 150)
  assert.equal(fc.source, 'open1m')
  assert.equal(fc.samples, 5)
  assert.equal(fc.value, 16738.5)
  assert.equal(fc.low, 14664)
  assert.equal(fc.high, 18832.5)
})

test('forecastAt：非整 5 分钟的时刻按时间线性插值', () => {
  // 09:37 落在 09:35(9.28) 与 09:40(7.60) 之间，f = 2/5 → 9.28 + (7.60-9.28)×0.4 = 8.608
  const fc = forecastAt(profile, '09:37', 1000)
  assert.equal(fc.source, 'grid5m')
  assert.equal(Number(fc.value.toFixed(2)), 8608)
  assert.equal(Number(fc.low.toFixed(2)), 7228)
  assert.equal(Number(fc.high.toFixed(2)), 10036)
})

test('forecastAt：开市段取不到比率时不回落到 5 分钟网格', () => {
  // 1 分钟历史缺失时，若拿 09:35 的 9.28 倍套在 09:30 上，会得出一个看起来合理、实则错一个数量级的数
  const fc = forecastAt({ grid: profile.grid, open: [] }, '09:30', 150)
  assert.equal(fc, null)
})

test('forecastAt：早于开市首点、晚于末点的处理', () => {
  assert.equal(forecastAt(profile, '09:29', 150), null, '早于 09:30 无剖面点')
  const late = forecastAt(profile, '15:30', 1000)
  assert.equal(late.value, 1010, '晚于末点取末点（收盘后预测即实际）')
})

test('forecastAt：剖面缺失、累计为 0、时刻非法一律返回 null', () => {
  assert.equal(forecastAt(null, '10:00', 1000), null)
  assert.equal(forecastAt(profile, '10:00', 0), null)
  assert.equal(forecastAt(profile, '10:00', Number.NaN), null)
  assert.equal(forecastAt(profile, '10:00', -5), null)
  assert.equal(forecastAt(profile, '不是时刻', 1000), null)
  assert.equal(forecastAt(profile, '', 1000), null)
})

test('buildAmountProfile：只收点数完整的交易日，盘中当日被排除（防泄漏）', async () => {
  // 每个市场返回扁平的行列表；此处把多日数据摊平后交给桩
  const gridRows = [
    ...uniformRows('2026-12-16', 1000, gridTimes()),
    ...uniformRows('2026-12-17', 2000, gridTimes()),
    ...uniformRows('2026-12-18', 3000, gridTimes()),
    // 盘中当日：只有 20 根，必须被排除
    ...uniformRows('2026-12-21', 9999, gridTimes().slice(0, 20)),
  ]
  const profile2 = await buildAmountProfile({
    minuteKlines: async (secid) => (secid === '1.000001' ? gridRows : []),
    trendsDays: async () => [],
  })

  assert.ok(profile2)
  assert.equal(profile2.grid.length, 48)
  assert.equal(profile2.grid[0].n, 3, '样本数应为 3 个完整日，不含盘中当日')
  assert.equal(profile2.grid[0].t, '09:35')
  eqRatio(profile2.grid[0].ratio, 48, '均匀分布时 09:35 的比率 = 48/1')
  assert.equal(profile2.open.length, 0, '无 1 分钟历史时开市段为空')
})

test('buildAmountProfile：比率与成交额水平无关（缩量/放量周期自动适配）', async () => {
  const profile2 = await buildAmountProfile({
    minuteKlines: async (secid) => (secid === '1.000001'
      ? [
        ...uniformRows('2026-12-16', 1000, gridTimes()),
        ...uniformRows('2026-12-17', 9000, gridTimes()),
      ]
      : []),
    trendsDays: async () => [],
  })
  // 两天成交额相差 9 倍，比率剖面完全一致
  eqRatio(profile2.grid[0].ratio, 48)
  eqRatio(profile2.grid[1].ratio, 24)
  eqRatio(profile2.grid[2].ratio, 16)
})

test('buildAmountProfile：开市段只取 09:34 及之前的 1 分钟点', async () => {
  const profile2 = await buildAmountProfile({
    minuteKlines: async () => [],
    trendsDays: async (secid) => (secid === '1.000001'
      ? [
        ...uniformRows('2026-12-17', 100, minuteTimes()),
        ...uniformRows('2026-12-18', 200, minuteTimes()),
      ]
      : []),
  })

  assert.deepEqual(
    profile2.open.map((e) => e.t),
    ['09:30', '09:31', '09:32', '09:33', '09:34'],
  )
  assert.equal(profile2.open[0].n, 2)
  eqRatio(profile2.open[0].ratio, 241, '均匀分布时 09:30 的比率 = 241/1')
})

test('buildAmountProfile：上游全空时返回 null，由页面降级', async () => {
  const profile2 = await buildAmountProfile({
    minuteKlines: async () => [],
    trendsDays: async () => [],
  })
  assert.equal(profile2, null)
})

test('buildAmountProfile：单市场取数失败不影响另一市场', async () => {
  const profile2 = await buildAmountProfile({
    minuteKlines: async (secid) => {
      if (secid === '1.000001') return null // 上证失败
      return uniformRows('2026-12-18', 1000, gridTimes())
    },
    trendsDays: async () => [],
  })
  assert.ok(profile2)
  assert.equal(profile2.grid[0].n, 1, '只拿到深证一个市场，样本数为 1')
})

test('端到端：9:30 累计 150 亿、11:00 累计 7600 亿，预测随时刻推进回落', () => {
  // 11:00 的比率用 5 分钟网格插值：09:35(9.28) → 09:40(7.60) 只覆盖到 09:40，
  // 这里直接给一个含 11:00 的网格，模拟真实剖面
  const full = {
    grid: [
      { t: '09:35', ratio: 9.28, lo: 7.78, hi: 10.66, n: 31 },
      { t: '11:00', ratio: 1.85, lo: 1.70, hi: 2.05, n: 31 },
      { t: '15:00', ratio: 1.01, lo: 1.00, hi: 1.03, n: 31 },
    ],
    open: profile.open,
  }
  const atOpen = forecastAt(full, '09:30', 150)
  const atLate = forecastAt(full, '11:00', 7600)

  assert.equal(atOpen.value, 16738.5, '9:30 一万多亿')
  assert.equal(atLate.value, 14060, '11:00 回落到 1.4 万亿量级')
  assert.ok(atLate.value < atOpen.value, '随行情推进，预测值自然回落')
})

test('parseMinuteKlines：把「日期 时刻」拆成 date 与 time', () => {
  // 日线解析（parseKlines）会把整串 c[0] 当日期，分钟线必须单独拆，否则每天被拆成单根
  const bars = parseMinuteKlines([
    '2026-12-18 09:35,3625.95,3626.30,3626.30,3620.59,19646272,29981837824.00',
    '2026-12-18 15:00,3616.69,3619.74,3619.74,3616.69,9214008,13949990912.00',
  ])
  assert.equal(bars.length, 2)
  assert.equal(bars[0].date, '2026-12-18')
  assert.equal(bars[0].time, '09:35')
  assert.equal(bars[0].amount, 29981837824)
  assert.equal(bars[1].time, '15:00')
})

test('parseMinuteKlines：过滤无时刻（日线格式）与收盘价异常的行', () => {
  const bars = parseMinuteKlines([
    '2026-12-18,3625.95,3626.30,3626.30,3620.59,19646272,29981837824.00',
    '2026-12-18 09:35,0,0,0,0,0,0',
  ])
  assert.equal(bars.length, 0)
})
