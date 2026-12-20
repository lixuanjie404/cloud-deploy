/**
 * 东方财富行情 REST 封装（Cloudflare Workers）
 *
 * 数据源：push2his 日线（标的 + 指数，全历史），push2ex 情绪池（按 date 回拉）。
 * K 线类因子按需现拉全历史，不依赖逐日存快照。
 *
 * 与 workers/kline.js 的关系：kline.js 的 fetchEastmoneyDaily 是单票回退的窄口实现；
 * 本模块是因子计算用的通用封装，支持指数 secid 与更大历史长度。
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'
const REFERER = 'https://quote.eastmoney.com/'
const ZT_TOKEN = '7eea3edcaed734bea9cbfc24409ed989'
// 短线侠业务接口上游。原 duanxianxia.cn 已全域 403（连根路径都被拦），迁移至 api.duanxianxia.com
const DXX_API = 'https://api.duanxianxia.com/api'

export const HEADERS = { 'User-Agent': UA, Referer: REFERER }

/** 6 位标的代码 → 东财 secid（6 开头沪市，其余深市） */
export function stockSecid(code) {
  return (/^6\d{5}$/.test(code) ? '1.' : '0.') + code
}

/** 已知指数 secid（Independence 基准候选） */
export const INDEXES = {
  '000300': '1.000300', // 沪深300
  '000001': '1.000001', // 上证指数
  '399001': '0.399001', // 深证成指
  '399006': '0.399006', // 创业板指
}

/**
 * 指数 code → daily_bar 里 idx 序列的 code（如 idx_sh000300）
 * 用于因子优先读表；现拉仍用 INDEXES 的 secid。
 */
const INDEX_DB_CODE = {
  '000300': 'idx_sh000300',
  '000001': 'idx_sh000001',
  '000016': 'idx_sh000016',
  '000688': 'idx_sh000688',
  '000852': 'idx_sh000852',
  '000905': 'idx_sh000905',
  '399001': 'idx_sz399001',
  '399006': 'idx_sz399006',
}
export function indexDbCode(code) {
  return INDEX_DB_CODE[code] || code
}

function parseKlines(rows) {
  return rows.map(function (row) {
    const c = String(row).split(',')
    return {
      date: c[0],
      open: Number(c[1]),
      close: Number(c[2]),
      high: Number(c[3]),
      low: Number(c[4]),
      volume: Number(c[5]),
      amount: Number(c[6]),
    }
  }).filter(function (b) { return b.close > 0 })
}

/**
 * 拉取日线全历史（标的或指数）
 * @param {string} secid 东财 secid，如 '1.600127' / '1.000300'
 * @param {object} opt { limit, fqt, attempts, timeout } —— limit 默认 1000（实测返回全历史），
 *        fqt 0 不复权 / 2 前复权；attempts 重试次数默认 3；timeout 单次超时默认 15000ms
 * @returns {Promise<{bars:Array,name:string}|null>}
 */
export async function fetchDaily(secid, opt = {}) {
  // 实测：beg=0&end=20500101 时上游返回全历史，lmt 不截断，故用小值避免大响应
  const limit = opt.limit || 1000
  const fqt = opt.fqt === 2 ? 2 : 0
  const attempts = opt.attempts || 3
  const timeout = opt.timeout || 15000
  const target =
    'https://push2his.eastmoney.com/api/qt/stock/kline/get' +
    '?secid=' + encodeURIComponent(secid) +
    '&fields1=f1,f2,f3,f4,f5,f6' +
    '&fields2=f51,f52,f53,f54,f55,f56,f57' +
    '&klt=101&fqt=' + fqt +
    '&beg=0&end=20500101&lmt=' + limit

  let lastErr = null
  for (let attempt = 0; attempt < attempts; attempt++) {
    let res
    try {
      res = await fetch(target, { headers: HEADERS, signal: AbortSignal.timeout(timeout) })
      if (!res.ok) { lastErr = new Error('HTTP ' + res.status); continue }
      const payload = await res.json()
      const data = payload && payload.data
      const rows = (data && data.klines) || []
      const bars = parseKlines(rows)
      if (bars.length) return { bars, name: data.name || '' }
      lastErr = new Error('空数据')
    } catch (err) {
      lastErr = err
    }
  }
  console.log('[eastmoney] 取数失败', secid, lastErr && lastErr.message)
  return null
}

