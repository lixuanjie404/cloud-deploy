/**
 * 收盘日报 · 持续性指标（规则层，设计 §7.5A）
 *
 * 纯函数：输入今日 report + 近 5 日日报 + 热榜原始行 + 板块快照，
 * 输出结构化指标 [{key,label,text,direction}]。direction 只由数值比较得出，不由模型判断。
 * 这些指标是「明日看点」LLM 归纳的唯一信息来源；LLM 失败时也按固定优先级直接渲染前 3 项。
 */

/** 元 → 亿（1 位小数） */
function toYi(v) {
  return v == null || !Number.isFinite(Number(v)) ? null : +(Number(v) / 1e8).toFixed(1)
}

/**
 * @param {object} input
 * @param {object} input.report       buildReport() 结果（当日）
 * @param {object} input.collect      collect() 结果（需要 poolsPrev / breadth.chg）
 * @param {Array}  input.prevReports  listRecentReports()：[{tradeDate, payload}] 升序
 * @param {Array}  input.hotRows      readHotStocks() 原始行（含 fetchedAt）
 */
export function computeIndicators(input) {
  const { report, collect, prevReports = [], hotRows = [] } = input
  const indicators = []

  // 1. 昨日涨停今日表现：红盘率 / 平均涨幅 / 连板晋级率
  const carry = ztCarryover(collect, report)
  if (carry) indicators.push(carry)

  // 2. 封板率（涨停/(涨停+炸板)）vs 近 5 日均值
  const seal = sealRateVsPrev(report, prevReports)
  if (seal) indicators.push(seal)

  // 3. 连板高度 vs 近 5 日
  const height = lianbanHeightVsPrev(report, prevReports)
  if (height) indicators.push(height)

  // 4. 板块占比连续性（sector_share 当日快照：upDays/delta）
  const board = boardContinuity(input.sectorPayload)
  if (board) indicators.push(board)

  // 5. 人气榜连续在榜（hot_stock 3 天窗口）
  const hot = hotStability(hotRows, report)
  if (hot) indicators.push(hot)

  // 6. 热门股席位结构（机构 / 北向净买）
  const lhb = lhbHotStructure(report)
  if (lhb) indicators.push(lhb)

  // watch 候选白名单：标的必须出现在这些数据里
  const watchPool = buildWatchPool(report)

  return { indicators, watchPool }
}

/** 昨日涨停池 → 今日红盘率 / 平均涨幅 / 连板晋级率 */
function ztCarryover(collect, report) {
  const prevZt = (collect && collect.poolsPrev && collect.poolsPrev.zt && collect.poolsPrev.zt.items) || []
  const chg = (collect && collect.breadth && collect.breadth.ok && collect.breadth.chg) || new Map()
  const todayZtCodes = new Set(
    (((collect && collect.pools && collect.pools.zt && collect.pools.zt.items) || [])).map((it) => it.code),
  )
  if (!prevZt.length || !chg.size) return null
  let red = 0
  let sum = 0
  let counted = 0
  for (const it of prevZt) {
    const v = chg.get(it.code)
    if (v == null) continue
    counted++
    sum += v
    if (v > 0) red++
  }
  if (!counted) return null
  const redRatio = +((red / counted) * 100).toFixed(1)
  const avgChg = +(sum / counted).toFixed(2)
  // 晋级：昨日已连板（lbc>=2）且今日再涨停
  const prevLianban = prevZt.filter((it) => (Number(it.lianban) || 1) >= 2)
  const promoted = prevLianban.filter((it) => todayZtCodes.has(it.code)).length
  const promoteRate = prevLianban.length ? +((promoted / prevLianban.length) * 100).toFixed(1) : null
  const direction = redRatio >= 55 ? 'up' : redRatio <= 40 ? 'down' : 'flat'
  const promoteText = promoteRate != null ? `连板晋级率 ${promoteRate}%（${promoted}/${prevLianban.length}）` : '昨日无连板标的可比'
  return {
    key: 'zt_carryover',
    label: '昨日涨停今日表现',
    direction,
    text: `昨日涨停 ${counted} 只今日红盘率 ${redRatio}%、平均涨幅 ${avgChg}%；${promoteText}`,
    confirm: `明日红盘率不低于 ${redRatio}% 且晋级率不降`,
    invalidate: `红盘率跌破 ${Math.max(20, +(redRatio - 20).toFixed(1))}% 或高标集体断板`,
  }
}

