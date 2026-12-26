// 收盘日报：组装 / 渲染 / 明日看点核验 的纯函数单测（不取数、不连库、不调 LLM）
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildReport, rebuildLhb } from '../workers/report/build.mjs'
import { computeIndicators, ruleFallback } from '../workers/report/persistence.mjs'
import { checkOutput, validateSchema } from '../workers/report/outlook.mjs'
import { renderReport, renderParts, renderLhbSupplement } from '../workers/report/render.mjs'

const DATE = '2026-12-07'

function fixtureCollect() {
  const chg = new Map([['000001', 2], ['000002', -3], ['000003', 5]])
  return {
    tradeDate: DATE,
    tradingDay: true,
    prevDate: '2026-12-04',
    sh: { date: DATE, close: 3600, amount: 7.4e11, prevClose: 3618, prevAmount: 9e11 },
    sz: { date: DATE, close: 10700, amount: 8.3e11, prevClose: 10800, prevAmount: 1.1e12 },
    quotes: new Map([['000001', { name: '上证指数', price: 3600, chgPct: -0.5, amount: 1 }]]),
    breadth: { ok: true, up: 3000, down: 2000, flat: 100, chg },
    pools: {
      zt: { ok: true, items: [{ code: '000001', name: '甲', lianban: 3, changePct: 10 }, { code: '000004', name: '丁', lianban: 1, changePct: 10 }] },
      dt: { ok: false, items: [] },
      zb: { ok: true, items: [{ code: '000005', name: '戊', lianban: 1 }] },
    },
    poolsPrev: { zt: { ok: true, items: [{ code: '000001', name: '甲', lianban: 2 }, { code: '000002', name: '乙', lianban: 1 }, { code: '000003', name: '丙', lianban: 1 }] } },
    sectors: { live: true, boards: [{ name: '机器人', amount: 2e10, changePct: 3.2 }] },
    hot: { ok: true, rows: [{ source: 'em', code: '000001', name: '甲', rank: 1, fetchedAt: '2026-12-07 18:00' }] },
    lhb: {
      ok: true, error: '',
      rows: [
        { code: '000001', name: '甲', explanation: '日涨幅偏离值达到7%的前5只证券', isThreeDay: false, changePct: 10, netAmt: 2.45e8, dealRatio: 36.3 },
        { code: '000001', name: '甲', explanation: '连续三个交易日内，涨幅偏离值累计达到20%的证券', isThreeDay: true, changePct: 10, netAmt: 1e7, dealRatio: 5 },
        { code: '600001', name: '非热门', explanation: '日涨幅偏离值达到7%的前5只证券', isThreeDay: false, changePct: 10.03, netAmt: 1.34e8, dealRatio: 20 },
        { code: '600002', name: '三日榜', explanation: '连续三个交易日内，涨幅偏离值累计达到20%的证券', isThreeDay: true, changePct: 10, netAmt: 9e8, dealRatio: 20 },
      ],
    },
    seats: {
      ok: true,
      rows: [
        { code: '000001', side: 'buy', seatCode: '1', seatName: '机构专用', seatType: 'org', buy: 3e8, sell: null, net: 3e8 },
        { code: '000001', side: 'sell', seatCode: '2', seatName: '深股通专用', seatType: 'north', buy: null, sell: 1e8, net: -1e8 },
      ],
    },
    snapshot: { ok: true, error: '', topPlateName: '机器人', strong: { ok: true, series: { QX: [80, 84], ZT: [100, 108], PB: [80, 81.2], HSLN: [300, 378] }, plates: { 1: { name: '机器人', val: '22376', code: '801159', ztcount: '37' } } }, money: null, topStocks: { ok: true, rows: [{ code: '603273', name: '天元智能', zf: 9.99, ban: 2, dragon: '龙一' }] } },
    events: [{ title: '事件A', status: 'done' }],
  }
}

test('buildReport：指数/涨跌/连板/龙虎榜热门股分组', () => {
  const r = buildReport(fixtureCollect(), DATE, { today: DATE })
  assert.equal(r.indexes[0].price, 3600)
  assert.equal(r.indexes[0].chgPct, -0.5)
  assert.equal(r.marketAmount.today, 7.4e11 + 8.3e11)
  // 跌停池为空但涨停池有数据 → 0 而非 null
  assert.equal(r.pools.dtCount, 0)
  assert.equal(r.pools.ztCount, 2)
  assert.deepEqual(r.pools.lianban.map((g) => g.ban), [3])
  // 同票多理由去重：保留净买额绝对值最大的单日榜那条
  assert.equal(r.lhb.hot.length, 1)
  assert.equal(r.lhb.hot[0].explanation, '日涨幅偏离值达到7%的前5只证券')
  assert.equal(r.lhb.hot[0].orgNet, 3e8)
  assert.equal(r.lhb.hot[0].northNet, -1e8)
  assert.equal(r.lhb.hot[0].ban, 3)
  // 其余净买只取非三日榜、非热门股
  assert.deepEqual(r.lhb.other.map((x) => x.name), ['非热门'])
  // 快照
  assert.equal(r.marketSnapshot.ok, true)
})