/**
 * 分钟 K 线的行解析：c[0] 形如「2026-12-18 09:35」，需拆出日期与时刻。
 * 日线（klt=101）的 c[0] 只有日期，不能用这个解析，故与 parseKlines 分开。
 */
export function parseMinuteKlines(rows) {
  return rows.map(function (row) {
    const c = String(row).split(',')
    const stamp = c[0].trim()
    const space = stamp.indexOf(' ')
    const date = space >= 0 ? stamp.slice(0, space) : stamp
    const time = space >= 0 ? stamp.slice(space + 1) : ''
    return {
      date,
      time,
      open: Number(c[1]),
      close: Number(c[2]),
      high: Number(c[3]),
      low: Number(c[4]),
      volume: Number(c[5]),
      amount: Number(c[6]),
    }
  }).filter(function (b) { return b.time && b.close > 0 })
}

/**
 * 拉取分钟级 K 线（klt=1/5/15/30…），字段与日线一致（f57 为成交额）。
 *
 * 历史深度实测：**klt=1 只回最近 1 个交易日**（lmt 给多大都只 240 根）；
 * klt=5 可回约 31 个交易日。量能形态剖面因此用 5 分钟线，开市首几分钟另走分时接口。
 * @param {string} secid 东财 secid
 * @param {object} opt { klt, limit, attempts, timeout }
 * @returns {Promise<Array<{date,time,open,close,high,low,volume,amount}>|null>}
 */
export async function fetchMinuteKlines(secid, opt = {}) {
  const klt = opt.klt || 5
  const limit = opt.limit || 5000
  const attempts = opt.attempts || 3
  const timeout = opt.timeout || 15000
  const target =
    'https://push2his.eastmoney.com/api/qt/stock/kline/get' +
    '?secid=' + encodeURIComponent(secid) +
    '&fields1=f1,f2,f3,f4,f5,f6' +
    '&fields2=f51,f52,f53,f54,f55,f56,f57' +
    '&klt=' + klt + '&fqt=0' +
    '&end=20500101&lmt=' + limit

  let lastErr = null
  for (let attempt = 0; attempt < attempts; attempt++) {
    let res
    try {
      res = await fetch(target, { headers: HEADERS, signal: AbortSignal.timeout(timeout) })
      if (!res.ok) { lastErr = new Error('HTTP ' + res.status); continue }
      const payload = await res.json()
      const data = payload && payload.data
      const bars = parseMinuteKlines((data && data.klines) || [])
      if (bars.length) return bars
      lastErr = new Error('空数据')
    } catch (err) {
      lastErr = err
    }
  }
  console.log('[eastmoney] 分钟线取数失败', secid, 'klt=' + klt, lastErr && lastErr.message)
  return null
}

/**
 * 拉取最近 ndays 个交易日的分时（1 分钟，含当日，不含集合竞价：iscr=0）。
 *
 * 实测 **ndays 上限为 5**，给 10/20/30/60 一律返回空。开市首几分钟（09:30-09:34）
 * 的形态剖面只能靠这 5 天，故中位数样本少、区间宽，页面需如实标注。
 * @param {string} secid 东财 secid
 * @param {object} opt { ndays, attempts, timeout }
 * @returns {Promise<Array<{date,time,amount}>|null>}
 */
