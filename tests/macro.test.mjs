import test from 'node:test'
import assert from 'node:assert/strict'
import { chatWithTools } from '../workers/analyze/llm.mjs'
import { runPipeline } from '../workers/analyze/index.mjs'
import { MESSAGE_TYPES, fallbackMessageType, normalizeMessageType } from '../workers/analyze/msgtype.mjs'
import { buildTriageMessages, routeAndClassify } from '../workers/analyze/route.mjs'
import { MACRO_STEP_TIMEOUT_MS, MACRO_TYPE, macroScores, macroToolsMaxRounds, renderMacroReport, runMacroPipeline, signalLevel } from '../workers/analyze/macro.mjs'

const STEP_MARKERS = [
  ['facts', '第一步：说事实'],
  ['expectation', '第二步：说预期差'],
  ['transmission', '第三步：说传导链'],
  ['mapping', '第四步：说资产映射'],
  ['pricing', '第五步：说定价与拥挤'],
  ['sustainability', '第六步：说可持续性'],
  ['conclusion', '第七步：说结论和动作'],
]

function unitEnv(extra = {}) {
  return {
    LLM_CHAIN: 'openrouter',
    LLM_OPENROUTER_BASE: 'https://unit.test/v1',
    LLM_OPENROUTER_KEY_ENV: 'TEST_KEY',
    LLM_OPENROUTER_MODELS: 'openrouter/free',
    TEST_KEY: 'test-key',
    ...extra,
  }
}

function reply(payload) {
  return Response.json({
    model: 'openrouter/free',
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(payload) } }],
  })
}

function sampleMacro() {
  return {
    facts: {
      subType: '货币政策',
      messageDate: '2026-12-11',
      summary: '央行宣布降准 0.5 个百分点',
      content: '央行决定下调存款准备金率 0.5 个百分点，释放长期资金约 1 万亿元。',
      magnitude: '降准 0.5 个百分点，约 1 万亿元，下周一生效',
      markets: ['A股', '债市'],
      sources: [{ ref: 'W1', title: '央行公告解读', date: '2026-12-11', url: 'https://example.test/a' }],
    },
    expectation: {
      consensus: '市场预期降准 0.25 个百分点',
      actual: '实际降准 0.5 个百分点',
      direction: '高于预期',
      surprise: '超预期约 0.25 个百分点',
      score: 24,
      reason: '幅度是预期两倍',
    },
    transmission: {
      mostDirect: '流动性链',
      secondary: '利率链',
      constrained: '汇率链',
      chains: {
        rate: { score: 4, note: '短端利率下行' },
        liquidity: { score: 5, note: '银行体系资金面宽松' },
        fx: { score: 2, note: '利差收窄压制汇率' },
        earnings: { score: 3, note: '融资成本下降' },
      },
      score: 16,
      coreLogic: '先松资金面，再压短端利率，汇率端被约束',
    },
    mapping: {
      firstMover: '债市先反应',
      bond: '短端先下、长端空间有限',
      equityStyle: '成长与小盘受益',
      aShareIndustries: ['券商', '科技成长', '地产链'],
      hk: '港股科技与内房同步受益',
      us: '美股中概小幅映射',
      commodity: '工业品中性偏多',
      fx: '人民币短线承压',
      mostBenefited: '利率敏感型成长资产',
      mostHarmed: '银行净息差',
      score: 17,
    },
    pricing: {
      sector: '券商与成长板块',
      gain20d: '+8%',
      gainPercentile: '60% 分位',
      turnoverPercentile: '70% 分位',
      marginPercentile: '55% 分位',
      position: '中位',
      pricedIn: '部分',
      crowding: '中',
      verdict: '催化剂',
      score: 12,
    },
    sustainability: {
      followUpPolicy: '仍有降息窗口',
      dataVerification: '下周社融与 M2 数据',
      timeline: '资金下周一到位',
      nature: '趋势',
      score: 12,
    },
    conclusion: {
      action: '试仓',
      verificationIndicators: ['短端资金利率', '社融增速', '券商板块成交额'],
      falsifier: '资金利率不降反升',
      stopLoss: '跌破事件前低点 3%',
      reviewTime: '一周后',
      scenarios: {
        bull: { probability: 40, trigger: '降息跟进', benefit: '成长与券商' },
        base: { probability: 45, trigger: '仅降准落地', benefit: '大盘均衡' },
        bear: { probability: 15, trigger: '汇率承压引发收紧', damage: '高估值成长' },
      },
      spoken: '这条消息总分 81 分，属于强信号。',
      confidence: 0.7,
    },
  }
}

test('消息类型共八类，宏观策略在列', () => {
  assert.deepEqual(MESSAGE_TYPES, ['宏观策略', '复盘', '主题观点', '资讯汇总', '政策', '文件图片分享', '其他'])
})

test('消息类型输出归一：精确、包含与未知', () => {
  assert.equal(normalizeMessageType({ type: '宏观策略' }).type, '宏观策略')
  assert.equal(normalizeMessageType({ type: '宏观策略（货币政策）' }).type, '宏观策略')
  assert.equal(normalizeMessageType({ type: '券商研报' }).type, '其他')
  assert.equal(normalizeMessageType(null).type, '其他')
  assert.equal(normalizeMessageType({ type: '政策', confidence: 3 }).confidence, 1)
})

