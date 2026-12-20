/**
 * 量能全天预测（Cloudflare Workers）
 *
 * 思路——**历史同刻比率法**：对每个已收盘的历史交易日 d，算
 *   R_d(t) = 全天成交额 / 该时刻累计成交额
 * 预测 = 今日该时刻累计 × median_d(R_d(t))
 *
 * 选型依据（31 天实测回测，逐日只用该日之前的历史，防泄漏）：
 *   历史同刻比率·中位数   中位误差 3.30% / 均值 4.61%
 *   历史比率·均值         3.76% / 4.81%
 *   历史比率·近期加权     3.75% / 4.97%
 *   前一交易日比率        6.32% / 7.88%
 *   线性外推（原页面口径） 28.87% / 77.40%
 * 中位数最优且无需调参；区间直接取历史比率的 P10/P90，实测覆盖率 92%。
 *
 * 为什么用比率而不是绝对值：比率对缩量/放量周期自动适配，市场从 6000 亿切到 1.5 万亿无需重调，
 * 这是它比「取近期日均成交额」强的根本原因。
 *
 * 剖面分两段，因为上游给的历史深度不同：
 *   - 开市段 09:30-09:34：5 分钟线首点是 09:35，覆盖不到，只能用分时 1 分钟（ndays 上限 5 天）
 *   - 09:35 起：5 分钟线可回约 31 天；非整 5 分钟的时刻按时间线性插值
 *
 * 防泄漏：剖面只收**已收盘**的历史日——按「当日 K 线点数是否完整」判定，盘中当日点数不足
 * 自然被排除，绝不使用当日后续分钟，否则预测会自证准确、回测失去意义。
 */

import { fetchMinuteKlines, fetchTrendsDays } from './fetch/eastmoney.js'

const MARKETS = [
  { secid: '1.000001' }, // 上证指数
  { secid: '0.399001' }, // 深证成指
]

/** 1 分钟剖面覆盖到的时刻（5 分钟线首点 09:35 之前的部分） */
const OPEN_END = '09:34'

function toMin (t) {
  const p = String(t).split(':')
  return Number(p[0]) * 60 + Number(p[1])
}

function medianOf (values) {
  const s = values.slice().sort((a, b) => a - b)
  const n = s.length
  if (!n) return null
  const mid = Math.floor(n / 2)
  return n % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/** 已排序数组取分位（q 为 0-1），越界取端点 */
function quantileOf (sorted, q) {
  if (!sorted.length) return null
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))]
}

/**
 * 把若干「逐分钟成交额」数据集合并成逐日累计曲线，只保留**完整交易日**。
 *
 * 完整性按「点数达到候选日最大点数的 90%」判定，不写死根数：上游实际返回的点数会随接口
 * 略有浮动（实测 1 分钟分时每天 240 个时刻点，5 分钟线 48 根），写死阈值会误杀整日；
 * 而盘中当日、半日休市的点数明显更少（约为一半），90% 这道线足以把它们排除——这是防泄漏的主要手段。
 */
function collectDays (datasets) {
  const byDate = new Map()
  for (const rows of datasets) {
    if (!rows) continue
    for (const row of rows) {
      if (!Number.isFinite(row.amount) || row.amount <= 0) continue
      if (!byDate.has(row.date)) byDate.set(row.date, new Map())
      const mins = byDate.get(row.date)
      mins.set(row.time, (mins.get(row.time) || 0) + row.amount)
    }
  }

  const counts = [...byDate.values()].map((mins) => mins.size)
  const max = counts.length ? counts.reduce((a, b) => Math.max(a, b), 0) : 0
  const minFull = Math.floor(max * 0.9)

  const days = []
  for (const [date, mins] of byDate) {
    const times = [...mins.keys()].sort()
    if (times.length < minFull) continue
    let sum = 0
    const cum = []
    for (const t of times) {
      sum += mins.get(t)
      cum.push(sum)
    }
    days.push({ date, times, cum, total: sum })
  }
  days.sort((a, b) => (a.date < b.date ? -1 : 1))
  return days
}

/** 由逐日曲线生成「时刻 → 比率中位数 + P10/P90 + 样本数」剖面 */
function buildEntries (days, times) {
  const entries = []
  for (const t of times) {
    const ratios = days
      .map((d) => {
        const i = d.times.indexOf(t)
        return i >= 0 && d.total > 0 ? d.total / d.cum[i] : null
      })
      .filter((v) => v != null)
    if (!ratios.length) continue
    const s = ratios.slice().sort((a, b) => a - b)
    entries.push({
      t,
      ratio: medianOf(ratios),
      lo: quantileOf(s, 0.1),
      hi: quantileOf(s, 0.9),
      n: ratios.length,
    })
  }
  return entries
}

/**
 * 构建量能剖面（5 分钟网格 + 开市 1 分钟段）
 * @param {object} [fetchers] 注入取数函数（测试用）：{ minuteKlines, trendsDays }，缺省走真实上游
 * @returns {Promise<{grid:Array, open:Array, builtAt:string}|null>} 取不到任何历史时返回 null
 */