export async function fetchTrendsDays(secid, opt = {}) {
  const ndays = Math.min(5, opt.ndays || 5)
  const attempts = opt.attempts || 3
  const timeout = opt.timeout || 15000
  const target =
    'https://push2his.eastmoney.com/api/qt/stock/trends2/get' +
    '?secid=' + encodeURIComponent(secid) +
    '&fields1=f1,f2,f3,f4,f5,f6,f7,f8' +
    '&fields2=f51,f52,f53,f54,f55,f56,f57,f58' +
    '&ndays=' + ndays + '&iscr=0'

  let lastErr = null
  for (let attempt = 0; attempt < attempts; attempt++) {
    let res
    try {
      res = await fetch(target, { headers: HEADERS, signal: AbortSignal.timeout(timeout) })
      if (!res.ok) { lastErr = new Error('HTTP ' + res.status); continue }
      const payload = await res.json()
      const rows = (payload && payload.data && payload.data.trends) || []
      const points = []
      for (const row of rows) {
        const c = String(row).split(',')
        if (c.length < 7) continue
        const stamp = c[0].trim()
        const space = stamp.indexOf(' ')
        if (space < 0) continue
        const amount = Number(c[6])
        if (!Number.isFinite(amount)) continue
        points.push({
          date: stamp.slice(0, space),
          time: stamp.slice(space + 1, space + 6),
          amount,
        })
      }
      if (points.length) return points
      lastErr = new Error('空数据')
    } catch (err) {
      lastErr = err
    }
  }
  console.log('[eastmoney] 分时多日取数失败', secid, 'ndays=' + ndays, lastErr && lastErr.message)
  return null
}

/**
 * 按日期回拉情绪池（涨停/跌停/炸板）
 * @param {'zt'|'dt'|'zb'} kind
 * @param {string} date YYYYMMDD
 * @returns {Promise<Array>} 池内标的数组；休市日或无数据返回 []
 *
 * 注意：上游 data.qdate 恒为服务器当天，判断某日有无数据必须用 data.tc（总数）> 0。
 * 历史深度约 14 根日线，更早返回空。
 */
export async function fetchPool(kind, date) {
  const api = kind === 'dt' ? 'getTopicDTPool' : kind === 'zb' ? 'getTopicZBPool' : 'getTopicZTPool'
  const target =
    'https://push2ex.eastmoney.com/' + api +
    '?ut=' + ZT_TOKEN +
    '&dpt=wz.ztzt&Pageindex=0&pagesize=200&sort=fbt%3Aasc&date=' + encodeURIComponent(date)

  let res
  try {
    res = await fetch(target, { headers: HEADERS })
  } catch {
    return []
  }
  if (!res.ok) return []
  try {
    const payload = await res.json()
    const data = payload && payload.data
    if (!data || !data.tc || !Array.isArray(data.pool)) return []
    return data.pool.map(function (it) {
      return {
        code: it.c,
        name: it.n,
        market: it.m,
        price: it.p != null ? Number(it.p) / 1000 : null,
        changePct: Number(it.zdp),
        amount: Number(it.amount),
        turnover: Number(it.hs),
        lianban: Number(it.lbc || 0),
        firstSeal: it.fbt != null ? String(it.fbt) : null,
        lastSeal: it.lbt != null ? String(it.lbt) : null,
        sealFund: Number(it.fund || 0),
        broken: Number(it.zbc || 0),
        industry: it.hybk || '',
      }
    })
  } catch {
    return []
  }
}

/**
 * 东财人气榜（全市场热度前列）
 * @returns {Promise<Array<{code,name,rank}>>} 人气榜标的；失败返回 []
 */
export async function fetchHotRank(limit = 50) {
  const target = 'https://emappdata.eastmoney.com/stockrank/getAllCurrentList'
  try {
    const res = await fetch(target, {
      method: 'POST',
      headers: { 'User-Agent': UA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: 'appId01', globalId: '786e4c21-70dc-435a-93bb-38', marketType: '', pageNo: 1, pageSize: limit }),
    })
    if (!res.ok) return []
    const payload = await res.json()
    const list = (payload && payload.data) || []
    return list.map(function (it) {
      const sc = String(it.sc || '')
      return { code: sc.slice(2), rank: Number(it.rk) }
    }).filter((x) => /^\d{6}$/.test(x.code))
  } catch {
    return []
  }
}

/**
 * 全市场排行（clist，沪深京 A）：fid='f3' 涨幅榜 / 'f6' 成交额榜，降序
 * @returns {Promise<Array<{code,name,changePct,amount,turnover,rank}>>} 失败返回 []
 * changePct 为百分数（如 9.98），停牌等无值字段为 null
 */