test('分类提示词覆盖全部类别与判定口径', () => {
  const text = buildTriageMessages({ title: '央行降准', content: '降准 0.5 个百分点', source: '新华财经' })
    .map((m) => m.content).join('\n')
  for (const type of MESSAGE_TYPES) assert.ok(text.includes(type), type)
  assert.match(text, /券商研报/)
  assert.match(text, /央行降准/)
  assert.match(text, /message_type/)
})

test('类型识别失败时回落到「其他」并保持原分析路径', async () => {
  const { route, messageType } = await routeAndClassify({ title: '某公司调研纪要' }, {})
  assert.equal(messageType.type, '其他')
  assert.equal(messageType.source, 'fallback')
  assert.equal(route.source, 'rules-fallback')
  assert.deepEqual(fallbackMessageType().type, '其他')
})

test('每轮 LLM 调用超时固定 10 分钟，工具轮次有上限', () => {
  assert.equal(MACRO_STEP_TIMEOUT_MS, 600000)
  assert.equal(MACRO_TYPE, '宏观策略')
  assert.equal(macroToolsMaxRounds({}), 4)
  assert.equal(macroToolsMaxRounds({ MACRO_TOOLS_MAX_ROUNDS: '2' }), 2)
  assert.equal(macroToolsMaxRounds({ MACRO_TOOLS_MAX_ROUNDS: '99' }), 8)
  assert.equal(macroToolsMaxRounds({ MACRO_TOOLS_MAX_ROUNDS: '0' }), 4)
})

test('五维得分确定性汇总为总分与信号级别', () => {
  const scores = macroScores(sampleMacro())
  assert.equal(scores.total, 24 + 16 + 17 + 12 + 12)
  assert.equal(scores.level, '强信号')
  assert.equal(signalLevel(80), '强信号')
  assert.equal(signalLevel(79), '中等信号')
  assert.equal(signalLevel(65), '中等信号')
  assert.equal(signalLevel(64), '弱信号')
  assert.equal(signalLevel(50), '弱信号')
  assert.equal(signalLevel(49), '噪声')
})

test('越界与缺失得分按上限截断，不会放大总分', () => {
  const macro = sampleMacro()
  macro.expectation.score = 999
  macro.pricing.score = -20
  macro.sustainability.score = 'abc'
  const scores = macroScores(macro)
  assert.equal(scores.expectation, 30)
  assert.equal(scores.pricing, 0)
  assert.equal(scores.sustainability, 0)
  assert.equal(scores.total, 30 + 16 + 17 + 0 + 0)
})

test('钉钉模板按九段结构渲染并带上交叉验证链接', () => {
  const card = renderMacroReport(sampleMacro())
  assert.match(card, /^【宏观策略消息分析结果】/)
  for (const section of ['一、消息摘要', '二、五维评分', '三、传导链判断', '四、资产映射结论', '五、定价与拥挤判断', '六、情景与概率', '八、验证与风控', '九、口述结论']) {
    assert.ok(card.includes(section), section)
  }
  assert.match(card, /消息类型：货币政策/)
  assert.match(card, /1\. 预期差（30分）：24分/)
  assert.match(card, /利率链：4分（短端利率下行）/)
  assert.match(card, /总分：81 \/ 100/)
  assert.match(card, /信号级别：强信号/)
  assert.match(card, /交叉验证来源：\[W1\] 央行公告解读 2026-12-11 https:\/\/example\.test\/a/)
  assert.match(card, /乐观情景（概率40%）：触发条件降息跟进，受益方向成长与券商/)
  assert.match(card, /悲观情景（概率15%）：触发条件汇率承压引发收紧，受损方向高估值成长/)
  assert.match(card, /止损\/退出条件：跌破事件前低点 3%/)
})

test('缺字段时模板用占位文案，不产出 undefined', () => {
  const card = renderMacroReport({})
  assert.ok(!card.includes('undefined'))
  assert.match(card, /消息类型：未分类/)
  assert.match(card, /总分：0 \/ 100/)
  assert.match(card, /信号级别：噪声/)
  assert.match(card, /交叉验证来源：未检索到公开链接/)
})

