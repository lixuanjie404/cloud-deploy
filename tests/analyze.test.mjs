import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { activeTools, executeTool, searchCapability } from '../workers/analyze/tools.mjs'
import { chatWithTools, normalizeProviders } from '../workers/analyze/llm.mjs'
import { parseChain } from '../workers/analyze/providers.mjs'
import { createAnalysisTrace } from '../workers/analyze/trace.mjs'
import { evaluateAnalysisResult, validateAnalysisResult } from '../workers/analyze/quality.mjs'
import { classifyEvent, buildMessages, withToolGuidance } from '../workers/analyze/templates.mjs'
import { resetLedger, estimateTokens } from '../workers/analyze/ratelimit.mjs'
import { resolveCoreTargets } from '../workers/analyze/resolve.mjs'
import { renderCard } from '../workers/analyze/card.mjs'
import { reusableSubmission, createAnalysisProgress, applyProgressEvent, finishAnalysisProgress, REASONING_LIMITS, analysisTaskTimeoutMs, taskMaxRetries, retryDelaySeconds, isRetryableTaskError, appendTaskRetry } from '../workers/analyze/queue.mjs'
import { ensureTimeBudget } from '../workers/analyze/budget.mjs'

const fixture = JSON.parse(await readFile(new URL('./fixtures/analysis-baseline.json', import.meta.url), 'utf8'))

function sampleResult(overrides = {}) {
  return {
    schemaVersion: 2,
    event: { type: '政策', summary: '测试事件', entities: ['测试'] },
    theme: '半导体国产替代',
    conclusion: '出口管制升级利好国产替代链',
    logicLayer: { narrative: '管制升级推动国产替代[H]', capital: '资金低位吸筹[T]' },
    logicEssence: '本质是供应链安全',
    investmentOrder: { demand: '刚性替代需求', transmission: '先设备后材料', selection: '掌握核心技术的龙头' },
    coreTargets: [{
      name: '中芯国际',
      code: '688981',
      title: '晶圆代工龙头',
      board: '半导体',
      coreLogic: ['先进制程受益'],
      mainBusiness: '晶圆代工',
      direction: '利好',
      horizonDays: 5,
      invalidIf: '若出口管制豁免范围扩大或客户转单未落地，则该判断证伪。',
      eventLinkage: {
        relationType: '产业链传导',
        relation: '事件提升国产晶圆制造需求，公司作为代工环节承接产能。',
        catalyst: '若客户转单落地，代工产能利用率与收入预期改善。',
        strength: '中',
        evidence: '公开报道描述国产替代趋势。[W1]',
      },
    }],
    boards: [
      { board: '半导体', direction: '利好', logic: '国产替代[H]' },
      { board: '国产替代', direction: '利好', logic: '需求增加[T]' },
      { board: '人工智能', direction: '利好', logic: '国产算力需求' },
    ],
    dynamicAssessment: { stage: '待发酵', verification: '主力净流入', risks: ['政策放松'], verdict: '关注资金确认' },
    mentionedStocks: [{ name: '中芯国际', code: '688981', raw: '中芯国际' }],
    sentiment: null,
    confidence: 0.7,
    sourceLegend: [{ ref: 'H', label: '人气榜' }, { ref: 'T', label: '题材热度' }, { ref: 'W1', label: '公开报道' }],
    ...overrides,
  }
}

test('固定事件基线的关键词分类与标注一致', () => {
  for (const item of fixture.cases) {
    assert.equal(classifyEvent(item.event.title || item.event.content).type, item.expected.type, item.id)
  }
})

test('核心标的提示词包含事件来源与联网关联要求', () => {
  const event = { title: '某公司获得订单', content: '消息全文', source: '新华社', url: 'https://example.test/news/1' }
  const messages = buildMessages(event, ['半导体'], classifyEvent(event.title), null)
  const text = messages.map((m) => m.content).join('\n')
  assert.match(text, /eventLinkage/)
  assert.match(text, /direction/)
  assert.match(text, /horizonDays/)
  assert.match(text, /invalidIf/)
  assert.match(text, /search_web/)
  assert.match(text, /新华社/)
  assert.match(text, /https:\/\/example\.test\/news\/1/)
})