export async function fetchRankList(fid = 'f3', pz = 100) {
  const target =
    'https://push2.eastmoney.com/api/qt/clist/get' +
    '?pn=1&pz=' + pz + '&po=1&np=1&fltt=2&invt=2&fid=' + fid +
    '&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048' +
    '&fields=f3,f6,f8,f12,f14'
  try {
    const res = await fetch(target, { headers: HEADERS, signal: AbortSignal.timeout(10000) })
    if (!res.ok) return []
    const payload = await res.json()
    const diff = (payload && payload.data && payload.data.diff) || []
    const finite = (v) => (Number.isFinite(Number(v)) ? Number(v) : null)
    return diff
      .map((it, i) => ({
        code: String(it.f12),
        name: it.f14 || '',
        changePct: finite(it.f3),
        amount: finite(it.f6),
        turnover: finite(it.f8),
        rank: i + 1,
      }))
      .filter((x) => /^\d{6}$/.test(x.code))
  } catch (err) {
    console.log('[eastmoney] 排行取数失败', fid, err.message)
    return []
  }
}

/**
 * 查询单个标的名称（兜底：库里 stock_list 没有时用）
 * @param {string} code 6 位代码
 * @returns {Promise<string>} 名称，失败返回空串
 */
export async function fetchName(code) {
  const secid = stockSecid(code)
  const target =
    'https://push2.eastmoney.com/api/qt/stock/get' +
    '?secid=' + encodeURIComponent(secid) +
    '&fields=f57,f58&ut=fa5fd1943c7b386f172d6893dbfba10b'
  try {
    const res = await fetch(target, { headers: HEADERS, signal: AbortSignal.timeout(4000) })
    if (!res.ok) return ''
    const payload = await res.json()
    return (payload && payload.data && payload.data.f58) || ''
  } catch {
    return ''
  }
}

/**
 * 板块列表（东财 push2 clist）
 * @param {'m:90+t:2'|'m:90+t:3'} fs 行业 t:2 / 概念 t:3
 * @returns {Promise<Array<{code,name,changePct,amount}>>} amount 为当日成交额（元），用于预过滤
 */
async function fetchBoards(fs) {
  const base = 'https://push2.eastmoney.com/api/qt/clist/get' +
    '?po=1&np=1&fltt=2&invt=2&fid=f3&fields=f12,f14,f3,f6&fs=' + encodeURIComponent(fs)
  const all = []
  let total = Infinity
  for (let pn = 1; all.length < total && pn <= 10; pn++) {
    let payload = null
    // 单页重试（本机 fetch 东财偶发断连，生产环境 Cloudflare 出网无此问题）
    for (let attempt = 0; attempt < 5 && !payload; attempt++) {
      try {
        const res = await fetch(base + '&pn=' + pn + '&pz=100', { headers: HEADERS, signal: AbortSignal.timeout(6000) })
        if (res.ok) payload = await res.json()
      } catch { /* retry */ }
      if (!payload && attempt < 4) await new Promise((r) => setTimeout(r, 400 * (attempt + 1)))
    }
    if (!payload) break
    const data = payload.data || {}
    total = Number(data.total) || 0
    const diff = data.diff || []
    if (!diff.length) break
    for (const d of diff) {
      const amount = Number(d.f6)
      all.push({
        code: d.f12,
        name: d.f14,
        changePct: Number(d.f3),
        amount: Number.isFinite(amount) ? amount : 0,
      })
    }
    await new Promise((r) => setTimeout(r, 60))
  }
  const seen = new Set()
  return all.filter((b) => b.code && b.name && !seen.has(b.name) && seen.add(b.name))
}

/** 概念板块列表 */
export function fetchConceptBoards() {
  return fetchBoards('m:90+t:3')
}

/** 行业板块列表（成交额占比主线统计用） */
export function fetchIndustryBoards() {
  return fetchBoards('m:90+t:2')
}