test('七步按顺序各调一次 LLM，并把上一步结论喂给下一步', async () => {
  const originalFetch = globalThis.fetch
  const sample = sampleMacro()
  const order = []
  const users = []
  globalThis.fetch = async (_url, init) => {
    const user = JSON.parse(init.body).messages.find((m) => m.role === 'user').content
    users.push(user)
    const step = STEP_MARKERS.find(([, marker]) => user.includes(marker))
    assert.ok(step, '未识别的步骤指令')
    order.push(step[0])
    return reply(sample[step[0]])
  }
  try {
    const started = []
    const finished = []
    const out = await runMacroPipeline(
      { title: '央行降准 0.5 个百分点', content: '释放长期资金约 1 万亿元', source: '新华财经' },
      unitEnv(),
      {
        step: (key) => started.push(key),
        mark: (label, key) => finished.push(key),
        check: async () => {},
        onTool: () => {},
        onEvent: () => {},
        logContext: {},
        deadline: 0,
        tools: [],
      },
    )
    assert.deepEqual(order, ['facts', 'expectation', 'transmission', 'mapping', 'pricing', 'sustainability', 'conclusion'])
    assert.deepEqual(started, order)
    assert.deepEqual(finished, order)
    assert.equal(out.facts.subType, '货币政策')
    assert.equal(out.conclusion.action, '试仓')
    // 第二步起带上前序结论，第七步带确定性算出的总分与级别
    assert.ok(!users[0].includes('已完成步骤的结论'))
    assert.ok(users[1].includes('已完成步骤的结论') && users[1].includes('货币政策'))
    assert.ok(users[6].includes('"scores"') && users[6].includes('强信号'))
    assert.equal(macroScores(out).total, 81)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('中断重投后从断点续跑：已完成步骤不再调 LLM', async () => {
  const originalFetch = globalThis.fetch
  const sample = sampleMacro()
  const order = []
  globalThis.fetch = async (_url, init) => {
    const user = JSON.parse(init.body).messages.find((m) => m.role === 'user').content
    const step = STEP_MARKERS.find(([, marker]) => user.includes(marker))
    assert.ok(step, '未识别的步骤指令')
    order.push(step[0])
    return reply(sample[step[0]])
  }
  try {
    const checkpoints = []
    const out = await runMacroPipeline(
      { title: '央行降准 0.5 个百分点', content: '释放长期资金约 1 万亿元', source: '新华财经' },
      unitEnv(),
      {
        step: () => {},
        mark: () => {},
        check: async () => {},
        onTool: () => {},
        onEvent: () => {},
        logContext: {},
        deadline: 0,
        tools: [],
        // 前三步在上一轮已完成并落库
        resume: { facts: sample.facts, expectation: sample.expectation, transmission: sample.transmission },
        onCheckpoint: async (checkpoint) => checkpoints.push(checkpoint),
      },
    )
    assert.deepEqual(order, ['mapping', 'pricing', 'sustainability', 'conclusion'])
    assert.deepEqual(Object.keys(checkpoints.at(-1).macro), ['facts', 'expectation', 'transmission', 'mapping', 'pricing', 'sustainability', 'conclusion'])
    assert.equal(out.facts.subType, '货币政策')
    assert.equal(macroScores(out).total, 81)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('流水线一次调用完成路由与类型识别，宏观策略走七步分支并产出钉钉模板', async () => {
  const originalFetch = globalThis.fetch
  const sample = sampleMacro()
  let triageCalls = 0
  globalThis.fetch = async (_url, init) => {
    const user = JSON.parse(init.body).messages.find((m) => m.role === 'user').content
    if (user.includes('规则扫描到的锚点候选') || user.includes('规则扫描未发现锚点候选')) {
      triageCalls++
      return reply({
        primary_type: 'L1_宏观政策',
        secondary_types: [],
        policy_anchor: [],
        theme: '降准',
        transmission_chain: '政策→流动性→个股',
        confidence: 0.9,
        route_note: '测试路由',
        message_type: '宏观策略',
        message_type_reason: '降准影响利率与流动性',
        message_type_confidence: 0.9,
      })
    }
    const step = STEP_MARKERS.find(([, marker]) => user.includes(marker))
    assert.ok(step, '未识别的步骤指令')
    return reply(sample[step[0]])
  }
  try {
    const events = []
    const data = await runPipeline(
      { title: '央行降准 0.5 个百分点', content: '释放长期资金约 1 万亿元', source: '新华财经' },
      unitEnv(),
      null,
      undefined,
      (type, payload) => events.push({ type, key: payload && payload.key }),
      { sessionId: 'macro-e2e' },
    )
    assert.equal(triageCalls, 1)
    assert.equal(data.type, '宏观策略')
    assert.equal(data.messageType.type, '宏观策略')
    assert.equal(data.macro.scores.total, 81)
    assert.equal(data.card, data.macroCard)
    assert.match(data.card, /^【宏观策略消息分析结果】/)
    assert.deepEqual(data.coreTargets, [])
    assert.ok(events.some((e) => e.type === 'step' && e.key === 'route'))
    assert.ok(!events.some((e) => e.type === 'step' && e.key === 'msgtype'))
    assert.ok(events.some((e) => e.type === 'step' && e.key === 'conclusion'))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('单步调用按 10 分钟超时，不受全局 LLM_TIMEOUT 影响', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    await new Promise((resolve) => setTimeout(resolve, 300))
    return reply({ summary: 'ok', magnitude: 'ok' })
  }
  try {
    const out = await chatWithTools([{ role: 'user', content: 'test' }], unitEnv({ LLM_TIMEOUT: '50' }), {
      tools: null,
      isValid: (p) => !!p.summary,
      timeoutMs: MACRO_STEP_TIMEOUT_MS,
    })
    assert.equal(out.parsed.summary, 'ok')
  } finally {
    globalThis.fetch = originalFetch
  }
})