/** 封板率 = 涨停 /（涨停 + 炸板），与近 5 日均值比 */
function sealRateVsPrev(report, prevReports) {
  const { ztCount, zbCount } = report.pools
  if (!ztCount) return null
  const today = +((ztCount / (ztCount + (zbCount || 0))) * 100).toFixed(1)
  const prevVals = prevReports
    .map((r) => {
      const p = r.payload && r.payload.report && r.payload.report.pools
      return p && p.ztCount ? (p.ztCount / (p.ztCount + (p.zbCount || 0))) * 100 : null
    })
    .filter((v) => v != null)
  if (!prevVals.length) {
    return {
      key: 'seal_rate', label: '封板率', direction: 'flat',
      text: `今日封板率 ${today}%（涨停 ${ztCount}、炸板 ${zbCount || 0}），无近 5 日可比数据`,
      confirm: '封板率维持在 70% 以上', invalidate: '封板率跌破 60%',
    }
  }
  const avg = +(prevVals.reduce((a, b) => a + b, 0) / prevVals.length).toFixed(1)
  const direction = today >= avg + 2 ? 'up' : today <= avg - 2 ? 'down' : 'flat'
  return {
    key: 'seal_rate', label: '封板率', direction,
    text: `今日封板率 ${today}%（涨停 ${ztCount}、炸板 ${zbCount || 0}），近 ${prevVals.length} 日均值 ${avg}%`,
    confirm: `封板率保持在 ${avg}% 上方`,
    invalidate: `封板率跌破 ${Math.max(40, +(avg - 10).toFixed(1))}%`,
  }
}

/** 连板高度（最高板）vs 近 5 日 */
function lianbanHeightVsPrev(report, prevReports) {
  const todayMax = report.pools.lianban.length ? report.pools.lianban[0].ban : (report.pools.ztCount ? 1 : null)
  if (todayMax == null) return null
  const prevMax = prevReports
    .map((r) => {
      const p = r.payload && r.payload.report && r.payload.report.pools
      return p && Array.isArray(p.lianban) && p.lianban.length ? p.lianban[0].ban : (p && p.ztCount ? 1 : null)
    })
    .filter((v) => v != null)
  const prevAvg = prevMax.length ? +(prevMax.reduce((a, b) => a + b, 0) / prevMax.length).toFixed(1) : null
  const direction = prevAvg == null ? 'flat' : todayMax > prevAvg ? 'up' : todayMax < prevAvg ? 'down' : 'flat'
  const top = report.pools.lianban[0]
  const topText = top ? `最高 ${top.ban} 板（${(top.names || []).slice(0, 3).join('、')}）` : '无 2 板以上'
  return {
    key: 'lianban_height', label: '连板高度', direction,
    text: `今日连板高度：${topText}；近 ${prevMax.length || '—'} 日均值 ${prevAvg == null ? '—' : prevAvg} 板`,
    confirm: `高度维持 ${Math.max(2, todayMax)} 板以上`,
    invalidate: '最高板明日断板且无新高位接力',
  }
}

/** 板块占比连续性：连升 ≥3 日且当日仍在升的板块（行业 + 概念合并） */
function boardContinuity(sectorPayload) {
  if (!sectorPayload) return null
  const all = []
  for (const group of [sectorPayload.industry, sectorPayload.concept]) {
    for (const b of (group && group.boards) || []) {
      if ((Number(b.upDays) || 0) >= 3 && Number(b.delta) > 0) {
        all.push({ name: b.name, latest: b.latest, delta: b.delta, upDays: b.upDays })
      }
    }
  }
  if (!all.length) return null
  all.sort((a, b) => b.delta - a.delta)
  const top = all.slice(0, 3)
  const text = top
    .map((b) => `${b.name} 占比 ${b.latest}%（连升 ${b.upDays} 日，环比 +${b.delta}pt）`)
    .join('；')
  return {
    key: 'board_continuity', label: '板块占比连续性', direction: 'up',
    text: `${text}（口径：成交额占比，sector_share 快照）`,
    confirm: `首位板块 ${top[0].name} 明日占比不低于 ${top[0].latest}%`,
    invalidate: `${top[0].name} 占比回落逾 1pt 或涨停家数明显减少`,
  }
}