/**
 * 单个概念板块的成分股（按涨幅排序）
 * @param {string} boardCode 板块代码
 * @param {object} opt { extended } 为 true 时额外取成交额/市值（f6/f20/f21）
 * @returns {Promise<Array<{code,name,chg,turnover,amount,totalMv,floatMv}>>}
 */
export async function fetchBoardStocks(boardCode, opt = {}) {
  const fields = opt.extended
    ? 'f12,f14,f3,f8,f6,f20,f21'
    : 'f12,f14,f3,f8'
  const target = 'https://push2.eastmoney.com/api/qt/clist/get' +
    '?pn=1&pz=300&po=1&np=1&fltt=2&invt=2&fid=f3&fs=b%3A' + encodeURIComponent(boardCode) +
    '&fields=' + fields
  try {
    const res = await fetch(target, { headers: HEADERS, signal: AbortSignal.timeout(5000) })
    if (!res.ok) return []
    const payload = await res.json()
    const diff = (payload && payload.data && payload.data.diff) || []
    const finite = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
    return diff.map((d) => ({
      code: d.f12, name: d.f14,
      chg: finite(d.f3), turnover: finite(d.f8),
      amount: finite(d.f6), totalMv: finite(d.f20), floatMv: finite(d.f21),
    })).filter((s) => /^\d{6}$/.test(s.code))
  } catch {
    return []
  }
}

/**
 * 全市场主力净额（code → 净额）
 * @returns {Promise<Map<string,number>>}
 */
export async function fetchMainFlow() {
  const target = 'https://push2.eastmoney.com/api/qt/clist/get' +
    '?pn=1&pz=6000&po=1&np=1&fltt=2&invt=2&fid=f62' +
    '&fs=m%3A0%2Bt%3A6%2Cm%3A0%2Bt%3A80%2Cm%3A1%2Bt%3A2%2Cm%3A1%2Bt%3A23&fields=f12,f14,f62'
  const map = new Map()
  try {
    const res = await fetch(target, { headers: HEADERS, signal: AbortSignal.timeout(5000) })
    if (!res.ok) return map
    const payload = await res.json()
    const diff = (payload && payload.data && payload.data.diff) || []
    for (const d of diff) map.set(d.f12, Number(d.f62) || 0)
  } catch { /* 降级为空 */ }
  return map
}

/**
 * 东财证券名称搜索（searchapi suggest，支持中文简称/拼音缩写）
 * 只返回沪深 A 股（含科创板/创业板）；网络失败返回 null（区别于无匹配的 []）
 * @returns {Promise<Array<{code,name}>|null>}
 */
export async function suggestStocks(input) {
  const q = String(input || '').trim()
  if (!q) return []
  const target = 'https://searchapi.eastmoney.com/api/suggest/get' +
    '?input=' + encodeURIComponent(q) + '&type=14&token=D43BF722C8E33BDC906FB84D85E326E8&count=10'
  try {
    const res = await fetch(target, { headers: HEADERS, signal: AbortSignal.timeout(8000) })
    if (!res.ok) return null
    const payload = await res.json()
    const rows = (payload && payload.QuotationCodeTable && payload.QuotationCodeTable.Data) || []
    const aTypes = new Set(['沪A', '深A', '科创板', '创业板'])
    const seen = new Set()
    return rows
      .filter((r) => aTypes.has(r.SecurityTypeName) && /^\d{6}$/.test(r.Code) && !seen.has(r.Code) && seen.add(r.Code))
      .map((r) => ({ code: r.Code, name: r.Name }))
  } catch {
    return null
  }
}

/**
 * 东财 F10 公司简介（主营一句话，消歧用）
 * @returns {Promise<string>} 简介文本；失败/无数据返回 ''
 */
export async function fetchCompanyProfile(code) {
  const target = 'https://datacenter.eastmoney.com/securities/api/data/v1/get' +
    '?reportName=RPT_F10_ORG_BASICINFO&columns=SECUCODE,SECURITY_CODE,ORG_NAME,ORG_PROFILE' +
    '&filter=' + encodeURIComponent(`(SECURITY_CODE="${code}")`) +
    '&pageSize=1&source=HSF10&client=PC'
  try {
    const res = await fetch(target, { headers: HEADERS, signal: AbortSignal.timeout(8000) })
    if (!res.ok) return ''
    const payload = await res.json()
    const row = payload && payload.result && payload.result.data && payload.result.data[0]
    return String((row && row.ORG_PROFILE) || '')
  } catch {
    return ''
  }
}