test('核心标的核验保留事件关联与消息催化', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.includes('searchapi.eastmoney.com')) {
      return Response.json({ QuotationCodeTable: { Data: [{ Code: '688981', Name: '中芯国际', SecurityTypeName: '科创板' }] } })
    }
    if (target.includes('datacenter.eastmoney.com')) {
      return Response.json({ result: { data: [{ ORG_PROFILE: '晶圆代工' }] } })
    }
    throw new Error('unexpected fetch ' + target)
  }
  try {
    const targets = await resolveCoreTargets(sampleResult().coreTargets)
    assert.equal(targets[0].code, '688981')
    assert.equal(targets[0].eventLinkage.relationType, '产业链传导')
    assert.match(targets[0].eventLinkage.catalyst, /产能利用率/)
    assert.equal(targets[0].direction, '利好')
    assert.equal(targets[0].horizonDays, 5)
    assert.match(targets[0].invalidIf, /豁免/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('文本卡片展示核心标的的事件关联与消息催化', () => {
  const result = sampleResult()
  const card = renderCard({ event: { title: '测试事件' }, result, candidates: [], sourceLegend: [], date: '2026-12-03' })
  assert.match(card, /事件关联（产业链传导·中）/)
  assert.match(card, /消息催化：若客户转单落地/)
  assert.match(card, /方向预判：利好（5日窗口）/)
})

test('核心标的缺少事件关联时结构校验失败', () => {
  const result = sampleResult()
  delete result.coreTargets[0].eventLinkage
  const check = validateAnalysisResult(result)
  assert.equal(check.valid, false)
  assert.ok(check.errors.some((message) => message.includes('eventLinkage')))
})

test('核心标的缺少方向预判时结构校验失败', () => {
  const result = sampleResult()
  delete result.coreTargets[0].direction
  delete result.coreTargets[0].horizonDays
  delete result.coreTargets[0].invalidIf
  const check = validateAnalysisResult(result)
  assert.equal(check.valid, false)
  assert.ok(check.errors.some((message) => message.includes('coreTargets.direction')))
  assert.ok(check.errors.some((message) => message.includes('coreTargets.horizonDays')))
  assert.ok(check.errors.some((message) => message.includes('coreTargets.invalidIf')))
})

test('核心标的缺失方向预判时归一化为中性 5 日窗口', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.includes('searchapi.eastmoney.com')) {
      return Response.json({ QuotationCodeTable: { Data: [{ Code: '688981', Name: '中芯国际', SecurityTypeName: '科创板' }] } })
    }
    if (target.includes('datacenter.eastmoney.com')) {
      return Response.json({ result: { data: [{ ORG_PROFILE: '晶圆代工' }] } })
    }
    throw new Error('unexpected fetch ' + target)
  }
  try {
    const raw = sampleResult().coreTargets.map((t) => ({ ...t, direction: undefined, horizonDays: undefined, invalidIf: undefined }))
    const targets = await resolveCoreTargets(raw)
    assert.equal(targets[0].direction, '中性')
    assert.equal(targets[0].horizonDays, 5)
    assert.equal(targets[0].invalidIf, '')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('质量指标能识别错误分类、遗漏标的和伪造来源', () => {
  const bad = sampleResult({
    event: { type: '产业进度' },
    mentionedStocks: [],
    sourceLegend: [],
  })
  const report = evaluateAnalysisResult(fixture.cases[0], bad)
  assert.equal(report.metrics.schemaValid, 1)
  assert.equal(report.metrics.classificationAccuracy, 0)
  assert.equal(report.metrics.mentionedF1, 0)
  assert.equal(report.metrics.citationValidity, 0)
  assert.deepEqual(report.invalidRefs.sort(), ['H', 'T', 'W1'])
})

test('正确样本通过结构校验并获得高质量分数', () => {
  const item = fixture.cases[0]
  const result = sampleResult()
  assert.deepEqual(validateAnalysisResult(result), { valid: true, errors: [] })
  const report = evaluateAnalysisResult(item, result)
  assert.equal(report.score, 1)
})

test('无方向标注的用例不虚增方向分，畸形结果评估不报错', () => {
  const item = fixture.cases[4]
  const report = evaluateAnalysisResult(item, sampleResult({ event: { type: '未分类' }, mentionedStocks: [] }))
  assert.equal(report.metrics.directionAccuracy, null)
  assert.equal(Number.isFinite(report.score), true)
  assert.equal(validateAnalysisResult(null).valid, false)
  assert.equal(evaluateAnalysisResult(item, null).metrics.schemaValid, 0)
  const missingBoard = evaluateAnalysisResult(fixture.cases[1], sampleResult({ event: { type: '产业进度' }, mentionedStocks: [{ code: '600309' }] }))
  assert.equal(missingBoard.metrics.directionAccuracy, 0)
})

test('知乎直答不再注册为 LLM 通道', () => {
  assert.deepEqual(parseChain('groq,zhida,openrouter'), ['groq', 'openrouter'])
  const providers = normalizeProviders({
    LLM_CHAIN: 'groq,zhida',
    LLM_GROQ_BASE: 'https://unit.test/v1',
    LLM_GROQ_KEY_ENV: 'TEST_KEY',
    LLM_GROQ_MODELS: 'test-model',
    TEST_KEY: 'test-key',
  })
  assert.deepEqual(providers.map((provider) => provider.base), ['https://unit.test/v1'])
})

test('阶段专用链优先于全局链：路由与类型识别可单独指定通道', () => {
  const env = {
    LLM_CHAIN: 'openrouter',
    LLM_CHAIN_ROUTE: 'groq',
    LLM_GROQ_BASE: 'https://groq.unit.test/v1',
    LLM_GROQ_KEY_ENV: 'TEST_KEY',
    LLM_GROQ_MODELS: 'openai/gpt-oss-120b',
    LLM_OPENROUTER_BASE: 'https://openrouter.unit.test/v1',
    LLM_OPENROUTER_KEY_ENV: 'TEST_KEY',
    LLM_OPENROUTER_MODELS: 'openrouter/free',
    TEST_KEY: 'test-key',
  }
  assert.deepEqual(normalizeProviders(env, null, 'route').map((p) => p.base), ['https://groq.unit.test/v1'])
  assert.deepEqual(normalizeProviders(env, null, 'main-analysis').map((p) => p.base), ['https://openrouter.unit.test/v1'])
  assert.deepEqual(normalizeProviders(env).map((p) => p.base), ['https://openrouter.unit.test/v1'])
})

test('搜索工具仅在适配器真实可用时暴露', () => {
  assert.equal(searchCapability({ SEARCH_PROVIDER: 'none' }).ready, false)
  assert.equal(searchCapability({ SEARCH_PROVIDER: 'tavily' }).ready, false)
  assert.equal(searchCapability({ SEARCH_PROVIDER: 'tavily', SEARCH_API_KEY: 'key' }).ready, false)
  assert.equal(searchCapability({ SEARCH_PROVIDER: 'zhihu' }).ready, false)
  assert.equal(searchCapability({ SEARCH_PROVIDER: 'zhihu', ZHIHU_ACCESS_SECRET: 'key' }).ready, true)
  assert.equal(searchCapability({ SEARCH_PROVIDER: 'zhihu', SEARCH_API_KEY: 'key' }).ready, true)
  assert.equal(activeTools({ SEARCH_PROVIDER: 'tavily', SEARCH_API_KEY: 'key' }).some((t) => t.function.name === 'search_web'), false)
  assert.equal(activeTools({ SEARCH_PROVIDER: 'zhihu', ZHIHU_ACCESS_SECRET: 'key' }).some((t) => t.function.name === 'search_web'), true)
  assert.equal(activeTools({}).some((t) => t.function.name === 'search_web'), false)
})

test('未实现的搜索适配器返回明确错误', async () => {
  const out = await executeTool('search_web', JSON.stringify({ query: '测试' }), { SEARCH_PROVIDER: 'tavily', SEARCH_API_KEY: 'key' })
  assert.match(out.error, /尚未实现/)
})

test('知乎全网搜索工具完成鉴权、时间窗过滤、结果归一化与缓存', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (input, init) => {
    calls++
    const url = new URL(String(input))
    assert.equal(url.origin + url.pathname, 'https://developer.zhihu.com/api/v1/content/global_search')
    assert.equal(url.searchParams.get('Query'), 'RAG 评测')
    assert.equal(url.searchParams.get('Count'), '5')
    assert.match(url.searchParams.get('Filter'), /^publish_time>=\d+$/)
    assert.equal(url.searchParams.get('SearchDB'), 'all')
    assert.equal(url.searchParams.get('SortBy'), null)
    assert.equal(init.headers.Authorization, 'Bearer zhihu-secret')
    assert.match(init.headers['X-Request-Timestamp'], /^\d+$/)
    assert.equal(init.headers['Content-Type'], 'application/json')
    return Response.json({
      Code: 0,
      Message: 'success',
      Data: {
        HasMore: false,
        Items: [{
          Title: 'RAG 评测方法综述',
          ContentType: 'Answer',
          ContentID: '123',
          ContentText: '本文介绍<em>主流 RAG</em>评测框架。',
          Url: 'https://www.zhihu.com/answer/123',
          CommentCount: 15,
          VoteUpCount: 128,
          AuthorName: '张三',
          EditTime: 1710000000,
          AuthorityLevel: '3',
        }],
      },
    })
  }
  try {
    const env = { SEARCH_PROVIDER: 'zhihu', ZHIHU_ACCESS_SECRET: 'zhihu-secret' }
    const args = JSON.stringify({ query: 'RAG 评测', freshness: '7d', limit: 5 })
    const out = await executeTool('search_web', args, env)
    assert.equal(out.ref, 'W')
    assert.equal(out.label, '知乎·全网搜索')
    assert.equal(out.items[0].ref, 'W1')
    assert.equal(out.items[0].title, 'RAG 评测方法综述')
    assert.equal(out.items[0].source, '知乎全网')
    assert.equal(out.items[0].snippet, '本文介绍主流 RAG评测框架。')
    assert.equal(out.items[0].date, '2024-03-09')
    assert.equal(out.items[0].authority, '3')
    assert.equal(out.hasMore, false)
    assert.equal(JSON.stringify(out).includes('zhihu-secret'), false)
    const cached = await executeTool('search_web', args, env)
    assert.deepEqual(cached, out)
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('知乎全网搜索 API 业务错误返回给模型且不缓存', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return Response.json({ Code: 10001, Message: 'Query 不能为空' })
  }
  try {
    const out = await executeTool('search_web', JSON.stringify({ query: '错误测试' }), {
      SEARCH_PROVIDER: 'zhihu',
      SEARCH_API_KEY: 'override-secret',
    })
    assert.match(out.error, /10001.*Query 不能为空/)
    await executeTool('search_web', JSON.stringify({ query: '错误测试' }), {
      SEARCH_PROVIDER: 'zhihu',
      SEARCH_API_KEY: 'override-secret',
    })
    assert.equal(calls, 2)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Trace 记录工具循环、用量与错误且不泄露密钥', async () => {
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    if (requests.length === 1) {
      return new Response(JSON.stringify({
        model: 'test-model',
        choices: [{ finish_reason: 'tool_calls', message: { content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'echo', arguments: '{"text":"hello"}' } }] } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({
      model: 'test-model',
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ boards: [] }) } }],
      usage: { prompt_tokens: 20, completion_tokens: 8 },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const trace = createAnalysisTrace('event-1')
    const toolObservations = []
    const env = {
      LLM_CHAIN: 'groq',
      LLM_GROQ_BASE: 'https://unit.test/v1',
      LLM_GROQ_KEY_ENV: 'TEST_KEY',
      LLM_GROQ_MODELS: 'test-model',
      TEST_KEY: 'super-secret-value',
      LLM_TIMEOUT: '1000',
    }
    const tools = [{ type: 'function', function: { name: 'echo', parameters: { type: 'object' } } }]
    const out = await chatWithTools([{ role: 'user', content: 'test' }], env, {
      tools,
      maxRounds: 2,
      isValid: (value) => Array.isArray(value.boards),
      onTool: (name, result) => toolObservations.push({ name, result }),
      onEvent: (type, payload) => {
        if (type === 'trace_llm') trace.llm(payload)
      },
      traceMeta: { stage: 'test' },
    })
    assert.equal(out.toolRounds, 1)
    assert.equal(toolObservations.length, 1)
    const done = trace.finish()
    assert.equal(done.totals.llmCalls, 2)
    assert.equal(done.totals.promptTokens, 30)
    assert.equal(done.totals.completionTokens, 13)
    assert.equal(done.llmCalls[0].endpoint, 'https://unit.test/v1')
    assert.equal(done.llmCalls[0].round, 0)
    assert.equal(done.llmCalls[1].round, 1)
    assert.equal(JSON.stringify(done).includes('super-secret-value'), false)
    assert.equal(requests[1].messages.at(-1).role, 'tool')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('任务总超时可配置，0 表示关闭且有安全上下限', () => {
  assert.equal(analysisTaskTimeoutMs({}), 0)
  assert.equal(analysisTaskTimeoutMs({ ANALYSIS_TASK_TIMEOUT: '0' }), 0)
  assert.equal(analysisTaskTimeoutMs({ ANALYSIS_TASK_TIMEOUT: '720000' }), 720000)
  assert.equal(analysisTaskTimeoutMs({ ANALYSIS_TASK_TIMEOUT: '1000' }), 180000)
  assert.equal(analysisTaskTimeoutMs({ ANALYSIS_TASK_TIMEOUT: '9999999' }), 1800000)
  assert.equal(ensureTimeBudget(0), Infinity)
  assert.throws(() => ensureTimeBudget(Date.now() - 1), { code: 'TASK_DEADLINE' })
  assert.equal(ensureTimeBudget(undefined), Infinity)
})

test('LLM 请求超时后不在同一通道原地重试，并保存脱敏可复现报文', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  const events = []
  globalThis.fetch = async (_url, init) => {
    calls++
    return new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
    })
  }
  try {
    const env = {
      LLM_CHAIN: 'groq',
      LLM_GROQ_BASE: 'https://unit.test/v1',
      LLM_GROQ_KEY_ENV: 'TEST_KEY',
      LLM_GROQ_MODELS: 'test-model',
      TEST_KEY: 'super-secret-value',
      LLM_TIMEOUT: '20',
    }
    await assert.rejects(
      chatWithTools([{ role: 'user', content: 'test' }], env, {
        isValid: (value) => Array.isArray(value.boards),
        onEvent: (type, payload) => { if (type === 'llm_failure_request') events.push(payload) },
        traceMeta: { stage: 'main-analysis' },
      }),
      { code: 'LLM_TIMEOUT' },
    )
    assert.equal(calls, 1)
    assert.equal(events.length, 1)
    const failure = events[0]
    assert.equal(failure.request.method, 'POST')
    assert.equal(failure.request.url, 'https://unit.test/v1/chat/completions')
    assert.equal(failure.request.headers.Authorization, 'Bearer <REDACTED>')
    assert.equal(JSON.parse(failure.request.body).messages[0].content, 'test')
    assert.equal(JSON.stringify(failure).includes('super-secret-value'), false)
    const progress = createAnalysisProgress()
    assert.equal(applyProgressEvent(progress, 'llm_failure_request', failure), true)
    assert.equal(progress.llmFailures.length, 1)
    for (let i = 0; i < 4; i++) applyProgressEvent(progress, 'llm_failure_request', { ...failure, attempt: i + 2 })
    assert.equal(progress.llmFailures.length, 3)
    assert.equal(progress.llmFailures.at(-1).attempt, 5)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('共享 deadline 用尽后不会继续调用后续通道', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (_url, init) => {
    calls++
    return new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
    })
  }
  try {
    const env = {
      LLM_CHAIN: 'groq,openrouter',
      LLM_GROQ_BASE: 'https://unit.test/v1',
      LLM_GROQ_KEY_ENV: 'TEST_KEY',
      LLM_GROQ_MODELS: 'test-model',
      LLM_OPENROUTER_BASE: 'https://unit.test/v1',
      LLM_OPENROUTER_KEY_ENV: 'TEST_KEY',
      LLM_OPENROUTER_MODELS: 'test-model',
      TEST_KEY: 'test-key',
      LLM_TIMEOUT: '1000',
    }
    await assert.rejects(
      chatWithTools([{ role: 'user', content: 'test' }], env, {
        isValid: (value) => Array.isArray(value.boards),
        deadline: Date.now() + 30,
      }),
      { code: 'TASK_DEADLINE' },
    )
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('重复提交优先复用缓存、进行中任务和最近成功结果', () => {
  const cache = { payload: { confidence: 0.8 }, cachedAt: '2026-12-02 10:00:00' }
  const activeTask = { id: 'task-running', status: 'running' }
  const doneTask = { result: { confidence: 0.6 }, cachedAt: '2026-12-01 10:00:00' }
  assert.deepEqual(reusableSubmission(false, cache, activeTask, doneTask), {
    kind: 'cache', result: cache.payload, cachedAt: cache.cachedAt,
  })
  assert.deepEqual(reusableSubmission(false, null, activeTask, doneTask), { kind: 'active', task: activeTask })
  assert.deepEqual(reusableSubmission(false, null, null, doneTask), {
    kind: 'done', result: doneTask.result, cachedAt: doneTask.cachedAt,
  })
  assert.equal(reusableSubmission(false, null, null, null), null)
  assert.equal(reusableSubmission(true, cache, activeTask, doneTask), null)
})

test('Trace 工具参数与结果只保留脱敏摘要', () => {
  const trace = createAnalysisTrace('event-2')
  trace.tool('search_web', JSON.stringify({ query: '某事件', apiKey: 'secret-value-123456' }), {
    ref: 'W1', items: [{ title: '新闻' }], content: 'x'.repeat(5000),
  }, 12)
  const done = trace.finish()
  assert.equal(done.tools[0].refs[0], 'W1')
  assert.equal(done.tools[0].itemCount, 1)
  assert.equal(JSON.stringify(done).includes('secret-value-123456'), false)
  assert.equal(JSON.stringify(done).includes('x'.repeat(1000)), false)
})

test('思考过程按阶段和尝试分组，失败尝试不覆盖成功过程', () => {
  const progress = createAnalysisProgress()
  const thinking = (stage, attempt, round, delta) => applyProgressEvent(progress, 'thinking', {
    delta,
    meta: { stage, channelIndex: 1, attempt, round, model: 'test-model' },
  })
  thinking('main-analysis', 1, 0, '第一次尝试')
  applyProgressEvent(progress, 'trace_llm', { status: 'error', stage: 'main-analysis', channelIndex: 1, attempt: 1, round: 0 })
  thinking('main-analysis', 2, 0, '第二次尝试')
  thinking('main-analysis', 2, 1, '继续推演')
  thinking('stock-disambiguation', 1, 0, '消歧思考')

  assert.equal(progress.reasoningSegments.length, 4)
  assert.equal(progress.reasoningSegments[0].status, 'failed')
  assert.equal(progress.reasoningSegments[1].status, 'running')
  assert.equal(progress.reasoningSegments[2].status, 'running')
  assert.equal(progress.reasoningSegments[3].stage, 'stock-disambiguation')
  assert.equal(progress.thinking, '消歧思考')
  finishAnalysisProgress(progress, 'done')
  assert.equal(progress.reasoningSegments[1].status, 'done')
  assert.equal(progress.reasoningSegments[3].status, 'done')
})

test('思考过程按单段和总长度上限截断，并优先保留当前段', () => {
  const progress = createAnalysisProgress()
  applyProgressEvent(progress, 'thinking', {
    delta: '甲'.repeat(REASONING_LIMITS.segmentChars + 100),
    meta: { stage: 'main-analysis', channelIndex: 1, attempt: 1, round: 0, model: 'test-model' },
  })
  assert.equal(progress.reasoningSegments[0].text.length, REASONING_LIMITS.segmentChars)
  assert.equal(progress.reasoningSegments[0].truncated, true)
  assert.equal(progress.reasoningSegments[0].text.startsWith('甲'), true)

  for (let round = 1; round <= 10; round++) {
    applyProgressEvent(progress, 'thinking', {
      delta: String(round).repeat(REASONING_LIMITS.segmentChars),
      meta: { stage: 'main-analysis', channelIndex: 1, attempt: 1, round, model: 'test-model' },
    })
  }
  const total = progress.reasoningSegments.reduce((sum, segment) => sum + segment.text.length, 0)
  assert.equal(total <= REASONING_LIMITS.totalChars, true)
  assert.equal(progress.reasoningSegments.length <= REASONING_LIMITS.segments, true)
  assert.equal(progress.reasoningSegments.at(-1).round, 10)
})

test('非流式请求携带固定温度、分阶段输出额度与 GPT-OSS 推理参数及内置工具', async () => {
  const originalFetch = globalThis.fetch
  const events = []
  const requests = []
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    return new Response([
      'data: {"model":"test-model","choices":[{"delta":{"reasoning":"思考一"}}]}',
      'data: {"model":"test-model","choices":[{"delta":{"reasoning_content":"思考二"}}]}',
      'data: {"model":"test-model","choices":[{"delta":{"content":"{\\"boards\\":[]}"},"finish_reason":"stop"}]}',
      'data: [DONE]',
    ].join('\n\n'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    const env = {
      LLM_CHAIN: 'groq',
      LLM_GROQ_BASE: 'https://unit.test/v1',
      LLM_GROQ_KEY_ENV: 'TEST_KEY',
      LLM_GROQ_MODELS: 'test-model',
      TEST_KEY: 'test-key',
      LLM_TIMEOUT: '1000',
    }
    const tools = [{ type: 'function', function: { name: 'get_hot_stocks', parameters: { type: 'object' } } }]
    await chatWithTools([{ role: 'user', content: 'test' }], env, {
      tools,
      isValid: (value) => Array.isArray(value.boards),
      onEvent: (type, payload) => { if (type === 'thinking') events.push(payload) },
      traceMeta: { stage: 'main-analysis' },
    })
    assert.equal(events.length, 2)
    assert.deepEqual(events[1].meta, { stage: 'main-analysis', channelIndex: 1, attempt: 1, round: 0, model: 'test-model' })
    assert.equal(events[1].text, '思考一思考二')
    assert.equal(requests[0].stream, false)
    assert.equal(requests[0].temperature, 0.6)
    assert.equal(requests[0].max_completion_tokens, 20000)
    assert.equal(requests[0].reasoning_effort, 'medium')
    assert.equal(requests[0].reasoning_format, undefined)
    assert.equal(requests[0].include_reasoning, true)
    assert.equal(requests[0].tools.some((tool) => tool.type === 'browser_search'), true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('OpenRouter 免费路由关闭推理，截断的 JSON 直接失败且不原地重试', async () => {
  const originalFetch = globalThis.fetch
  const requests = []
  const llmEvents = []
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    return Response.json({
      model: 'openrouter/free',
      choices: [{
        finish_reason: 'length',
        message: { content: JSON.stringify({ boards: [] }) },
      }],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 256,
        completion_tokens_details: { reasoning_tokens: 256 },
      },
    })
  }
  try {
    const env = {
      LLM_CHAIN: 'openrouter',
      LLM_OPENROUTER_BASE: 'https://unit.test/v1',
      LLM_OPENROUTER_KEY_ENV: 'TEST_KEY',
      LLM_OPENROUTER_MODELS: 'openrouter/free',
      TEST_KEY: 'test-key',
      LLM_TIMEOUT: '1000',
    }
    await assert.rejects(
      chatWithTools([{ role: 'user', content: 'test' }], env, {
        isValid: (value) => Array.isArray(value.boards),
        onEvent: (type, payload) => { if (type === 'trace_llm') llmEvents.push(payload) },
        traceMeta: { stage: 'main-analysis' },
      }),
      (err) => {
        assert.equal(err.code, 'LLM_OUTPUT_TRUNCATED')
        return true
      },
    )
    assert.equal(requests.length, 1)
    assert.equal(requests[0].reasoning.effort, 'none')
    assert.equal(llmEvents[0].finish, 'length')
    assert.equal(llmEvents[0].contentChars, JSON.stringify({ boards: [] }).length)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('推理 token 耗尽时错误包含 finish、正文和推理用量', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => Response.json({
    model: 'openrouter/free',
    choices: [{ finish_reason: 'length', message: { content: '' } }],
    usage: {
      prompt_tokens: 10,
      completion_tokens: 8192,
      completion_tokens_details: { reasoning_tokens: 8192 },
    },
  })
  try {
    const env = {
      LLM_CHAIN: 'openrouter',
      LLM_OPENROUTER_BASE: 'https://unit.test/v1',
      LLM_OPENROUTER_KEY_ENV: 'TEST_KEY',
      LLM_OPENROUTER_MODELS: 'openrouter/free',
      TEST_KEY: 'test-key',
      LLM_TIMEOUT: '1000',
    }
    await assert.rejects(
      chatWithTools([{ role: 'user', content: 'test' }], env, {
        isValid: (value) => Array.isArray(value.boards),
      }),
      (err) => {
        assert.equal(err.code, 'LLM_OUTPUT_TRUNCATED')
        assert.match(err.message, /finish=length/)
        assert.match(err.message, /contentChars=0/)
        assert.match(err.message, /completionTokens=8192/)
        assert.match(err.message, /reasoningTokens=8192/)
        return true
      },
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

function groqTestEnv(extra = {}) {
  return {
    LLM_CHAIN: 'groq',
    LLM_GROQ_BASE: 'https://api.groq.com/openai/v1',
    LLM_GROQ_KEY_ENV: 'TEST_KEY',
    LLM_GROQ_MODELS: 'test-model',
    TEST_KEY: 'test-key',
    LLM_TIMEOUT: '1000',
    ...extra,
  }
}
const boardsOk = (p) => Array.isArray(p.boards)

test('Groq 通道按 TPM 与 16384 收紧 max_completion_tokens', async () => {
  resetLedger()
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    return Response.json({
      model: 'test-model',
      choices: [{ finish_reason: 'stop', message: { content: '{"boards":[]}' } }],
      usage: { prompt_tokens: 100, completion_tokens: 10 },
    })
  }
  try {
    await chatWithTools([{ role: 'user', content: 'test' }], groqTestEnv(), {
      isValid: boardsOk, traceMeta: { stage: 'main-analysis' },
    })
    const promptTokens = estimateTokens(JSON.stringify([{ role: 'user', content: 'test' }]))
    const expected = Math.min(16384, Math.max(1024, 8000 - promptTokens))
    assert.equal(requests[0].max_completion_tokens, expected)
    assert.ok(requests[0].max_completion_tokens <= 16384)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Prompt 过大时 Groq 通道直接跳过，不发请求', async () => {
  resetLedger()
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"boards":[]}' } }] })
  }
  try {
    await assert.rejects(
      chatWithTools([{ role: 'user', content: 'x'.repeat(20000) }], groqTestEnv(), {
        isValid: boardsOk, traceMeta: { stage: 'main-analysis' },
      }),
      { code: 'LLM_BUDGET' },
    )
    assert.equal(calls, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

for (const status of [429, 413]) {
  test(`Groq ${status} 不原地重试，直接切到下一通道`, async () => {
    resetLedger()
    const originalFetch = globalThis.fetch
    const urls = []
    globalThis.fetch = async (url) => {
      urls.push(String(url))
      if (String(url).includes('api.groq.com')) {
        return new Response('Rate limit reached on tokens per minute (TPM). Please try again in 1s.', { status })
      }
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '{"boards":[]}' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      })
    }
    try {
      const env = groqTestEnv({
        LLM_CHAIN: 'groq,openrouter',
        LLM_OPENROUTER_BASE: 'https://unit.test/v1',
        LLM_OPENROUTER_KEY_ENV: 'TEST_KEY',
        LLM_OPENROUTER_MODELS: 'test-model',
      })
      const out = await chatWithTools([{ role: 'user', content: 'test' }], env, { isValid: boardsOk })
      assert.deepEqual(out.parsed, { boards: [] })
      assert.equal(urls.filter((u) => u.includes('api.groq.com')).length, 1)
      assert.equal(urls.length, 2)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
}

test('Groq 按天 429 后进入长冷却，后续请求被跳过', async () => {
  resetLedger()
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return new Response('Rate limit reached on requests per day (RPD)', {
      status: 429,
      headers: { 'x-ratelimit-reset-requests': '2h' },
    })
  }
  try {
    const env = groqTestEnv()
    await assert.rejects(
      chatWithTools([{ role: 'user', content: 'test' }], env, { isValid: boardsOk }),
      { code: 'LLM_RATE_LIMITED' },
    )
    await assert.rejects(
      chatWithTools([{ role: 'user', content: 'test' }], env, { isValid: boardsOk }),
      { code: 'LLM_RATE_LIMIT_SKIP' },
    )
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('max_completion_tokens 类 400 归为 BAD_REQUEST，不触发摘工具重试', async () => {
  resetLedger()
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return new Response('{"error":{"message":"max_completion_tokens must be <= 16384"}}', { status: 400 })
  }
  try {
    const tools = [{ type: 'function', function: { name: 'search_web', parameters: { type: 'object' } } }]
    await assert.rejects(
      chatWithTools([{ role: 'user', content: 'test' }], groqTestEnv(), { tools, isValid: boardsOk }),
      { code: 'LLM_BAD_REQUEST' },
    )
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('紧凑提示词更短，且板块名是完整列表的子集', () => {
  const event = { title: '某公司获得订单', content: '消息全文' + 'x'.repeat(5000), source: '新华社' }
  const boards = Array.from({ length: 500 }, (_, i) => '测试板块' + i)
  const classified = classifyEvent(event.title)
  const full = withToolGuidance(buildMessages(event, boards, classified, null), 2, [])
  const compact = withToolGuidance(buildMessages(event, boards, classified, null, { compact: true }), 2, [], { compact: true })
  const fullText = full.map((m) => m.content).join('\n')
  const compactText = compact.map((m) => m.content).join('\n')
  assert.ok(compactText.length < fullText.length * 0.7)
  const lines = compact[1].content.split('\n')
  const idx = lines.findIndex((l) => l.includes('可选板块列表'))
  const names = lines[idx + 1].split('、')
  assert.ok(names.length <= 120)
  assert.ok(names.every((n) => boards.includes(n)))
})

test('Qwen 以 Hermes XML 输出工具调用时仍能执行工具循环', async () => {
  resetLedger()
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    if (requests.length === 1) {
      return Response.json({
        model: 'test-model',
        choices: [{ finish_reason: 'stop', message: { content: '<tool_call>{"name":"search_web","arguments":{"query":"828新模式"}}</tool_call>' } }],
        usage: { prompt_tokens: 10, completion_tokens: 8 },
      })
    }
    return Response.json({
      model: 'test-model',
      choices: [{ finish_reason: 'stop', message: { content: '{"boards":[]}' } }],
      usage: { prompt_tokens: 20, completion_tokens: 6 },
    })
  }
  try {
    const env = groqTestEnv({ SEARCH_PROVIDER: 'none' })
    const tools = [{ type: 'function', function: { name: 'search_web', parameters: { type: 'object' } } }]
    const observed = []
    const out = await chatWithTools([{ role: 'user', content: 'test' }], env, {
      tools, isValid: boardsOk, onTool: (name) => observed.push(name),
    })
    assert.equal(out.toolRounds, 1)
    assert.deepEqual(observed, ['search_web'])
    assert.deepEqual(out.parsed, { boards: [] })
    assert.equal(requests[1].messages.at(-2).role, 'assistant')
    assert.equal(requests[1].messages.at(-2).tool_calls[0].function.name, 'search_web')
    assert.deepEqual(JSON.parse(requests[1].messages.at(-2).tool_calls[0].function.arguments), { query: '828新模式' })
    assert.equal(requests[1].messages.at(-1).role, 'tool')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Qwen3.8 以 function/parameter XML 输出工具调用时仍能执行工具循环', async () => {
  resetLedger()
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    if (requests.length === 1) {
      return Response.json({
        model: 'test-model',
        choices: [{
          finish_reason: 'stop',
          message: {
            content: '先查一下\n<tool_call>\n<function=search_web>\n<parameter=query>\n828新模式 房地产\n</parameter>\n<parameter=freshness>\n7d\n</parameter>\n</function>\n</tool_call>',
          },
        }],
        usage: { prompt_tokens: 10, completion_tokens: 20 },
      })
    }
    return Response.json({
      model: 'test-model',
      choices: [{ finish_reason: 'stop', message: { content: '{"boards":[]}' } }],
      usage: { prompt_tokens: 20, completion_tokens: 6 },
    })
  }
  try {
    const env = groqTestEnv({ SEARCH_PROVIDER: 'none' })
    const tools = [{ type: 'function', function: { name: 'search_web', parameters: { type: 'object' } } }]
    const observed = []
    const out = await chatWithTools([{ role: 'user', content: 'test' }], env, {
      tools, isValid: boardsOk, onTool: (name) => observed.push(name),
    })
    assert.equal(out.toolRounds, 1)
    assert.deepEqual(observed, ['search_web'])
    assert.deepEqual(out.parsed, { boards: [] })
    const assistant = requests[1].messages.at(-2)
    assert.equal(assistant.content, '先查一下')
    assert.equal(assistant.tool_calls[0].function.name, 'search_web')
    assert.deepEqual(JSON.parse(assistant.tool_calls[0].function.arguments), { query: '828新模式 房地产', freshness: '7d' })
    assert.equal(requests[1].messages.at(-1).role, 'tool')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Groq qwen3.8 真实响应：裸 function= 行 + 多个 tool_call 全部执行', async () => {
  resetLedger()
  const originalFetch = globalThis.fetch
  const realContent = [
    '<tool_call>', 'function=search_web', '<parameter=freshness>', '7d', '</parameter>',
    '<parameter=limit>', '6.0', '</parameter>',
    '<parameter=query>', '房地产开发 以旧换新 城中村改造 A股 龙头', '</parameter>',
    '</function>', '</tool_call>',
    '<tool_call>', 'function=search_web', '<parameter=freshness>', '7d', '</parameter>',
    '<parameter=limit>', '6.0', '</parameter>',
    '<parameter=query>', '房地产 存量改造 城市更新 受益公司', '</parameter>',
    '</function>', '</tool_call>',
  ].join('\n')
  const requests = []
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    if (requests.length === 1) {
      return Response.json({
        model: 'qwen/qwen3.8-27b',
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: realContent } }],
        usage: { prompt_tokens: 4901, completion_tokens: 123 },
      })
    }
    return Response.json({
      model: 'qwen/qwen3.8-27b',
      choices: [{ finish_reason: 'stop', message: { content: '{"boards":[]}' } }],
      usage: { prompt_tokens: 20, completion_tokens: 6 },
    })
  }
  try {
    const env = groqTestEnv({ SEARCH_PROVIDER: 'none' })
    const tools = [{ type: 'function', function: { name: 'search_web', parameters: { type: 'object' } } }]
    const observed = []
    const out = await chatWithTools([{ role: 'user', content: 'test' }], env, {
      tools, isValid: boardsOk, onTool: (name) => observed.push(name),
    })
    assert.equal(out.toolRounds, 1)
    assert.deepEqual(observed, ['search_web', 'search_web'])
    assert.deepEqual(out.parsed, { boards: [] })
    const assistant = requests[1].messages.at(-3)
    assert.equal(assistant.role, 'assistant')
    assert.equal(assistant.content, '')
    assert.equal(assistant.tool_calls.length, 2)
    assert.deepEqual(JSON.parse(assistant.tool_calls[0].function.arguments), {
      freshness: '7d', limit: '6.0', query: '房地产开发 以旧换新 城中村改造 A股 龙头',
    })
    assert.deepEqual(JSON.parse(assistant.tool_calls[1].function.arguments), {
      freshness: '7d', limit: '6.0', query: '房地产 存量改造 城市更新 受益公司',
    })
    assert.equal(requests[1].messages.at(-2).role, 'tool')
    assert.equal(requests[1].messages.at(-1).role, 'tool')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Groq gpt-oss 无工具收尾轮强行调工具被 400 时，放开工具重试本轮', async () => {
  resetLedger()
  const originalFetch = globalThis.fetch
  const requests = []
  const toolMsg = {
    role: 'assistant', content: '',
    tool_calls: [{ id: 'call_x', type: 'function', function: { name: 'search_web', arguments: '{"query":"中际旭创 6G 光模块"}' } }],
  }
  const groqToolUseFailed = {
    error: {
      message: 'Tool choice is none, but model called a tool',
      type: 'invalid_request_error',
      code: 'tool_use_failed',
      failed_generation: '{"name": "search_web", "arguments": {"query":"中际旭创 6G 光模块 新一代通信网","recency_days":30,"topn":10}}',
    },
  }
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    // 第 1、2 轮有工具预算；第 3 轮是收尾轮（无工具）→ 400；第 4 轮放开工具重试
    if ([1, 2, 4].includes(requests.length)) {
      return Response.json({ model: 'test-model', choices: [{ finish_reason: 'tool_calls', message: toolMsg }] })
    }
    if (requests.length === 3) {
      return Response.json(groqToolUseFailed, { status: 400 })
    }
    return Response.json({
      model: 'test-model',
      choices: [{ finish_reason: 'stop', message: { content: '{"boards":[]}' } }],
    })
  }
  try {
    const env = groqTestEnv({ SEARCH_PROVIDER: 'none' })
    const tools = [{ type: 'function', function: { name: 'search_web', parameters: { type: 'object' } } }]
    const observed = []
    const out = await chatWithTools([{ role: 'user', content: 'test' }], env, {
      tools, isValid: boardsOk, onTool: (name) => observed.push(name),
    })
    assert.equal(requests.length, 5)
    assert.ok(Array.isArray(requests[2].tools))         // 收尾轮保留 tools
    assert.equal(requests[2].tool_choice, 'none')       // 但 tool_choice=none 禁止调用
    assert.ok(Array.isArray(requests[3].tools))         // 400 后本轮放开工具重试
    assert.equal(requests[3].tool_choice, 'auto')
    assert.deepEqual(observed, ['search_web', 'search_web', 'search_web'])
    assert.deepEqual(out.parsed, { boards: [] })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('收尾轮以 tool_choice=none 禁止工具，模型仍返回 tool_calls 时继续纠正输出最终 JSON', async () => {
  resetLedger()
  const originalFetch = globalThis.fetch
  const requests = []
  const tools = [{ type: 'function', function: { name: 'search_web', parameters: { type: 'object' } } }]
  const toolMsg = (n) => ({
    role: 'assistant', content: '',
    tool_calls: [{ id: 'call_' + n, type: 'function', function: { name: 'search_web', arguments: '{"query":"test"}' } }],
  })
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    if (requests.length <= 2) {
      return Response.json({ model: 'test-model', choices: [{ finish_reason: 'tool_calls', message: toolMsg(requests.length) }] })
    }
    return Response.json({ model: 'test-model', choices: [{ finish_reason: 'stop', message: { content: '{"boards":[]}' } }] })
  }
  try {
    const env = groqTestEnv({
      LLM_CHAIN: 'openrouter',
      LLM_OPENROUTER_BASE: 'https://unit.test/v1',
      LLM_OPENROUTER_KEY_ENV: 'TEST_KEY',
      LLM_OPENROUTER_MODELS: 'test-model',
      SEARCH_PROVIDER: 'none',
    })
    const out = await chatWithTools([{ role: 'user', content: 'test' }], env, { tools, maxRounds: 1, isValid: boardsOk })
    // round0 带工具调用 → 执行 → round1 收尾轮 tool_choice=none 仍返回 tool_calls → 纠正重试 → 合法 JSON
    assert.equal(requests.length, 3)
    assert.ok(Array.isArray(requests[0].tools))
    assert.ok(Array.isArray(requests[1].tools))
    assert.equal(requests[1].tool_choice, 'none')
    assert.ok(Array.isArray(requests[2].tools))
    assert.equal(requests[2].tool_choice, 'none')
    assert.match(requests[1].messages.at(-1).content, /工具调用轮次已用尽/)
    assert.match(requests[2].messages.at(-1).content, /不能再调用任何工具/)
    assert.deepEqual(out.parsed, { boards: [] })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('收尾轮纠正后仍调工具时直接失败，不从第 0 轮重跑整段工具循环', async () => {
  resetLedger()
  const originalFetch = globalThis.fetch
  const requests = []
  const tools = [{ type: 'function', function: { name: 'search_web', parameters: { type: 'object' } } }]
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    return Response.json({
      model: 'test-model',
      choices: [{
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant', content: '',
          tool_calls: [{ id: 'call_' + requests.length, type: 'function', function: { name: 'search_web', arguments: '{"query":"test"}' } }],
        },
      }],
    })
  }
  try {
    const env = groqTestEnv({
      LLM_CHAIN: 'openrouter',
      LLM_OPENROUTER_BASE: 'https://unit.test/v1',
      LLM_OPENROUTER_KEY_ENV: 'TEST_KEY',
      LLM_OPENROUTER_MODELS: 'test-model',
      SEARCH_PROVIDER: 'none',
    })
    await assert.rejects(
      () => chatWithTools([{ role: 'user', content: 'test' }], env, { tools, maxRounds: 1, isValid: boardsOk }),
      (err) => err.code === 'LLM_FINAL_OUTPUT' && /所有通道均失败/.test(err.message),
    )
    // 仅 round0(工具) + round1(收尾) + round2(纠正)，不再 attempt 从头重跑
    assert.equal(requests.length, 3)
    assert.ok(Array.isArray(requests[0].tools))
    assert.ok(Array.isArray(requests[1].tools))
    assert.equal(requests[1].tool_choice, 'none')
    assert.ok(Array.isArray(requests[2].tools))
    assert.equal(requests[2].tool_choice, 'none')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('通道不支持 tool_choice=none 时，收尾轮回退为不带 tools 并输出最终 JSON', async () => {
  resetLedger()
  const originalFetch = globalThis.fetch
  const requests = []
  const tools = [{ type: 'function', function: { name: 'search_web', parameters: { type: 'object' } } }]
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    if (requests.length === 1) {
      return Response.json({
        model: 'test-model',
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant', content: '',
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'search_web', arguments: '{"query":"test"}' } }],
          },
        }],
      })
    }
    if (requests.length === 2) {
      return Response.json({ error: { message: "tool_choice 'none' is not supported", type: 'invalid_request_error' } }, { status: 400 })
    }
    return Response.json({ model: 'test-model', choices: [{ finish_reason: 'stop', message: { content: '{"boards":[]}' } }] })
  }
  try {
    const env = groqTestEnv({
      LLM_CHAIN: 'openrouter',
      LLM_OPENROUTER_BASE: 'https://unit.test/v1',
      LLM_OPENROUTER_KEY_ENV: 'TEST_KEY',
      LLM_OPENROUTER_MODELS: 'test-model',
      SEARCH_PROVIDER: 'none',
    })
    const out = await chatWithTools([{ role: 'user', content: 'test' }], env, { tools, maxRounds: 1, isValid: boardsOk })
    assert.equal(requests.length, 3)
    assert.ok(Array.isArray(requests[0].tools))
    assert.equal(requests[1].tool_choice, 'none')          // 先试 tool_choice=none
    assert.equal(requests[2].tools, undefined)              // 400 后回退为无工具
    assert.deepEqual(out.parsed, { boards: [] })
  } finally {
    globalThis.fetch = originalFetch
  }
})

function twoChannelEnv(extra = {}) {
  return groqTestEnv({
    LLM_CHAIN: 'groq,openrouter',
    LLM_OPENROUTER_BASE: 'https://unit.test/v1',
    LLM_OPENROUTER_KEY_ENV: 'TEST_KEY',
    LLM_OPENROUTER_MODELS: 'test-model',
    ...extra,
  })
}

test('上游 524 归为 LLM_UPSTREAM，不在同一通道原地重试', async () => {
  resetLedger()
  const originalFetch = globalThis.fetch
  const urls = []
  globalThis.fetch = async (url) => {
    urls.push(String(url))
    if (String(url).includes('api.groq.com')) return new Response('A timeout occurred', { status: 524 })
    return Response.json({
      choices: [{ finish_reason: 'stop', message: { content: '{"boards":[]}' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    })
  }
  try {
    const out = await chatWithTools([{ role: 'user', content: 'test' }], twoChannelEnv(), { isValid: boardsOk })
    assert.deepEqual(out.parsed, { boards: [] })
    assert.equal(urls.filter((u) => u.includes('api.groq.com')).length, 1)
    assert.equal(urls.length, 2)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('全部通道 524 时抛出 LLM_UPSTREAM，供任务级重投', async () => {
  resetLedger()
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return new Response('A timeout occurred', { status: 524 })
  }
  try {
    await assert.rejects(
      chatWithTools([{ role: 'user', content: 'test' }], twoChannelEnv(), { isValid: boardsOk }),
      { code: 'LLM_UPSTREAM' },
    )
    assert.equal(calls, 2)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('连接被断归为 LLM_NETWORK，不在同一通道原地重试', async () => {
  resetLedger()
  const originalFetch = globalThis.fetch
  const urls = []
  globalThis.fetch = async (url) => {
    urls.push(String(url))
    if (String(url).includes('api.groq.com')) throw new TypeError('Network connection lost.')
    return Response.json({
      choices: [{ finish_reason: 'stop', message: { content: '{"boards":[]}' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    })
  }
  try {
    const out = await chatWithTools([{ role: 'user', content: 'test' }], twoChannelEnv(), { isValid: boardsOk })
    assert.deepEqual(out.parsed, { boards: [] })
    assert.equal(urls.filter((u) => u.includes('api.groq.com')).length, 1)
    assert.equal(urls.length, 2)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('鉴权失败归为 LLM_AUTH，不重试也不切回同一通道', async () => {
  resetLedger()
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return new Response('{"error":{"message":"Invalid API Key"}}', { status: 401 })
  }
  try {
    await assert.rejects(
      chatWithTools([{ role: 'user', content: 'test' }], groqTestEnv(), { isValid: boardsOk }),
      { code: 'LLM_AUTH' },
    )
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('任务级重投策略：上限、指数退避与可重试错误判定', () => {
  assert.equal(taskMaxRetries({}), 3)
  assert.equal(taskMaxRetries({ TASK_MAX_RETRIES: '0' }), 0)
  assert.equal(taskMaxRetries({ TASK_MAX_RETRIES: '99' }), 10)
  assert.equal(taskMaxRetries({ TASK_MAX_RETRIES: 'abc' }), 3)
  assert.equal(retryDelaySeconds(1), 60)
  assert.equal(retryDelaySeconds(2), 120)
  assert.equal(retryDelaySeconds(3), 240)
  assert.equal(retryDelaySeconds(10), 900)
  for (const code of ['LLM_UPSTREAM', 'LLM_NETWORK', 'LLM_TIMEOUT', 'LLM_RATE_LIMITED', 'LLM_RATE_LIMIT_SKIP']) {
    assert.equal(isRetryableTaskError({ code }), true, code)
  }
  for (const code of ['LLM_OUTPUT_TRUNCATED', 'LLM_BAD_REQUEST', 'LLM_BUDGET', 'TASK_CANCELLED', '']) {
    assert.equal(isRetryableTaskError({ code }), false, code)
  }
  assert.equal(isRetryableTaskError(null), false)
})

test('每次重投都在任务 progress 里追加一条记录，到上限即停', () => {
  const progress = createAnalysisProgress()
  assert.deepEqual(progress.retries, [])
  applyProgressEvent(progress, 'llm_failure_request', {
    stage: 'main-analysis', model: 'test-model', endpoint: 'https://unit.test/v1', code: 'LLM_UPSTREAM', error: 'HTTP 524',
  })
  const first = appendTaskRetry(progress, { code: 'LLM_UPSTREAM' }, '全部通道失败', 2)
  assert.equal(first.attempt, 1)
  assert.equal(first.delaySeconds, 60)
  assert.equal(first.errorCode, 'LLM_UPSTREAM')
  assert.equal(first.detail.last.model, 'test-model')
  assert.equal(first.detail.llmFailures, 1)
  const second = appendTaskRetry(progress, { code: 'LLM_NETWORK' }, '连接被断', 2)
  assert.equal(second.attempt, 2)
  assert.equal(second.delaySeconds, 120)
  assert.equal(appendTaskRetry(progress, { code: 'LLM_UPSTREAM' }, '再来一次', 2), null)
  assert.equal(progress.retries.length, 2)
})

// ---------- openrouter 免费路由：XML 工具调用的容错 ----------

function openrouterTestEnv(extra = {}) {
  return {
    LLM_CHAIN: 'openrouter',
    LLM_OPENROUTER_BASE: 'https://openrouter.ai/api/v1',
    LLM_OPENROUTER_KEY_ENV: 'TEST_KEY',
    LLM_OPENROUTER_MODELS: 'openrouter/free',
    TEST_KEY: 'test-key',
    LLM_TIMEOUT: '5000',
    ...extra,
  }
}

const xmlToolCall = [
  '<tool_call>',
  '<function=search_web>',
  '<parameter=query>',
  '中信股份 2025年分红 保险资金',
  '</parameter>',
  '<parameter=limit>',
  '5',
  '</parameter>',
  '<parameter=freshness>',
  '30d',
  '</parameter>',
  '</function>',
  '</tool_call>',
].join('\n')

function xmlResponse(content, extra = {}) {
  return Response.json({
    model: 'free-model',
    choices: [{ finish_reason: 'stop', message: { content, ...extra } }],
    usage: { prompt_tokens: 10, completion_tokens: 20 },
  })
}

const jsonResponse = () => Response.json({
  model: 'free-model',
  choices: [{ finish_reason: 'stop', message: { content: '{"boards":[]}' } }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
})

test('XML 工具调用被截断（无收尾标签）仍能解析并执行', async () => {
  resetLedger()
  const originalFetch = globalThis.fetch
  const requests = []
  const truncated = xmlToolCall.slice(0, xmlToolCall.length - 20)
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    return requests.length === 1 ? xmlResponse(truncated) : jsonResponse()
  }
  try {
    const tools = [{ type: 'function', function: { name: 'search_web', parameters: { type: 'object' } } }]
    const observed = []
    const out = await chatWithTools([{ role: 'user', content: 'test' }], openrouterTestEnv(), {
      tools, isValid: boardsOk, onTool: (name) => observed.push(name),
    })
    assert.deepEqual(observed, ['search_web'])
    assert.deepEqual(out.parsed, { boards: [] })
    const assistant = requests[1].messages.at(-2)
    assert.equal(assistant.tool_calls[0].function.name, 'search_web')
    assert.equal(JSON.parse(assistant.tool_calls[0].function.arguments).query, '中信股份 2025年分红 保险资金')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('工具调用写在 reasoning 字段里也能执行', async () => {
  resetLedger()
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    return requests.length === 1 ? xmlResponse('', { reasoning: xmlToolCall }) : jsonResponse()
  }
  try {
    const tools = [{ type: 'function', function: { name: 'search_web', parameters: { type: 'object' } } }]
    const observed = []
    const out = await chatWithTools([{ role: 'user', content: 'test' }], openrouterTestEnv(), {
      tools, isValid: boardsOk, onTool: (name) => observed.push(name),
    })
    assert.deepEqual(observed, ['search_web'])
    assert.deepEqual(out.parsed, { boards: [] })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('收尾轮禁止工具但模型仍输出 XML 时，放开工具重试本轮', async () => {
  resetLedger()
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    return requests.length <= 3 ? xmlResponse(xmlToolCall) : jsonResponse()
  }
  try {
    const tools = [{ type: 'function', function: { name: 'search_web', parameters: { type: 'object' } } }]
    const observed = []
    const out = await chatWithTools([{ role: 'user', content: 'test' }], openrouterTestEnv(), {
      tools, maxRounds: 1, isValid: boardsOk, onTool: (name) => observed.push(name),
    })
    assert.deepEqual(observed, ['search_web', 'search_web'])
    assert.deepEqual(out.parsed, { boards: [] })
    assert.equal(requests[1].tool_choice, 'none')
    assert.equal(requests[2].tool_choice, 'auto')
    assert.ok(Array.isArray(requests[2].tools))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('无工具轮正文里的 XML 被剥离，不影响 JSON 提取', async () => {
  resetLedger()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => xmlResponse('结论如下\n' + xmlToolCall + '\n{"boards":[]}')
  try {
    const out = await chatWithTools([{ role: 'user', content: 'test' }], openrouterTestEnv(), { tools: null, isValid: boardsOk })
    assert.deepEqual(out.parsed, { boards: [] })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('上游以「推理不可关闭」400 拒绝时，去掉 reasoning 字段重发', async () => {
  resetLedger()
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    requests.push(body)
    if (requests.length === 1) {
      return new Response(
        JSON.stringify({ error: { message: 'Reasoning is mandatory for this endpoint and cannot be disabled.', code: 400 } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    }
    return jsonResponse()
  }
  try {
    const out = await chatWithTools([{ role: 'user', content: 'test' }], openrouterTestEnv(), { tools: null, isValid: boardsOk })
    assert.deepEqual(out.parsed, { boards: [] })
    assert.deepEqual(requests[0].reasoning, { effort: 'none' })
    assert.equal(requests[1].reasoning, undefined)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('cf 通道：经 /ai/run/<model> REST 端点调用，带 Bearer 头、保留 max_completion_tokens，失败切下一通道', async () => {
  const calls = []
  const env = {
    LLM_CHAIN: 'cf,openrouter',
    LLM_CF_BASE: 'https://api.cloudflare.com/client/v4/accounts/acct/ai/run',
    LLM_CF_KEY_ENV: 'CF_AI_TOKEN',
    LLM_CF_MODELS: '@cf/google/gemma-4-26b-a4b-it',
    CF_AI_TOKEN: 'cf-test-token',
    LLM_TIMEOUT: '5000',
    LLM_OPENROUTER_BASE: 'https://openrouter.unit.test/v1',
    LLM_OPENROUTER_KEY_ENV: 'TEST_KEY',
    LLM_OPENROUTER_MODELS: 'openrouter/free',
    TEST_KEY: 'test-key',
  }
  const originalFetch = globalThis.fetch
  // 第一次（cf）返回 502 触发切通道，第二次（openrouter）成功
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    if (calls.length === 1) {
      return new Response('upstream error', { status: 502, headers: { 'content-type': 'text/plain' } })
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { content: '{"boards":[]}' }, finish_reason: 'stop' }], usage: {} }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
  try {
    const out = await chatWithTools([{ role: 'user', content: 'test' }], env, { tools: null, isValid: boardsOk })
    assert.deepEqual(out.parsed, { boards: [] })
    // cf 请求打到 /ai/run/@cf/google/gemma-4-26b-a4b-it，带 Bearer 头，保留 max_completion_tokens
    assert.equal(calls[0].url, 'https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/google/gemma-4-26b-a4b-it')
    assert.equal(calls[0].init.headers.Authorization, 'Bearer cf-test-token')
    const cfBody = JSON.parse(calls[0].init.body)
    assert.equal(cfBody.model, undefined)
    assert.equal(cfBody.max_completion_tokens > 0, true)
    assert.equal(cfBody.max_tokens, undefined)
    // 第二次请求走 openrouter 兜底
    assert.equal(calls[1].url, 'https://openrouter.unit.test/v1/chat/completions')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('cf 通道：解包 /ai/run 响应的 result 字段，保留 choices/reasoning/usage/tool_calls', async () => {
  const calls = []
  const env = {
    LLM_CHAIN: 'cf',
    LLM_CF_BASE: 'https://api.cloudflare.com/client/v4/accounts/acct/ai/run',
    LLM_CF_KEY_ENV: 'CF_AI_TOKEN',
    LLM_CF_MODELS: '@cf/google/gemma-4-26b-a4b-it',
    CF_AI_TOKEN: 'cf-test-token',
    LLM_TIMEOUT: '5000',
  }
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify({
      result: {
        model: '@cf/google/gemma-4-26b-a4b-it',
        choices: [{ message: { content: '{"boards":[]}', reasoning: '先判空' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 20 },
      },
      success: true,
      errors: [],
      messages: [],
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const out = await chatWithTools([{ role: 'user', content: 'test' }], env, { tools: null, isValid: boardsOk })
    assert.deepEqual(out.parsed, { boards: [] })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/google/gemma-4-26b-a4b-it')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('上游错误信息：提取 Cloudflare errors[].message 原文，不被 base/model/status 前缀淹没', async () => {
  const env = {
    LLM_CHAIN: 'cf',
    LLM_CF_BASE: 'https://api.cloudflare.com/client/v4/accounts/acct/ai/run',
    LLM_CF_KEY_ENV: 'CF_AI_TOKEN',
    LLM_CF_MODELS: '@cf/google/gemma-4-26b-a4b-it',
    CF_AI_TOKEN: 'cf-test-token',
    LLM_TIMEOUT: '5000',
  }
  const cloudflareError = JSON.stringify({
    errors: [{ message: 'AiError: Request timeout (6a81eabc-9fe3-4945-ae3c-9f8cafc53f0d)', code: 3046 }],
    success: false, result: {}, messages: [],
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(cloudflareError, {
    status: 408, headers: { 'content-type': 'application/json' },
  })
  try {
    await assert.rejects(
      chatWithTools([{ role: 'user', content: 'test' }], env, { tools: null, isValid: boardsOk }),
      (err) => {
        // 真实错误在前，通道信息在后，不被 base/model 前缀淹没
        assert.equal(err.message, 'LLM 所有通道均失败: AiError: Request timeout (6a81eabc-9fe3-4945-ae3c-9f8cafc53f0d) [https://api.cloudflare.com/client/v4/accounts/acct/ai/run @cf/google/gemma-4-26b-a4b-it]')
        assert.equal(err.code, 'LLM_UPSTREAM')
        return true
      },
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})
