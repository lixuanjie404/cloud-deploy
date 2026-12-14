import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MIN_ANCHOR_CLASSES,
  REVIEW_THRESHOLD,
  ROUTE_LABELS,
  buildTriageMessages,
  buildTransmissionChain,
  enforceRoute,
  routeAndClassify,
  routeMessage,
  scanPolicyAnchors,
  scanRecommendation,
  scanTheme,
} from '../workers/analyze/route.mjs'
import { MESSAGE_TYPES } from '../workers/analyze/msgtype.mjs'
import { REGRESSION_CASE, checkCase } from './fixtures/route-cases.mjs'
import { cachePayload, runPipeline } from '../workers/analyze/index.mjs'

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

test('政策锚点按结构类扫描，命中 ≥2 类才算存在锚点', () => {
  const scan = scanPolicyAnchors(REGRESSION_CASE)
  assert.ok(scan.hasAnchor)
  assert.deepEqual(scan.classes.map((c) => c.key), ['meeting', 'plan', 'slogan', 'magnitude'])
  for (const anchor of ['中央经济工作会议', '六张网', '十五五', '4万亿']) assert.ok(scan.anchors.includes(anchor), anchor)
  assert.equal(MIN_ANCHOR_CLASSES, 2)

  // 只命中一类（仅会议）不算锚点：纯行业消息不得被误升 L1
  const single = scanPolicyAnchors({ title: '中央经济工作会议召开', content: '' })
  assert.equal(single.classes.length, 1)
  assert.equal(single.hasAnchor, false)
  assert.deepEqual(single.anchors, [])
})

test('回归用例：5 条断言与 route_note 全部通过', () => {
  const result = routeMessage(REGRESSION_CASE)
  for (const check of checkCase(result)) assert.ok(check.pass, `${check.name} → ${check.detail}`)
  assert.equal(result.primary_type, 'L1_产业政策')
  assert.ok(result.secondary_types.includes('L2_行业主题'))
  assert.ok(result.secondary_types.includes('L4_研报推荐'))
  assert.equal(result.transmission_chain, '政策→电网投资→特高压/配网→个股')
  assert.ok(result.route_note.includes('主类型锁定 L1_产业政策'))
})

test('无政策锚点的纯行业消息仍归 L2，不误升 L1', () => {
  const result = routeMessage({ title: '持续推荐特高压方向', content: '配网改造需求释放，看好相关设备环节。' })
  assert.deepEqual(result.policy_anchor, [])
  assert.equal(result.policy_weight, 0)
  assert.equal(result.primary_type, 'L2_行业主题')
  assert.ok(!result.secondary_types.includes('L1_产业政策'))
  assert.match(result.route_note, /未命中政策锚点/)
})

test('硬规则：模型给出主题主类型时，锚点非空即改写为 L1 且主题降为次类型', () => {
  const result = enforceRoute(
    {
      primary_type: 'L2_行业主题',
      secondary_types: [],
      policy_anchor: ['中央经济工作会议', '六张网'],
      theme: '电网',
      transmission_chain: '政策→电网投资→特高压/配网→个股',
      confidence: 0.85,
      route_note: '命中电网关键词',
    },
    { anchorScan: scanPolicyAnchors(REGRESSION_CASE), theme: scanTheme(REGRESSION_CASE), recommendation: scanRecommendation(REGRESSION_CASE) },
    REGRESSION_CASE,
  )
  assert.equal(result.primary_type, 'L1_产业政策')
  assert.ok(result.secondary_types.includes('L2_行业主题'))
  assert.ok(result.secondary_types.includes('L4_研报推荐'))
  assert.ok(!result.secondary_types.includes(result.primary_type))
  assert.match(result.route_note, /模型原主类型 L2_行业主题 已被层级规则改写/)
  // 主类型被改写 → 置信度降级，低置信度进复核
  assert.equal(result.confidence, 0.65)
  assert.equal(result.needs_review, true)
  assert.equal(result.persistable, false)
  assert.match(result.review_reason, /人工复核/)
})