/**
 * 个股融资融券数据（东财 datacenter，Tushare 两融接口无权限时的替代）
 * 取 RPTA_WEB_RZRQ_GGMX：RZYE 融资余额 / RZJME10D 10日融资净买入 /
 *   FIN_BALANCE_GR 融资余额增幅 / RZYEZB 融资余额占流通市值比
 * @param {string} date YYYY-MM-DD（交易日）
 * @returns {Promise<Map<string,object>>} code → {rzye,rzjme10d,balanceGr,rzyezb}；失败返回空 Map
 */
export async function fetchFinancing(date) {
  const out = new Map()
  const d = String(date || '').replace(/-/g, '')
  const day = /^\d{8}$/.test(d) ? d.slice(0, 4) + '-' + d.slice(4, 6) + '-' + d.slice(6) : ''
  if (!day) return out
  const base = 'https://datacenter-web.eastmoney.com/api/data/v1/get' +
    '?reportName=RPTA_WEB_RZRQ_GGMX&columns=ALL' +
    '&filter=' + encodeURIComponent("(DATE='" + day + "')") +
    '&pageSize=500&sortColumns=RZYE&sortTypes=-1&pageNumber='
  const finite = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
  let totalPages = 1
  // 单页上限 500，按 sortColumns=RZYE 降序分页拉全（约 9 页 / 4200 条）
  for (let pn = 1; pn <= Math.min(totalPages, 12); pn++) {
    try {
      const res = await fetch(base + pn, { headers: HEADERS, signal: AbortSignal.timeout(12000) })
      if (!res.ok) break
      const payload = await res.json()
      const result = payload && payload.result
      if (!result) break
      if (pn === 1) totalPages = Number(result.pages) || 1
      const rows = result.data || []
      if (!rows.length) break
      for (const row of rows) {
        const code = String(row.SCODE || '')
        if (!/^\d{6}$/.test(code)) continue
        out.set(code, {
          rzye: finite(row.RZYE),
          rzjme10d: finite(row.RZJME10D),
          balanceGr: finite(row.FIN_BALANCE_GR),
          rzyezb: finite(row.RZYEZB),
        })
      }
    } catch { break }
  }
  return out
}

/**
 * duanxianxia 实时情绪指标（qxlive）
 * POST api.duanxianxia.com/api/getLiveByStrong，取 qxlive.series：
 *   ZT 涨停家数 / PB 封板率 / ZTBX 昨涨停表现 / LBBX 昨连板表现 / LBGD 连板高度等
 * @returns {Promise<object|null>} series 对象；失败返回 null
 */
export async function fetchLive() {
  try {
    const res = await fetch(DXX_API + '/getLiveByStrong', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
      body: 'platetype=&platelist=',
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) return null
    const payload = await res.json()
    if (!payload || payload.result !== 'success') return null
    return (payload.qxlive && payload.qxlive.series) || null
  } catch {
    return null
  }
}

/**
 * 批量行情快照（push2 ulist，一次请求多只）：指数展示用
 * @param {Array<string>} secids 如 ['1.000001','0.399001']
 * @returns {Promise<Map<string,{name,price,chgPct,amount}>>} secid → 快照；失败返回空 Map
 */
export async function fetchQuoteList(secids) {
  const map = new Map()
  if (!Array.isArray(secids) || !secids.length) return map
  const target = 'https://push2.eastmoney.com/api/qt/ulist.np/get' +
    '?fltt=2&invt=2&fields=f2,f3,f6,f12,f14&secids=' + encodeURIComponent(secids.join(','))
  try {
    const res = await fetch(target, { headers: HEADERS, signal: AbortSignal.timeout(8000) })
    if (!res.ok) return map
    const payload = await res.json()
    const diff = (payload && payload.data && payload.data.diff) || []
    for (const d of diff) {
      map.set(String(d.f12), {
        name: d.f14 || '',
        price: Number.isFinite(Number(d.f2)) ? Number(d.f2) : null,
        chgPct: Number.isFinite(Number(d.f3)) ? Number(d.f3) : null,
        amount: Number.isFinite(Number(d.f6)) ? Number(d.f6) : null,
      })
    }
  } catch { /* 降级为空，调用方显示 -- */ }
  return map
}

