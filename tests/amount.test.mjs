// 量能页（workers/stock/amount.html）渲染逻辑单测：把页面内联脚本放进带桩 DOM 的 vm 里跑，
// 校验「今日 / 昨日同期」双曲线的对齐、较昨日增幅，以及周末假期等边界下的标注与降级。
// 不取数、不连库、不发请求——上游数据用构造的分时序列。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const html = fs.readFileSync(path.join(ROOT, '..', 'workers', 'stock', 'amount.html'), 'utf8')
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1]

const pad2 = (v) => String(v).padStart(2, '0')
const fmtTime = (m) => pad2(Math.floor(m / 60)) + ':' + pad2(m % 60)

// 与东财分时一致的全天时间轴：09:30-11:30 + 13:01-15:00
function sessionTimes () {
  const out = []
  for (let m = 9 * 60 + 30; m <= 11 * 60 + 30; m += 1) out.push(fmtTime(m))
  for (let m = 13 * 60 + 1; m <= 15 * 60; m += 1) out.push(fmtTime(m))
  return out
}

// 北京时间日期，与页面 bjToday 同口径（数据源按北京时间出日期）
function bjDate (offsetDays) {
  const d = new Date(Date.now() + (8 * 3600 + offsetDays * 86400) * 1000)
  return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate())
}

function makeCumulative (times, total) {
  const step = total / times.length
  let s = 0
  return times.map((t) => {
    s += step
    return Number(s.toFixed(2))
  })
}

function buildData (opts) {
  const all = sessionTimes()
  const times = opts.times || (opts.partial ? all.slice(0, 121) : all)
  const cum = makeCumulative(times, opts.todayTotal)
  const data = {
    ok: true,
    days: [{ date: opts.dataDate, times, minutes: cum.slice(), cumulative: cum }],
    prevDay: null,
    forecast: opts.forecast || null,
  }
  if (opts.prevDate) {
    data.prevDay = { date: opts.prevDate, times: all, cumulative: makeCumulative(all, opts.prevTotal) }
  }
  return data
}

/** 构造一份「行情已推进到某时刻」的响应：时间轴截到该时刻，累计为给定值 */
function atTime (opts) {
  const all = sessionTimes()
  const idx = all.indexOf(opts.time)
  assert.notEqual(idx, -1, '测试时刻必须落在交易时段时间轴上：' + opts.time)
  const times = all.slice(0, idx + 1)
  const cum = makeCumulative(times, opts.cumulative)
  return {
    ok: true,
    days: [{ date: opts.dataDate, times, minutes: cum.slice(), cumulative: cum }],
    prevDay: null,
    forecast: opts.forecast,
  }
}

// 在桩环境里执行页面脚本。responses 按轮询次序依次返回：首屏由 start() 触发取第一份，
// 之后每次由桩里的 setInterval 回调触发取下一份，用来验证「每次轮询都按当前时刻重算」。
function runPage (responses) {
  const list = responses.slice()
  const els = {}
  const getEl = (id) => (els[id] || (els[id] = { id, textContent: '', className: '', style: {} }))
  let option = null
  let intervalMs = null
  let intervalCb = null
  let call = 0
  const echartsStub = {
    init: () => ({ setOption: (opt) => { option = opt }, resize: () => {}, dispose: () => {} }),
  }
  const sandbox = {
    console, setTimeout, clearTimeout, URLSearchParams, Date, Math, Number, String, Array, isFinite, parseInt,
    setInterval: (fn, ms) => { intervalMs = ms; intervalCb = fn; return 1 },
    clearInterval: () => {},
    getComputedStyle: () => ({
      getPropertyValue: (n) => ({
        '--text': '#5c6660', '--grid': '#e6e9e4', '--series-prev': '#ef9b92',
        '--series-today': '#d2453a', '--area-today': 'rgba(0,0,0,.08)', '--ref': '#b9c2bc',
      })[n] || '',
    }),
    document: {
      body: { classList: { add () {} } },
      getElementById: getEl,
      createElement: () => ({ style: {}, setAttribute () {}, appendChild () {} }),
      head: { appendChild () {} },
    },
    location: { search: '' },
    window: { addEventListener () {}, echarts: echartsStub },
    echarts: echartsStub,
    fetch: () => {
      const idx = Math.min(call, list.length - 1)
      call += 1
      return Promise.resolve({ json: () => Promise.resolve(list[idx] || list[0]) })
    },
  }
  vm.createContext(sandbox)
  vm.runInContext(script, sandbox, { filename: 'amount.html' })

  const snapshot = () => {
    const [prevSeries, todaySeries] = option.series
    const text = (id) => (els[id] ? els[id].textContent : null)
    const realCount = todaySeries.data.filter((v) => v != null).length
    return {
      labels: { today: text('labToday'), prev: text('labPrev') },
      values: { today: text('today'), prev: text('prev'), forecast: text('forecast') },
      seriesNames: option.series.map((s) => s.name),
      legend: option.legend.data,
      prevSeries: prevSeries.data,
      todayLen: todaySeries.data.length,
      realCount,
      markLineCount: todaySeries.markLine ? todaySeries.markLine.data.length : 0,
      tooltip: option.tooltip.formatter,
    }
  }

  return new Promise((resolve) => {
    const states = []
    let polled = 0
    const step = () => {
      if (polled >= list.length) {
        resolve({ intervalMs, states })
        return
      }
      if (polled > 0) intervalCb() // 首屏已由 start() 触发，后续靠回调模拟轮询
      polled += 1
      setTimeout(() => {
        states.push(snapshot())
        step()
      }, 20)
    }
    step()
  })
}

