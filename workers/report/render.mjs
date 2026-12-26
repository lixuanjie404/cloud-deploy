/**
 * 收盘日报 · 钉钉 markdown 渲染（纯函数）
 *
 * 模板与段落顺序见《收盘日报-钉钉推送-设计.md》§7：
 *   快照（今日市场）→ 指数 → 涨跌 → 板块 → 人气榜 → 龙虎榜（热门股席位 / 其余净买）→ 明日看点 → 今日分析 → 页脚
 *
 * 钉钉 markdown 不支持表格，字段用「｜」分隔；单条超长时拆两条（§7 拆分规则）。
 * 所有取数失败的段落显示 --，页脚统一说明。
 */

function last(arr) {
  return Array.isArray(arr) && arr.length ? arr[arr.length - 1] : null
}

function num(v, digits = 0) {
  const n = Number(v)
  if (!Number.isFinite(n)) return '--'
  return n.toFixed(digits)
}

function fmtThousand(v, digits = 0) {
  const n = Number(v)
  if (!Number.isFinite(n)) return '--'
  return n.toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

/** 百分比展示：带正负号 */
function pct(v, digits = 2) {
  const n = Number(v)
  if (!Number.isFinite(n)) return '--'
  return (n > 0 ? '+' : '') + n.toFixed(digits) + '%'
}

/** 元 → 万（整数，带正负号） */
function wan(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return '--'
  const w = n / 1e4
  return (w > 0 ? '+' : '') + fmtThousand(Math.round(w))
}

/** 元 → 亿 */
function yi(v, digits = 0) {
  const n = Number(v)
  if (!Number.isFinite(n)) return '--'
  return fmtThousand(n / 1e8, digits)
}

function weekdayCN(date) {
  const d = new Date(date + 'T00:00:00+08:00')
  return '日一二三四五六'[d.getDay()]
}

function titleOf(report) {
  const md = report.tradeDate.slice(5).replace('-', '-')
  return `收盘日报 ${md}（周${weekdayCN(report.tradeDate)}）`
}

/** 快照序列取最后一点（与 market.html renderKp 同规则） */
function snapVal(snapshot, key) {
  const s = snapshot && snapshot.strong && snapshot.strong.series
  const v = last(s && s[key])
  return v == null || isNaN(Number(v)) ? null : Number(v)
}

/** §7.6 今日市场 · 数据快照段 */
export function renderMarketSnapshot(report) {
  const snap = report.marketSnapshot
  if (!snap || !snap.ok) {
    return '**今日市场 · 数据快照**\n今日市场数据暂不可用' + (snap && snap.error ? `（${snap.error}）` : '')
  }
  const v = (k) => {
    const x = snapVal(snap, k)
    return x == null ? '--' : num(x, x % 1 === 0 ? 0 : 2)
  }
  const pctv = (k) => {
    const x = snapVal(snap, k)
    return x == null ? '--' : pct(x, 2)
  }
  const lines = []
  lines.push(`情绪指标 ${v('QX')} ｜ 亏钱效应 ${v('KQXY')} ｜ 涨停 ${v('ZT')} ｜ 跌停 ${v('DT')}`)
  const pb = snapVal(snap, 'PB')
  lines.push(`连板高度 ${v('LBGD')} ｜ 封板率 ${pb == null ? '--' : pb.toFixed(1) + '%'} ｜ 昨涨停表现 ${pctv('ZTBX')} ｜ 昨连板表现 ${pctv('LBBX')}`)
  const h = snapVal(snap, 'HSLN')
  lines.push(`上涨 ${v('SZ')} ｜ 下跌 ${v('XD')} ｜ 主力流入 ${h == null ? '--' : (h > 0 ? '+' : '') + num(h)} 亿`)

  const platesOf = (m, top, unit) => {
    const keys = Object.keys(m || {}).sort((a, b) => Number(a) - Number(b)).slice(0, top)
    return keys.map((k) => {
      const p = m[k]
      const zt = Number(p.ztcount) || 0
      // 主力流入榜的 val 单位为万元（与页头主力流入「亿」一致：TOP 板块合计不超过全市场）
      const val = unit === 'yi' ? fmtThousand(Number(p.val) / 1e4, 0) + ' 亿' : p.val
      return `${p.name} ${val}${zt ? `（${zt} 涨停）` : ''}`
    })
  }
  const strongTop = platesOf(snap.strong && snap.strong.plates, 8)
  if (strongTop.length) lines.push('爆发板块（板块强度 TOP8）：' + strongTop.join(' · '))
  const moneyTop = platesOf(snap.money && snap.money.plates, 5, 'yi')
  if (moneyTop.length) lines.push('主力流入 TOP5：' + moneyTop.join(' · '))
  const stocks = (snap.topStocks || []).map((s) => {
    const ban = s.ban != null ? `，${s.ban} 连板` : ''
    return `${s.dragon || '—'} ${s.name}（${pct(s.zf)}${ban}）`
  })
  if (stocks.length) lines.push(`首位板块标的强度（${snap.topPlateName || '爆发板块首位'}，龙头优先）：` + stocks.join(' · '))
  return '**今日市场 · 数据快照**（数据源 duanxianxia.com，与「今日市场」页同口径）\n' + lines.join('\n')
}

function renderIndexes(report) {
  const line = report.indexes
    .map((i) => `${i.name} ${fmtThousand(i.price, 2)} ${pct(i.chgPct)}`)
    .join(' ｜ ')
  const ma = report.marketAmount || {}
  const deltaPct = ma.today && ma.prev ? +(((ma.today - ma.prev) / ma.prev) * 100).toFixed(1) : null
  const amountLine = `两市成交 ${yi(ma.today)} 亿（昨 ${yi(ma.prev)} 亿，${deltaPct == null ? '--' : (deltaPct > 0 ? '+' : '') + deltaPct + '%'}）`
  return `**指数**\n${line}\n${amountLine}`
}

function renderBreadth(report) {
  const b = report.breadth || {}
  const p = report.pools || {}
  const sealRate = p.ztCount ? ((p.ztCount / (p.ztCount + (p.zbCount || 0))) * 100).toFixed(0) : null
  const lines = []
  const src = report.breadth && report.breadth.source === 'duanxianxia' ? '（duanxianxia 口径）' : ''
  lines.push(`上涨 ${b.up == null ? '--' : b.up} ｜ 下跌 ${b.down == null ? '--' : b.down} ｜ 平盘 ${b.flat == null ? '--' : b.flat}${src}`)
  lines.push(`涨停 ${p.ztCount == null ? '--' : p.ztCount}${sealRate ? `（封板率 ${sealRate}%）` : ''} ｜ 炸板 ${p.zbCount == null ? '--' : p.zbCount} ｜ 跌停 ${p.dtCount == null ? '--' : p.dtCount}`)
  if (p.lianban && p.lianban.length) {
    const parts = p.lianban.slice(0, 3).map((g, i) => {
      const names = i === 0 && g.names && g.names.length ? `（${g.names.slice(0, 3).join('、')}）` : ''
      return `${g.ban} 板 ${g.count} 只${names}`
    })
    lines.push('连板：' + parts.join(' ｜ '))
  }
  return `**涨跌**\n` + lines.join('\n')
}

function renderSectors(report) {
  if (!report.sectors || !report.sectors.ok || !report.sectors.top) {
    return '**板块（成交额占比 TOP5）**\n--'
  }
  const items = report.sectors.live
    ? report.sectors.top.map((s, i) => `${i + 1}. ${s.name} 成交 ${s.amountYi} 亿（${pct(s.changePct)}）`)
    : report.sectors.top.map(
        (s, i) => `${i + 1}. ${s.name} ${num(s.latest, 1)}%（${s.delta == null ? '--' : (s.delta > 0 ? '+' : '') + num(s.delta, 1) + ' pt'}）`,
      )
  const head = report.sectors.live ? '**板块（当日成交额 TOP5，占比快照未生成）**' : '**板块（成交额占比 TOP5，环比昨日）**'
  return head + '\n' + items.join(' ｜ ')
}

function renderHot(report) {
  const hot = report.hot || []
  if (!hot.length) return '**人气榜（四源去重，取前 8）**\n--'
  return '**人气榜（四源去重，取前 8）**\n' + hot
    .map((h) => `${h.name || h.code}（${(h.sourceLabels[0] || '热榜')}#${h.bestRank === 999 ? '--' : h.bestRank}${h.sources.length > 1 ? `·${h.sources.length}源` : ''}）`)
    .join(' · ')
}

/** 龙虎榜两段；pending 时提示兜底补发 */
function renderLhb(report) {
  const lhb = report.lhb || { ok: false, pending: true, error: '未取数' }
  const lines = []
  if (!lhb.ok) {
    lines.push('**龙虎榜 · 热门股席位**')
    lines.push('席位数据未更新，19:10 兜底补发')
    return lines.join('\n')
  }
  lines.push('**龙虎榜 · 热门股席位（人气榜 / 涨停池 × 当日上榜）**')
  if (!lhb.hot.length) {
    lines.push('今日上榜标的中无热门股')
  } else {
    for (const r of lhb.hot) {
      const heat = r.sourceCount ? `${r.sourceCount}源` : ''
      const banPart = r.ban >= 2 ? `${r.ban}板` : ''
      const heatAll = [heat, banPart].filter(Boolean).join('·')
      const org = r.orgNet == null ? '--' : wan(r.orgNet) + '万'
      const north = r.northNet == null ? '--' : wan(r.northNet) + '万'
      lines.push(
        `${r.name} ｜ ${pct(r.changePct)} ｜ ${heatAll || '--'} ｜ 净买 ${wan(r.netAmt)} 万` +
        ` ｜ 席位占比 ${r.dealRatio == null ? '--' : num(r.dealRatio, 1) + '%'} ｜ 机构 ${org} / 北向 ${north} ｜ ${r.explanation}`,
      )
    }
  }
  if (lhb.other && lhb.other.length) {
    lines.push('')
    lines.push('**龙虎榜 · 其余净买 TOP5**（非热门股）')
    for (const r of lhb.other) {
      lines.push(`${r.name} ｜ ${pct(r.changePct)} ｜ 净买 ${wan(r.netAmt)} 万 ｜ ${r.explanation}`)
    }
  }
  return lines.join('\n')
}

function renderOutlook(outlook) {
  if (!outlook) return '**明日看点 · 持续性观察**\n--'
  const lines = []
  const tag = outlook.fallback ? '（规则版，AI 归纳不可用）' : '（AI 归纳，验证条件非结论）'
  lines.push(`**明日看点 · 持续性观察**${tag}`)
  for (const p of outlook.points || []) {
    lines.push(`○ ${p.topic}：${p.evidence} → 结构：${p.structure}`)
    lines.push(`　明日验证：${p.confirmTomorrow}`)
    lines.push(`　证伪：${p.invalidate}`)
  }
  if (outlook.watch && outlook.watch.length) {
    lines.push('观察对象：' + outlook.watch.map((w) => `${w.name}（${w.why}）`).join(' · '))
  }
  if (outlook.summary) lines.push(`小结：${outlook.summary}`)
  lines.push('> 以上为观察条件，不是涨跌判断。')
  return lines.join('\n')
}

function renderEvents(report) {
  const events = report.events || []
  if (!events.length) return ''
  const statusLabel = { done: '已出结果', running: '分析中', queued: '排队中' }
  return '**今日分析**\n' + events.map((e) => `· ${e.title}（${statusLabel[e.status] || e.status}）`).join('\n')
}

/** 完整日报 → 单条 markdown 文本 */
export function renderReport(report, outlook) {
  const sections = [
    renderMarketSnapshot(report),
    renderIndexes(report),
    renderBreadth(report),
    renderSectors(report),
    renderHot(report),
    renderLhb(report),
    renderOutlook(outlook),
    renderEvents(report),
  ].filter(Boolean)
  sections.push('> 数据来自东方财富、duanxianxia 公开数据，仅供记录，不构成任何建议。')
  return `### ${titleOf(report)}\n\n` + sections.join('\n\n')
}

/**
 * 拆条渲染：超过单条上限时拆两条
 * @returns {Array<{title:string, text:string}>}
 */
export function renderParts(report, outlook, maxChars = 3600) {
  const full = renderReport(report, outlook)
  if (full.length <= maxChars) {
    return [{ title: titleOf(report), text: full }]
  }
  const hot = renderHot(report)
  const head = [
    renderMarketSnapshot(report),
    renderIndexes(report),
    renderBreadth(report),
    renderSectors(report),
    hot,
  ].filter(Boolean)
  const tail = [renderLhb(report), renderOutlook(outlook), renderEvents(report)].filter(Boolean)
  const foot = '> 数据来自东方财富、duanxianxia 公开数据，仅供记录，不构成任何建议。'
  return [
    { title: titleOf(report), text: `### ${titleOf(report)}\n\n` + head.join('\n\n') + '\n\n' + foot },
    { title: titleOf(report) + ' · 龙虎榜与看点', text: `### ${titleOf(report)} · 龙虎榜与看点\n\n` + tail.join('\n\n') + '\n\n' + foot },
  ]
}

/** 19:10 兜底：只发龙虎榜补发条 */
export function renderLhbSupplement(report) {
  const t = titleOf(report) + ' · 龙虎榜补发'
  return `### ${t}\n\n` + renderLhb(report) + '\n\n> 数据来自东方财富公开数据，仅供记录，不构成任何建议。'
}