/**
 * 全市场 A 股当日涨跌幅（clist 一次拉全）：涨跌家数 + 昨日涨停今日表现共用
 * @returns {Promise<{ok:boolean, up:number, down:number, flat:number, chg:Map<string,number>}>}
 */
export async function fetchAllAChanges() {
  const target = 'https://push2.eastmoney.com/api/qt/clist/get' +
    '?pn=1&pz=6000&po=1&np=1&fltt=2&invt=2&fid=f3' +
    '&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048' +
    '&fields=f12,f3'
  const out = { ok: false, up: 0, down: 0, flat: 0, chg: new Map() }
  try {
    const res = await fetch(target, { headers: HEADERS, signal: AbortSignal.timeout(15000) })
    if (!res.ok) return out
    const payload = await res.json()
    const data = (payload && payload.data) || {}
    const diff = data.diff || []
    // 东财 clist 已把单页 pz 截断到 100（2026-12 实测 pz=6000 时 total=5935 只回涨幅头部 100 条）。
    // 全市场需 ~60 页，超 Workers 子请求预算 → 页不完整时整体作废：
    // 涨跌家数走 fetchMarketBreadth / duanxianxia 快照回退，逐标的涨幅走 ulist 按昨日涨停池补。
    // 若截断前 diff.length >= total（接口恢复），维持原一次拉全口径。
    const total = Number(data.total) || 0
    if (total > diff.length) return out
    for (const d of diff) {
      const v = Number(d.f3)
      if (!Number.isFinite(v)) continue
      out.chg.set(String(d.f12), v)
      if (v > 0) out.up++
      else if (v < 0) out.down++
      else out.flat++
    }
    out.ok = out.chg.size > 0
  } catch { /* 降级 */ }
  return out
}

/**
 * 涨跌家数（沪深两市场合计）：指数实时快照 f104(涨)/f105(跌)/f106(平)，一次子请求。
 * clist 单页 pz 截断后全市场涨跌家数不可用时的兜底；口径不含北交所（clist 全市场口径含），
 * 渲染侧按来源标注。2026-12-09 实测：上证 519/1798/41，深证 490/2388/63。
 * @returns {Promise<{ok:boolean, up:number, down:number, flat:number}>}
 */
export async function fetchMarketBreadth() {
  const out = { ok: false, up: 0, down: 0, flat: 0 }
  const target = 'https://push2.eastmoney.com/api/qt/ulist.np/get' +
    '?fltt=2&invt=2&fields=f12,f104,f105,f106&secids=1.000001,0.399001'
  try {
    const res = await fetch(target, { headers: HEADERS, signal: AbortSignal.timeout(8000) })
    if (!res.ok) return out
    const payload = await res.json()
    const diff = (payload && payload.data && payload.data.diff) || []
    let any = false
    for (const d of diff) {
      const up = Number(d.f104)
      const down = Number(d.f105)
      const flat = Number(d.f106)
      if (Number.isFinite(up)) { out.up += up; any = true }
      if (Number.isFinite(down)) out.down += down
      if (Number.isFinite(flat)) out.flat += flat
    }
    out.ok = any
  } catch { /* 降级 */ }
  return out
}

/**
 * 今日市场快照（与 workers/stock/market.html 同源同口径）
 * POST api.duanxianxia.com/api/getLiveByStrong，取 qxlive.series（11 指标序列）与 plates（爆发板块）。
 * 该接口有日限额（403）：调用方须降级，不得重试轰炸。
 * @param {'strong'|'money'} platetype 板块强度 / 主力流入
 * @returns {Promise<{ok:boolean, series:object|null, plates:object|null, error:string}>}
 */