test('置信度低于阈值只进人工复核队列，不直接入库', () => {
  const low = enforceRoute({ primary_type: 'L1_产业政策', policy_anchor: ['中央经济工作会议'], confidence: 0.5 }, {}, REGRESSION_CASE)
  assert.equal(low.needs_review, true)
  assert.equal(low.persistable, false)
  const high = enforceRoute({ primary_type: 'L1_产业政策', policy_anchor: ['中央经济工作会议'], confidence: 0.9 }, {}, REGRESSION_CASE)
  assert.equal(high.needs_review, false)
  assert.equal(high.persistable, true)
  assert.equal(REVIEW_THRESHOLD, 0.7)
})

test('非法标签被丢弃，不会成为主类型', () => {
  const result = enforceRoute({ primary_type: '电网主题观点', secondary_types: ['随便编的'], confidence: 0.9 }, {}, { title: '持续推荐特高压方向', content: '' })
  assert.ok(ROUTE_LABELS.includes(result.primary_type))
  assert.ok(!result.secondary_types.includes('随便编的'))
  assert.match(result.route_note, /丢弃非法标签/)
})

test('主题词表再大也不覆盖政策层（判定靠顺序与层级，不靠堆关键词）', () => {
  const lexicon = ['电网', '特高压', '配网', '电力设备', '主网', '变压器', '电线电缆', '智能电表', '电源设备', '电网投资']
  const result = routeMessage(REGRESSION_CASE, { themeLexicon: lexicon })
  assert.equal(result.primary_type, 'L1_产业政策')
  assert.ok(result.secondary_types.includes('L2_行业主题'))
  assert.ok(result.policy_anchor.length >= 4)
})

test('传导链缺投资与环节节点时用主题补位，终点固定为个股', () => {
  const chain = buildTransmissionChain(
    { hasAnchor: false },
    { terms: ['固态电池方向'] },
    { companies: [] },
    '持续推荐固态电池方向',
  )
  assert.equal(chain, '消息→固态电池方向→个股')
})

