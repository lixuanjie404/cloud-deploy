/**
 * 标的映射与资金确认（从 catalyst/mapping.mjs 平移，取数复用 workers/fetch/eastmoney.js）
 */
import { fetchBoardStocks, fetchPool, fetchMainFlow } from '../fetch/eastmoney.js'

export function matchBoard(name, boards) {
  const target = String(name || '').trim()
  if (!target) return null
  const exact = boards.find((b) => b.name === target)
  if (exact) return exact
  const contains = boards.filter((b) => b.name.includes(target) || target.includes(b.name))
  return contains.length === 1 ? contains[0] : null
}

export function confirmStatus(stock, ztMap, flowMap) {
  const zt = ztMap.get(stock.code)
  const flow = flowMap.get(stock.code) || 0
  if (zt && (zt.broken > 0 || zt.lianban >= 3)) {
    return { status: '已兑现', reason: '连板' + zt.lianban + '/炸板' + zt.broken + '次', flow }
  }
  if (zt && zt.lianban >= 1) {
    return { status: '已启动', reason: zt.lianban + '连板', flow }
  }
  if (flow > 0) {
    return { status: '待发酵', reason: '主力净流入', flow }
  }
  return { status: '观望', reason: '资金未确认', flow }
}

/**
 * 把 LLM 输出的板块映射到成分股并按资金状态确认
 * @param {Array<{code,name}>} boards 已匹配的板块（含 code）
 * @param {Map} ztMap 涨停池（code → {lianban,broken,...}）
 * @param {Map} flowMap 主力净额
 */
export async function mapAndConfirm(boards, ztMap, flowMap, maxPerBoard = 3) {
  // 板块列表拉取失败时会用 FALLBACK_BOARDS 兜底，其 code 为空串，无法拉成分股。
  // 这类板块必须跳过并记日志：否则 fetchBoardStocks('') 会拼出 fs=b: 的无效请求，
  // 上游返回空，候选标的静默变空、页面只显示"暂无符合条件的标的"，无法区分"拉取失败"与"确实无标的"。
  const withCode = (boards || []).filter((b) => b && b.code)
  const codeless = (boards || []).length - withCode.length
  if (codeless > 0) {
    console.warn('[mapping] 跳过 ' + codeless + ' 个无 code 的兜底板块，候选标的仅基于 ' + withCode.length + ' 个可拉取板块')
  }
  // 并行拉取所有板块成分股（串行会让 8 个板块累积到上百秒）；限制最多 8 个板块
  const limited = withCode.slice(0, 8)
  const groups = await Promise.all(limited.map(async (board) => {
    try {
      const stocks = await fetchBoardStocks(board.code)
      // 只保留上涨的票。不设涨幅上限：涨停股（主板 10%、创业/科创 20%、北交所 30%）
      // 必须保留，confirmStatus 依赖 ztMap 的连板/炸板信息把它们判为"已启动/已兑现"；
      // 原先 chg < 9.5 会把涨停股全部排除，导致这两档状态恒不可达。
      // 排序仍按涨幅升序，优先给出尚未大涨、处于启动早期的标的。
      return stocks
        .filter((s) => s.chg > 0)
        .sort((a, b) => a.chg - b.chg)
        .slice(0, maxPerBoard)
        .map((stock) => ({ ...stock, board: board.name, boardCode: board.code, ...confirmStatus(stock, ztMap, flowMap) }))
    } catch (err) {
      console.warn('[mapping] 拉取板块成分股失败 board=' + board.code + ' ' + board.name + ': ' + (err && err.message))
      return []
    }
  }))
  const flat = groups.flat()
  const seen = new Set()
  return flat.filter((s) => {
    if (seen.has(s.code)) return false
    seen.add(s.code)
    return true
  })
}

/** 组装市场基础数据：涨停池 Map + 主力净额 Map */
export async function marketData(date) {
  const [pool, flow] = await Promise.all([
    fetchPool('zt', date),
    fetchMainFlow(),
  ])
  const ztMap = new Map()
  for (const it of pool) {
    ztMap.set(it.code, { lianban: it.lianban, broken: it.broken, firstSeal: it.firstSeal })
  }
  return { ztMap, flowMap: flow }
}