test('持续性指标：昨日涨停今日表现按日K推算的上一交易日计算', () => {
  const c = fixtureCollect()
  const r = buildReport(c, DATE, { today: DATE })
  const { indicators } = computeIndicators({ report: r, collect: c, prevReports: [], hotRows: c.hot.rows })
  const carry = indicators.find((i) => i.key === 'zt_carryover')
  assert.ok(carry)
  // 昨日 3 只涨停：甲 +2%、乙 -3%、丙 +5% → 红盘率 66.7%，甲（昨 2 板）今日再涨停 → 晋级率 100%
  assert.match(carry.text, /红盘率 66\.7%/)
  assert.match(carry.text, /晋级率 100%/)
  const lhb = indicators.find((i) => i.key === 'lhb_hot_structure')
  assert.match(lhb.text, /机构净买 1 只/)
})

test('渲染：段落齐全、金额格式、失败段落显示 --', () => {
  const c = fixtureCollect()
  const r = buildReport(c, DATE, { today: DATE })
  const fb = ruleFallback(computeIndicators({ report: r, collect: c, prevReports: [], hotRows: [] }).indicators, new Set())
  const md = renderReport(r, fb)
  for (const head of ['今日市场 · 数据快照', '**指数**', '**涨跌**', '**板块', '**人气榜', '龙虎榜 · 热门股席位', '其余净买 TOP5', '明日看点', '**今日分析**']) {
    assert.ok(md.includes(head), '缺少段落 ' + head)
  }
  assert.ok(md.includes('封板率 81.2%'))
  assert.ok(md.includes('净买 +24,500 万'))
  assert.ok(md.includes('机构 +30,000万 / 北向 -10,000万'))
  assert.ok(md.includes('龙一 天元智能（+9.99%，2 连板）'))
  // 板块走实时成交额回退
  assert.ok(md.includes('机器人 成交 200 亿'))
  assert.equal(renderParts(r, fb).length, 1)
  assert.ok(renderLhbSupplement(r).includes('龙虎榜补发'))
})

test('龙虎榜未公布：pending 提示，19:10 用 rebuildLhb 补发', () => {
  const c = fixtureCollect()
  c.lhb = { ok: false, rows: [], error: '当日无上榜数据' }
  c.seats = { ok: false, rows: [], error: '' }
  const r = buildReport(c, DATE, { today: DATE })
  assert.equal(r.lhb.pending, true)
  assert.ok(renderReport(r, null).includes('席位数据未更新'))
  const rebuilt = rebuildLhb(r, fixtureCollect().lhb.rows, fixtureCollect().seats.rows)
  assert.equal(rebuilt.ok, true)
  assert.equal(rebuilt.hot.length, 1)
  assert.equal(rebuilt.hot[0].ban, 3, '热度沿用 18:10 存下的连板数')
})

test('明日看点核验：禁词 / 主题白名单 / 数字溯源 / 观察对象白名单', () => {
  const parsed = {
    points: [
      { topic: '封板率', evidence: '今日封板率 68.9%（涨停 51、炸板 23）', structure: '延续', confirmTomorrow: '封板率维持在 70% 以上', invalidate: '跌破 60%' },
      { topic: '封板率', evidence: '建议关注，明日大概率上涨', structure: '延续', confirmTomorrow: 'x', invalidate: 'y' },
      { topic: '不存在的板块', evidence: '今日封板率 68.9%', structure: '延续', confirmTomorrow: 'x', invalidate: 'y' },
      { topic: '连板高度', evidence: '最高 9 板', structure: '延续', confirmTomorrow: 'x', invalidate: 'y' },
    ],
    watch: [{ name: '华映科技', why: '连板' }, { name: '凭空捏造', why: 'x' }],
    summary: '中性总结',
  }
  const inputJson = JSON.stringify({ indicators: [{ text: '今日封板率 68.9%（涨停 51、炸板 23）' }] })
  const res = checkOutput(parsed, new Set(['封板率', '连板高度']), new Set(['华映科技']), inputJson)
  assert.equal(res.points.length, 1, '禁词 / 主题不在输入 / 数字无法溯源的条目都被丢弃')
  assert.equal(res.violations.length, 3)
  assert.deepEqual(res.watch.map((w) => w.name), ['华映科技'])
  assert.equal(validateSchema(parsed), true)
  assert.equal(validateSchema({ points: [] }), false)
  assert.equal(validateSchema({ points: [{ topic: 'a', evidence: 'b', structure: '看涨', confirmTomorrow: 'c', invalidate: 'd' }], summary: 's' }), false)
})