/** 单次渲染（首屏）的便捷封装 */
function renderPage (data) {
  return runPage([data]).then(({ intervalMs, states }) => Object.assign({ intervalMs }, states[0]))
}

function tip (r, index = 5) {
  return r.tooltip([
    { dataIndex: index, axisValue: '10:00', seriesName: r.seriesNames[0], value: 6000, marker: '[M1]' },
    { dataIndex: index, axisValue: '10:00', seriesName: r.seriesNames[1], value: 6300, marker: '[M2]' },
  ])
}

test('正常工作日：今日曲线 + 昨日同期对照，标注为「较昨日」', async () => {
  const r = await renderPage(buildData({
    dataDate: bjDate(0), prevDate: bjDate(-1), todayTotal: 14609, prevTotal: 14421,
    forecast: { value: 14000, low: 13200, high: 14900, samples: 31, source: 'grid5m' },
  }))

  assert.deepEqual(r.labels, { today: '今日累计', prev: '昨日同期' })
  // 系列名与图例来自 vm 内，跨上下文数组不做严格深比较
  assert.equal(r.seriesNames.join('|'), '昨日同期|今日累计')
  assert.equal(r.legend.join('|'), '昨日同期|今日累计')

  // 预测值随每次轮询实时渲染
  assert.equal(r.values.forecast, '14000.0')

  // 昨日曲线与今日同刻对齐：全天点数一致时，末点即昨日全天成交额
  assert.equal(r.prevSeries[r.prevSeries.length - 1], 14421)
  assert.equal(r.prevSeries[r.realCount - 1], 14421)
  assert.match(tip(r), /较昨日：[+-]\d/)
})

test('开市首分钟：9:30 的一万多亿预测照常渲染，不因数值大而跳过', async () => {
  const r = await renderPage(buildData({
    dataDate: bjDate(0), prevDate: bjDate(-1), todayTotal: 150, prevTotal: 14421,
    times: ['09:30'],
    forecast: { value: 16738.5, low: 14664, high: 18832.5, samples: 5, source: 'open1m' },
  }))

  assert.equal(r.values.today, '150.0')
  assert.equal(r.values.forecast, '16738.5')
})

test('周末：数据是最近工作日（周五），基准是前一工作日（周四），不冒充今日', async () => {
  const dataDate = bjDate(-2)
  const prevDate = bjDate(-3)
  const r = await renderPage(buildData({
    dataDate, prevDate, todayTotal: 14609, prevTotal: 14421,
  }))

  assert.equal(r.labels.today, dataDate.slice(5) + ' 累计')
  assert.equal(r.labels.prev, '前一工作日')
  assert.equal(r.seriesNames.join('|'), ['前一工作日', dataDate.slice(5) + ' 累计'].join('|'))
  assert.match(tip(r), /较前一工作日：[+-]\d/)
  // 基准仍是前一工作日，不会退化成与主曲线同日（否则增幅恒为 0）
  assert.equal(r.prevSeries[r.prevSeries.length - 1], 14421)
  assert.doesNotMatch(tip(r), /：0\.0%/, '基准未退化成与主曲线同日，增幅不应为 0')
})