export async function buildAmountProfile (fetchers) {
  const em = fetchers || {}
  const minuteKlines = em.minuteKlines || ((secid, opt) => fetchMinuteKlines(secid, opt))
  const trendsDays = em.trendsDays || ((secid, opt) => fetchTrendsDays(secid, opt))

  const [gridRaw, openRaw] = await Promise.all([
    Promise.all(MARKETS.map((m) => minuteKlines(m.secid, { klt: 5, limit: 5000 }))),
    Promise.all(MARKETS.map((m) => trendsDays(m.secid, { ndays: 5 }))),
  ])

  const gridDays = collectDays(gridRaw)
  const openDays = collectDays(openRaw)

  // 5 分钟网格取最后一个完整日的时刻序列（每日一致：09:35…11:30、13:05…15:00）
  const grid = gridDays.length
    ? buildEntries(gridDays, gridDays[gridDays.length - 1].times)
    : []
  // 开市段取 1 分钟数据里 09:34 及之前的时刻
  const openTimes = openDays.length
    ? openDays[openDays.length - 1].times.filter((t) => t <= OPEN_END)
    : []
  const open = buildEntries(openDays, openTimes)

  if (!grid.length && !open.length) return null
  return { grid, open, builtAt: new Date().toISOString() }
}

function todayBJ () {
  // 数据源按北京时间出日期，统一按北京时间取「今天」，避免本机时区在跨日瞬间对不上
  const d = new Date(Date.now() + 8 * 3600 * 1000)
  const p = (v) => String(v).padStart(2, '0')
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate())
}

let profileCache = null // { date, profile }

/**
 * 取当日剖面，按日期缓存：剖面只依赖已收盘的历史日，一天内不变，
 * 盘中每次预测只是一次乘法，不必随页面轮询重复拉上游。
 * 构建失败时保留上一次的剖面（可能是上一交易日构建的），避免整页降级。
 */
export async function getAmountProfile () {
  const today = todayBJ()
  if (profileCache && profileCache.date === today && profileCache.profile) {
    return profileCache.profile
  }
  try {
    const profile = await buildAmountProfile()
    if (profile) {
      profileCache = { date: today, profile }
      return profile
    }
  } catch (err) {
    console.log('[forecast] 剖面构建失败：', err && err.message)
  }
  return profileCache && profileCache.profile ? profileCache.profile : null
}

/** 开市段：精确匹配，找不到则取不晚于该时刻的最后一个点；早于首点返回 null */
function pickOpen (open, t) {
  if (!open.length) return null
  if (toMin(t) < toMin(open[0].t)) return null
  let hit = null
  for (const e of open) {
    if (e.t <= t) hit = e
    else break
  }
  return hit
}

/** 5 分钟网格：两端夹住后按时间线性插值；早于首点取首点，晚于末点取末点 */
function interpGrid (grid, t) {
  if (!grid.length) return null
  const first = grid[0]
  const last = grid[grid.length - 1]
  if (toMin(t) <= toMin(first.t)) return first
  if (toMin(t) >= toMin(last.t)) return last
  for (let i = 0; i + 1 < grid.length; i += 1) {
    const a = grid[i]
    const b = grid[i + 1]
    if (t >= a.t && t < b.t) {
      const f = (toMin(t) - toMin(a.t)) / (toMin(b.t) - toMin(a.t))
      return {
        t,
        ratio: a.ratio + (b.ratio - a.ratio) * f,
        lo: a.lo + (b.lo - a.lo) * f,
        hi: a.hi + (b.hi - a.hi) * f,
        n: Math.min(a.n, b.n),
      }
    }
  }
  return last
}

/**
 * 按当前时刻实时推算全天成交额
 * @param {object|null} profile buildAmountProfile / getAmountProfile 的结果
 * @param {string} time 当前时刻 HH:MM
 * @param {number} cum 当前累计成交额（元）
 * @returns {{value:number, low:number, high:number, samples:number, source:string}|null}
 *          金额单位与 cum 一致（元）。剖面缺失、时刻无对应点或累计为 0 时返回 null，由页面降级为 `--`。
 */
export function forecastAt (profile, time, cum) {
  if (!profile || !Number.isFinite(cum) || cum <= 0) return null
  const t = String(time || '')
  if (!/^\d{1,2}:\d{2}$/.test(t)) return null

  const isOpen = toMin(t) <= toMin(OPEN_END)
  const hit = isOpen ? pickOpen(profile.open, t) : interpGrid(profile.grid, t)
  // 开市段取不到比率时不回落到 5 分钟网格：09:35 的比率（约 9 倍）套在 09:30 上会得出
  // 一个看起来合理实则错一个数量级的数，宁可不给
  if (!hit || !Number.isFinite(hit.ratio) || hit.ratio <= 0) return null

  return {
    value: cum * hit.ratio,
    low: cum * (hit.lo != null ? hit.lo : hit.ratio),
    high: cum * (hit.hi != null ? hit.hi : hit.ratio),
    samples: hit.n || 0,
    source: isOpen ? 'open1m' : 'grid5m',
  }
}