test('LLM 路径：prompt 先判 L1 政策锚点，模型输出仍受层级硬规则约束', async () => {
  const originalFetch = globalThis.fetch
  let prompt = ''
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    prompt = body.messages.map((m) => m.content).join('\n')
    return reply({
      primary_type: '电网主题观点',
      secondary_types: [],
      policy_anchor: [],
      theme: '电网',
      transmission_chain: '政策→电网投资→特高压/配网→个股',
      confidence: 0.95,
      route_note: '关键词命中电网',
      message_type: '政策',
      message_type_reason: '部委规划',
      message_type_confidence: 0.8,
    })
  }
  try {
    const { route: result, messageType } = await routeAndClassify(REGRESSION_CASE, unitEnv(), {})
    assert.equal(result.source, 'llm')
    assert.match(prompt, /先判断是否存在L1政策锚点（会议\/规划\/专有提法\/量级信号），存在则主类型为政策，主题和标的只能作为次类型和传导链。/)
    assert.match(prompt, /规则扫描到的锚点候选/)
    // 同一次调用同时给出消息类型，不再单独发一次请求
    assert.equal(messageType.type, '政策')
    assert.equal(messageType.source, 'llm')
    // 模型漏报 policy_anchor 时由规则扫描兜底，主类型被改写
    assert.equal(result.primary_type, 'L1_产业政策')
    for (const anchor of ['中央经济工作会议', '六张网', '十五五', '4万亿']) assert.ok(result.policy_anchor.includes(anchor), anchor)
    assert.ok(result.secondary_types.includes('L2_行业主题'))
    assert.equal(result.transmission_chain, '政策→电网投资→特高压/配网→个股')
    assert.equal(result.needs_review, true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('LLM 失败时回落规则路径，不抛错', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('network down') }
  try {
    const { route: result, messageType } = await routeAndClassify(REGRESSION_CASE, unitEnv(), {})
    assert.equal(result.source, 'rules-fallback')
    assert.equal(result.primary_type, 'L1_产业政策')
    assert.equal(messageType.type, '其他')
    assert.equal(messageType.source, 'fallback')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('路由提示词覆盖必检字段与层级优先级，并带上八类消息类型', () => {
  const text = buildTriageMessages(REGRESSION_CASE, scanPolicyAnchors(REGRESSION_CASE)).map((m) => m.content).join('\n')
  for (const field of ['policy_anchor', 'theme', 'recommendation', 'transmission_chain', 'policy_weight', 'route_note', 'primary_type', 'secondary_types', 'message_type']) {
    assert.ok(text.includes(field), field)
  }
  for (const type of MESSAGE_TYPES) assert.ok(text.includes(type), type)
  assert.match(text, /L1 政策 > L2 行业 > L3 公司 > L4 观点/)
  assert.match(text, /policy_anchor 是必检字段/)
})

test('流水线第 0 步一次调用同时产出路由与消息类型', async () => {
  const originalFetch = globalThis.fetch
  const originalLog = console.log
  const logs = []
  console.log = (...args) => logs.push(args.join(' '))
  const macroReplies = {
    '第一步：说事实': { subType: '产业监管', summary: '六张网', magnitude: '4万亿', sources: [] },
    '第二步：说预期差': { consensus: '预期', actual: '实际', score: 20 },
    '第三步：说传导链': { mostDirect: '流动性链', score: 12 },
    '第四步：说资产映射': { equityStyle: '成长', score: 12 },
    '第五步：说定价与拥挤': { position: '中位', score: 9 },
    '第六步：说可持续性': { dataVerification: '社融', score: 9 },
    '第七步：说结论和动作': { action: '观察', stopLoss: '跌破前低', spoken: '结论', confidence: 0.6 },
  }
  let triageCalls = 0
  globalThis.fetch = async (_url, init) => {
    const user = JSON.parse(init.body).messages.find((m) => m.role === 'user').content
    if (user.includes('规则扫描到的锚点候选') || user.includes('规则扫描未发现锚点候选')) {
      triageCalls++
      return reply({
        primary_type: 'L1_产业政策',
        secondary_types: [],
        policy_anchor: [],
        theme: '电网',
        transmission_chain: '政策→电网投资→特高压/配网→个股',
        confidence: 0.9,
        route_note: '命中政策锚点',
        message_type: '宏观策略',
        message_type_reason: '政策',
        message_type_confidence: 0.9,
      })
    }
    const marker = Object.keys(macroReplies).find((k) => user.includes(k))
    assert.ok(marker, '未识别的步骤指令')
    return reply(macroReplies[marker])
  }
  try {
    const events = []
    const data = await runPipeline(
      REGRESSION_CASE,
      unitEnv(),
      null,
      undefined,
      (type, payload) => events.push({ type, key: payload && payload.key }),
      { sessionId: 'route-e2e' },
    )
    // 路由与类型识别合并成一次调用，不再各发一次
    assert.equal(triageCalls, 1)
    assert.ok(events.some((e) => e.type === 'step' && e.key === 'route'))
    assert.ok(!events.some((e) => e.type === 'step' && e.key === 'msgtype'))
    assert.equal(data.messageType.type, '宏观策略')
    assert.equal(data.route.primary_type, 'L1_产业政策')
    assert.ok(data.route.secondary_types.includes('L2_行业主题'))
    assert.ok(data.route.secondary_types.includes('L4_研报推荐'))
    for (const anchor of ['中央经济工作会议', '六张网', '十五五', '4万亿']) assert.ok(data.route.policy_anchor.includes(anchor), anchor)
    assert.ok(logs.some((line) => line.startsWith('[route] ') && line.includes(data.route.route_note)))
  } finally {
    globalThis.fetch = originalFetch
    console.log = originalLog
  }
})

test('低置信度路由不落判定结果：缓存只留复核标记与锚点原文', () => {
  const route = routeMessage({ title: '某公司交流纪要', content: '管理层介绍经营情况' })
  assert.equal(route.needs_review, true)
  const cached = cachePayload({ schemaVersion: 2, route })
  assert.equal(cached.route.pending_review, true)
  assert.equal(cached.route.primary_type, undefined)
  assert.deepEqual(cached.route.secondary_types, undefined)
  assert.ok(cached.route.review_reason.includes('人工复核'))
  assert.deepEqual(cached.route.policy_anchor, route.policy_anchor)

  const ok = routeMessage(REGRESSION_CASE)
  assert.equal(ok.needs_review, false)
  assert.equal(cachePayload({ route: ok }).route, ok)
})