test('假期后首日：当日有数据但基准隔了多天，按「前一工作日」标注', async () => {
  const prevDate = bjDate(-3)
  const r = await renderPage(buildData({
    dataDate: bjDate(0), prevDate, todayTotal: 15000, prevTotal: 14421,
  }))

  assert.equal(r.labels.today, '今日累计')
  assert.equal(r.labels.prev, '前一工作日')
  assert.equal(r.prevSeries[r.prevSeries.length - 1], 14421)
})

test('盘中半天：昨日曲线按时刻前向对齐，尾部补空不拉满，增幅按同一时刻比', async () => {
  const r = await renderPage(buildData({
    dataDate: bjDate(0), prevDate: bjDate(-1), todayTotal: 7000, prevTotal: 14421, partial: true,
  }))

  assert.equal(r.realCount, 121)
  assert.ok(r.todayLen > r.realCount, '尾部应补空到全天时间轴')
  // 增幅基准是今日最后一个真实点对应的昨日值，而不是补齐到 15:00 的昨日全天
  assert.equal(r.prevSeries[r.realCount - 1], Number((14421 * (121 / 241)).toFixed(2)))
  assert.notEqual(r.prevSeries[r.realCount - 1], 14421)
  assert.equal(r.markLineCount, 0, '不画水平参照线，避免标签与曲线压叠')
})

test('无基准数据：昨日曲线为空、悬浮提示不含增幅行，主图不受影响', async () => {
  const r = await renderPage(buildData({ dataDate: bjDate(0), todayTotal: 7000, partial: true }))

  assert.equal(r.values.prev, '--')
  assert.ok(r.prevSeries.every((v) => v == null))
  assert.equal(r.realCount, 121)
  // 基准缺失时悬浮提示不输出增幅行，而不是给出 0% 或 NaN
  assert.doesNotMatch(tip(r), /较前一工作日/)
})

test('轮询间隔为 30 秒', async () => {
  const r = await renderPage(buildData({ dataDate: bjDate(0), todayTotal: 14609 }))
  assert.equal(r.intervalMs, 30000)
})

test('连续轮询：每轮都按当前时刻重算并渲染预测，预测值随行情推进回落并收敛', async () => {
  const dataDate = bjDate(0)
  // 数值取自真实上游实测：9:30 一万多亿，随后回落，收盘收敛到实际值
  const steps = [
    { time: '09:30', cumulative: 150, forecast: { value: 16738.5, low: 14664, high: 18832.5, samples: 5, source: 'open1m' } },
    { time: '09:35', cumulative: 1500, forecast: { value: 13661, low: 11705, high: 16480, samples: 60, source: 'grid5m' } },
    { time: '11:00', cumulative: 7600, forecast: { value: 13807, low: 12587, high: 15288, samples: 60, source: 'grid5m' } },
    { time: '14:00', cumulative: 11000, forecast: { value: 13680, low: 13354, high: 14290, samples: 60, source: 'grid5m' } },
    { time: '15:00', cumulative: 13466, forecast: { value: 13466, low: 13466, high: 13466, samples: 60, source: 'grid5m' } },
  ]

  const { intervalMs, states } = await runPage(steps.map((s) => atTime({ dataDate, ...s })))

  assert.equal(intervalMs, 30000, '间隔应为 30 秒')
  assert.equal(states.length, steps.length, '五次轮询各渲染一次')

  // 每轮渲染的预测值等于该轮后端返回的值，说明是按当前时刻重算，而非沿用上一轮
  assert.deepEqual(
    states.map((s) => s.values.forecast),
    ['16738.5', '13661.0', '13807.0', '13680.0', '13466.0'],
  )
  assert.deepEqual(
    states.map((s) => s.values.today),
    ['150.0', '1500.0', '7600.0', '11000.0', '13466.0'],
  )

  // 9:30 的一万多亿在开盘几分钟后回落，尾盘收敛到实际累计
  assert.ok(Number(states[0].values.forecast) > Number(states[1].values.forecast), '9:30 的预测应高于 09:35')
  assert.equal(states.at(-1).values.forecast, states.at(-1).values.today, '收盘时预测收敛到实际累计')
})