export async function fetchLiveSnapshot(platetype = 'strong') {
  try {
    const res = await fetch(DXX_API + '/getLiveByStrong', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
      body: 'platetype=' + encodeURIComponent(platetype) + '&platelist=',
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) return { ok: false, series: null, plates: null, error: 'HTTP ' + res.status }
    const payload = await res.json()
    if (!payload || payload.result !== 'success') return { ok: false, series: null, plates: null, error: '接口返回异常' }
    return { ok: true, series: (payload.qxlive && payload.qxlive.series) || null, plates: payload.plates || null, error: '' }
  } catch (err) {
    return { ok: false, series: null, plates: null, error: String(err.message || err) }
  }
}

/** 连板文本 → 板数（"2连板"→2、"首板"→1、"破板"→0），无法识别返回 null */
function parseBan(text) {
  const s = String(text || '').trim()
  if (s === '破板') return 0
  const m = s.match(/(\d+)\s*连板/)
  if (m) return Number(m[1])
  if (s === '首板') return 1
  return null
}

function stripTags(html) {
  return String(html || '').replace(/<[^>]*>/g, '').trim()
}

/**
 * 爆发板块的标的明细（duanxianxia getWebKaipanStock，返回 HTML 表格行，每板块最多 50 行）
 * 行结构（2026-12-08 实测）：代码 ｜ 名称（末尾带「龙一/龙二/破板」标签）｜ 涨幅 ｜ N连板 ｜ 领涨次数 ｜ 金额 ｜ 实际流通 ｜ 人气
 * @param {string} plateCode 板块 code（今日市场快照 plates 首位的 code）
 * @param {number} limit 最多返回行数，默认 5
 * @returns {Promise<{ok:boolean, rows:Array<{code,name,zf,ban,dragon,amountText,leadCount,pop}>, error:string}>}
 */
export async function fetchKaipanStockRows(plateCode, limit = 5) {
  if (!plateCode) return { ok: false, rows: [], error: '缺少 plateCode' }
  let html = ''
  let lastError = ''
  // 接口偶发返回空（页面也重试 2 次），空结果重试
  for (let attempt = 0; attempt < 3 && !html; attempt++) {
    try {
      const res = await fetch(DXX_API + '/getWebKaipanStock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
        body: 'plateCode=' + encodeURIComponent(plateCode),
        signal: AbortSignal.timeout(10000),
      })
      if (!res.ok) { lastError = 'HTTP ' + res.status; break }
      const payload = await res.json()
      html = (payload && payload.result) || ''
      if (!html) lastError = '接口返回空'
    } catch (err) {
      lastError = String(err.message || err)
    }
    if (!html && attempt < 2) await new Promise((r) => setTimeout(r, 400 * (attempt + 1)))
  }
  const trs = html.match(/<tr[\s\S]*?<\/tr>/g) || []
  const rows = []
  for (const tr of trs) {
    const cells = (tr.match(/<td[\s\S]*?<\/td>/g) || [])
    if (cells.length < 4) continue
    const code = (stripTags(cells[0]).match(/(\d{6})/) || [])[1]
    if (!code) continue
    const nameCell = stripTags(cells[1])
    const dragonMatch = nameCell.match(/(龙[一二三四五六七八九十]+|破板)$/)
    const zfText = stripTags(cells[2])
    rows.push({
      code,
      name: dragonMatch ? nameCell.slice(0, -dragonMatch[0].length) : nameCell,
      dragon: dragonMatch ? dragonMatch[0] : '',
      zf: Number.isFinite(Number(zfText.replace('%', ''))) ? Number(zfText.replace('%', '')) : null,
      ban: parseBan(stripTags(cells[3])),
      leadCount: Number(stripTags(cells[4])) || null,
      amountText: stripTags(cells[5]) || '',
      pop: Number(stripTags(cells[7])) || null,
    })
    if (rows.length >= limit) break
  }
  return { ok: rows.length > 0, rows, error: rows.length ? '' : (lastError || '未解析到标的行') }
}