/** 人气榜连续在榜：hot_stock 3 天窗口内出现 ≥2 个不同日期的标的 */
function hotStability(hotRows, report) {
  if (!Array.isArray(hotRows) || !hotRows.length) return null
  const byCode = new Map()
  for (const r of hotRows) {
    if (!r.code) continue
    let it = byCode.get(r.code)
    if (!it) { it = { code: r.code, name: r.name || '', dates: new Set(), bestRank: 999 }; byCode.set(r.code, it) }
    if (r.name && !it.name) it.name = r.name
    it.dates.add(String(r.fetchedAt || '').slice(0, 10))
    if (Number(r.rank) < it.bestRank) it.bestRank = Number(r.rank)
  }
  const multi = [...byCode.values()].filter((it) => it.dates.size >= 2)
  if (!multi.length) return null
  multi.sort((a, b) => a.bestRank - b.bestRank)
  const names = multi.slice(0, 5).map((it) => it.name || it.code)
  const todayCodes = new Set((report.hot || []).map((h) => h.code))
  const newToday = (report.hot || []).filter((h) => !multi.some((it) => it.code === h.code)).slice(0, 3)
  const newText = newToday.length ? `；今日新进：${newToday.map((h) => h.name).join('、')}` : ''
  return {
    key: 'hot_stability', label: '人气榜稳定性', direction: 'flat',
    text: `连续在榜（≥2 日）：${names.join('、')}${newText}`,
    confirm: '上述标的继续留在四源人气榜',
    invalidate: '连续在榜标的集体掉榜且无新面孔补位',
  }
}

/** 热门股席位结构：龙虎榜热门股中机构 / 北向净买 */
function lhbHotStructure(report) {
  const hot = (report.lhb && report.lhb.hot) || []
  if (!report.lhb || !report.lhb.ok || !hot.length) return null
  let orgPosCount = 0
  let orgPosSum = 0
  let orgNegSum = 0
  let northSum = 0
  let northCount = 0
  for (const r of hot) {
    if (r.orgNet != null) {
      if (r.orgNet > 0) { orgPosCount++; orgPosSum += r.orgNet }
      else orgNegSum += r.orgNet
    }
    if (r.northNet != null) { northSum += r.northNet; northCount++ }
  }
  const parts = []
  if (orgPosCount) parts.push(`机构净买 ${orgPosCount} 只合计 +${toYi(orgPosSum)} 亿`)
  if (orgNegSum < 0) parts.push(`机构净卖合计 ${toYi(orgNegSum)} 亿`)
  if (northCount) parts.push(`北向净买合计 ${toYi(northSum)} 亿（${northCount} 只上榜）`)
  if (!parts.length) return null
  const direction = orgPosSum + orgNegSum > 0 ? 'up' : orgPosSum + orgNegSum < 0 ? 'down' : 'flat'
  return {
    key: 'lhb_hot_structure', label: '热门股席位', direction,
    text: `龙虎榜热门股中：${parts.join('；')}`,
    confirm: '机构净买标的明日不出现放量下跌',
    invalidate: '机构净买标的大面积低开逾 3%',
  }
}

/** watch 白名单：今日数据中出现过的标的（名称 + 代码） */
function buildWatchPool(report) {
  const pool = new Set()
  const add = (v) => { if (v) pool.add(String(v)) }
  for (const r of (report.lhb && report.lhb.hot) || []) { add(r.name); add(r.code) }
  for (const h of report.hot || []) { add(h.name); add(h.code) }
  for (const g of report.pools.lianban || []) for (const n of g.names || []) add(n)
  for (const s of (report.marketSnapshot && report.marketSnapshot.topStocks) || []) { add(s.name); add(s.code) }
  return pool
}

/**
 * 规则版兜底（LLM 不可用时直接渲染）：按固定优先级取前 3 项指标
 * @returns {{points:Array, watch:Array, summary:string, fallback:true}}
 */
export function ruleFallback(indicators, watchPool) {
  const priority = ['zt_carryover', 'board_continuity', 'seal_rate', 'lianban_height', 'lhb_hot_structure', 'hot_stability']
  const picked = priority
    .map((k) => indicators.find((i) => i.key === k))
    .filter(Boolean)
    .slice(0, 3)
  return {
    fallback: true,
    points: picked.map((i) => ({
      topic: i.label,
      evidence: i.text,
      structure: i.direction === 'up' ? '延续' : i.direction === 'down' ? '减弱' : '待观察',
      confirmTomorrow: i.confirm,
      invalidate: i.invalidate,
    })),
    watch: [],
    summary: 'AI 归纳不可用，以上为规则版指标。',
  }
}
