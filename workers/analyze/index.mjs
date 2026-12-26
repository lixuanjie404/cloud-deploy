/**
 * AI 催化分析主处理器（Cloudflare Workers）
 * POST /api/analyze  {event}  → 多阶推演 + 标的明细（不推送）
 *
 * 流程：东财概念板块 → 事件分类 → LLM 推演 → 板块名匹配 → 成分股+资金确认 → 卡片渲染
 * 分析完成后异步补拉标的日K并入库（ctx.waitUntil，不阻塞响应）。
 * 凭证走 env（LLM_PROVIDERS 指向的 secret），推送另见 push.js。
 *
 * runPipeline 是纯分析流水线，同步接口与异步任务队列（queue.mjs）共用。
 */
import { fetchConceptBoards, stockSecid } from '../fetch/eastmoney.js'
import { classifyEvent, buildMessages, withToolGuidance, FALLBACK_BOARDS } from './templates.mjs'
import { reasonEvent } from './llm.mjs'
import { matchBoard, mapAndConfirm, marketData } from './mapping.mjs'
import { renderCard } from './card.mjs'
import { eventKey, readAnalysisCache, writeAnalysisCache } from './cache.mjs'
import { findActiveTaskByEvent } from './taskstore.mjs'
import { resolveMentionedStocks, resolveCoreTargets } from './resolve.mjs'
import { TOOLS, prefetchSentiment, activeTools } from './tools.mjs'
import { routeAndClassify } from './route.mjs'
import { MACRO_TYPE, MACRO_STEP_TIMEOUT_MS, macroScores, renderMacroReport, runMacroPipeline } from './macro.mjs'
import { pullOne } from '../cron.js'
import { createAnalysisTrace } from './trace.mjs'
import { ensureTimeBudget } from './budget.mjs'
import { insertLlmLog } from './llmlog.mjs'

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    },
  })
}

function todayStr() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

/** 从标的明细 + LLM 原文提及中提取去重的 6 位代码 */
function collectCodes(candidates, mentioned) {
  const seen = new Set()
  for (const s of [...(candidates || []), ...(mentioned || [])]) {
    const code = String((s && s.code) || '').trim()
    if (/^\d{6}$/.test(code)) seen.add(code)
  }
  return [...seen]
}

/** 异步补拉日K并落表（复用 cron 的 pullOne，失败仅记日志） */
async function backfillDaily(env, codes) {
  const tail = Math.max(60, Number(env.UPSERT_TAIL) || 120)
  let ok = 0
  for (const code of codes) {
    const r = await pullOne(env, code, 'raw', stockSecid(code), tail)
    if (r.ok) ok++
  }
  console.log('[analyze] 日K补拉完成', ok + '/' + codes.length)
}

/** 低置信度路由不进库：缓存里只留复核标记与锚点原文，不落判定结果 */
export function cachePayload(data) {
  const route = data && data.route
  if (!route || !route.needs_review) return data
  return {
    ...data,
    route: {
      pending_review: true,
      review_reason: route.review_reason,
      policy_anchor: route.policy_anchor,
      route_note: route.route_note,
    },
  }
}

/**
 * 多阶分析流水线。同步接口与异步队列共用；onCheck 为可选的取消检查回调（异步），
 * 在阶段边界调用，抛出即中止。LLM 请求本身不可中断，故不逐 token 检查。
 * options.resume 为上次中断时落库的断点，options.onCheckpoint 把新断点交回调用方落库。
 */
export async function runPipeline(event, env, providers, onCheck, onEvent, options = {}) {
  const t0 = Date.now()
  const { signal, deadline, resume, onCheckpoint } = options
  const key = eventKey(event)
  const trace = createAnalysisTrace(key)
  // LLM 请求/响应落库时带上任务与事件标识；sessionName 是「模型请求记录」列表里的会话简称，
  // 优先用调用方指定的 options.sessionName，否则取事件标题（截断到 60 字，长标题保持可读）
  const logContext = {
    eventKey: key,
    taskId: options.taskId || '',
    sessionId: options.sessionId || options.taskId || '',
    sessionName: String(options.sessionName || (event && event.title) || '').trim().slice(0, 60) || undefined,
  }
  trace.setObserver(onEvent)
  const observe = (type, payload) => {
    if (type === 'trace_llm') trace.llm(payload)
    else emit(type, payload)
  }
  const stepStarted = new Map()
  const emit = (type, payload) => {
    if (typeof onEvent !== 'function') return
    try { onEvent(type, payload) } catch { /* 观测失败不阻断主流程 */ }
  }
  const mark = (label, stepKey, recordTrace = true) => {
    const ms = Date.now() - t0
    const durationMs = stepKey ? Date.now() - (stepStarted.get(stepKey) || t0) : undefined
    console.log('[timing] ' + label + ' +' + ms + 'ms')
    if (stepKey) {
      emit('step', { key: stepKey, label, status: 'done', ms })
      if (recordTrace) trace.step(stepKey, label, 'done', durationMs)
    }
  }
  const step = (stepKey, label, recordTrace = true) => {
    stepStarted.set(stepKey, Date.now())
    emit('step', { key: stepKey, label, status: 'running' })
    if (recordTrace) trace.step(stepKey, label, 'running')
  }
  const check = async () => {
    ensureTimeBudget(deadline, 15000)
    if (signal && signal.aborted) {
      const err = signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || '任务已取消'))
      if (!err.code) err.code = 'TASK_CANCELLED'
      throw err
    }
    if (typeof onCheck === 'function') await onCheck()
  }

  try {
  // 来源角标图例 + 工具观测：宏观策略分支与六段式分支共用
  const sourceLegend = new Map()
  const collectLegend = (out) => {
    if (!out || typeof out !== 'object') return
    if (out.ref && out.label) sourceLegend.set(out.ref, out.label)
    if (Array.isArray(out.items)) {
      for (const it of out.items) {
        if (it && it.ref && (it.source || it.label)) {
          sourceLegend.set(it.ref, (it.source || it.label) + (it.date ? ' ' + it.date : '') + (it.title ? ' ' + String(it.title).slice(0, 40) : ''))
        }
      }
    }
  }
  const onTool = (name, out, meta = {}) => {
    collectLegend(out)
    trace.tool(name, meta.args, out, meta.durationMs)
    emit('tool', { name, at: Date.now() - t0, durationMs: meta.durationMs, error: out && out.error })
  }
  const tools = activeTools(env)
  // 推理轮数不设上限（默认 Infinity），可通过 TOOLS_MAX_ROUNDS 显式设限
  const configuredRounds = Number(env.TOOLS_MAX_ROUNDS)
  const maxRounds = Number.isFinite(configuredRounds) && configuredRounds > 0 ? Math.floor(configuredRounds) : Infinity
  const toolNames = tools.map((t) => t.function.name)
  const legendArr = () => Array.from(sourceLegend.entries()).map(([ref, label]) => ({ ref, label }))

  // 0. 消息路由 + 类型识别（一次 LLM 调用）：先锚点、后主题、再落点；
  // policy_anchor 非空时主类型锁定 L1，主题与标的只作次类型。
  // 路由判定为 L1_宏观政策（利率/流动性/汇率等）时走宏观七步分支，其余走六段式催化推演。
  step('route', '消息路由与类型识别')
  const { route, messageType } = await routeAndClassify(event, env, {
    onEvent: observe,
    logContext,
    signal,
    deadline,
    timeoutMs: MACRO_STEP_TIMEOUT_MS,
  })
  console.log('[route] ' + route.primary_type + ' | 次类型=' + (route.secondary_types.join(',') || '无') + ' | ' + route.route_note)
  mark('消息路由：' + route.primary_type + ' · 类型：' + messageType.type, 'route')
  await check()

  if (route.primary_type === 'L1_宏观政策') {
    const macro = await runMacroPipeline(event, env, {
      step, mark, check, onTool, onEvent: observe, providers, logContext, signal, deadline, tools,
      resume: resume && resume.macro,
      onCheckpoint,
    })
    const analysisTrace = trace.finish('done')
    console.log('[analysis_trace]', JSON.stringify(analysisTrace))
    const card = renderMacroReport(macro)
    const facts = macro.facts || {}
    const conclusion = macro.conclusion || {}
    const scores = macroScores(macro)
    const data = {
      schemaVersion: 2,
      type: MACRO_TYPE,
      messageType,
      route,
      event: { type: facts.subType || MACRO_TYPE, summary: facts.summary || event.title || '', entities: facts.markets || [] },
      theme: facts.summary || event.title || '宏观策略消息',
      conclusion: conclusion.spoken || '',
      macro: { ...macro, scores },
      macroCard: card,
      card,
      logicLayer: null,
      logicEssence: '',
      investmentOrder: null,
      coreTargets: [],
      boards: [],
      candidates: [],
      mentionedStocks: [],
      confidence: typeof conclusion.confidence === 'number' ? conclusion.confidence : null,
      sentiment: null,
      sourceLegend: legendArr(),
      model: macro.model || '',
      trace: analysisTrace,
    }
    step('cache', '写入分析结果', false)
    await writeAnalysisCache(env, key, cachePayload(data))
    mark('writeCache', 'cache', false)
    return data
  }

  // 1. 板块列表 + 市场基础数据（并行）
  step('boards', '读取板块与市场数据')
  let [boards, market] = await Promise.all([
    fetchConceptBoards(),
    marketData(todayStr().replace(/-/g, '')),
  ])
  mark('boards+market', 'boards')
  // 东财板块列表拉不到时用内置题材兜底（本机 fetch 偶发慢/失败，生产环境一般正常）
  if (!boards || !boards.length) boards = FALLBACK_BOARDS
  const boardNames = boards.map((b) => b.name)

  // 2. 分类 + 预取情绪包（预取失败不影响主流程）+ 构造 prompt
  step('prefetch', '准备情绪数据')
  const classified = classifyEvent(event.title || event.content)
  const sentimentPack = await prefetchSentiment(env, { date: todayStr().replace(/-/g, '') })
  mark('prefetch', 'prefetch')
  for (const s of (sentimentPack && sentimentPack.legend) || []) sourceLegend.set(s.ref, s.label)
  const messages = withToolGuidance(
    buildMessages(event, boardNames, classified, sentimentPack),
    maxRounds,
    toolNames,
  )
  // 有限额通道（Groq）改用紧凑版：板块/全文/情绪包都更短，避免 prompt 撑爆 TPM。
  // 板块匹配仍用完整 boards，故 matchBoard 不受影响。
  const compactMessages = withToolGuidance(
    buildMessages(event, boardNames, classified, sentimentPack, { compact: true }),
    maxRounds,
    toolNames,
    { compact: true },
  )

  await check()
  // 3. LLM 推演（带联网情绪工具；通道不支持 tools 时自动降级纯推演）
  // 预取包已含人气榜/题材热度，首轮不强制调工具：避免 glm-5.3 多跑一轮（约 40-60s）
  step('llmA', '多阶推演（轮 A）')
  const result = await reasonEvent(messages, env, { tools, maxRounds, compactMessages, onTool, onEvent: observe, providers, forceFirstTool: false, traceMeta: { stage: 'main-analysis' }, logContext, signal, deadline })
  mark('LLM-A(推演)', 'llmA')
  await check()

  // 3.5 提及个股确定性还原（suggest 校验名称/代码，多候选消歧）
  step('resolve', '还原提及标的')
  const mentionedStocks = await resolveMentionedStocks(result.mentionedStocks, event, env, observe, { signal, deadline, logContext })
  mark('resolve(个股还原)', 'resolve')

  // 3.6 核心标的核验（名称→代码以东财为准，补 F10 主营）
  step('targets', '核验核心标的')
  const coreTargets = await resolveCoreTargets(result.coreTargets)
  mark('coreTargets(核心标的)', 'targets')
  await check()

  // 4. 板块名匹配 → 标的映射
  const boardSet = []
  for (const item of result.boards || []) {
    const name = typeof item === 'string' ? item : (item && item.board)
    if (!name) continue
    const board = matchBoard(name, boards)
    if (board && !boardSet.some((b) => b.code === board.code)) boardSet.push(board)
  }
  step('mapping', '匹配题材与标的')
  const candidates = await mapAndConfirm(boardSet, market.ztMap, market.flowMap)
  mark('mapAndConfirm(标的映射)', 'mapping')
  await check()

  const legend = legendArr()
  const analysisTrace = trace.finish('done')
  console.log('[analysis_trace]', JSON.stringify(analysisTrace))
  const analyzed = {
    ...result,
    theme: result.theme || (result.event && result.event.summary) || event.title || '',
    conclusion: result.conclusion || '',
    logicLayer: result.logicLayer || null,
    logicEssence: result.logicEssence || '',
    investmentOrder: result.investmentOrder || null,
    coreTargets,
    boards: result.boards || [],
    dynamicAssessment: result.dynamicAssessment || null,
  }
  const data = {
    schemaVersion: 2,
    type: classified.type,
    messageType,
    route,
    event: analyzed.event || {},
    theme: analyzed.theme,
    conclusion: analyzed.conclusion,
    logicLayer: analyzed.logicLayer,
    logicEssence: analyzed.logicEssence,
    investmentOrder: analyzed.investmentOrder,
    coreTargets: analyzed.coreTargets,
    boards: analyzed.boards,
    dynamicAssessment: analyzed.dynamicAssessment,
    mentionedStocks,
    confidence: analyzed.confidence,
    sentiment: analyzed.sentiment || null,
    sourceLegend: legend,
    candidates,
    model: analyzed._model || '',
    trace: analysisTrace,
    card: renderCard({ event, result: analyzed, candidates, sourceLegend: legend, date: todayStr() }),
  }
  step('cache', '写入分析结果', false)
  await writeAnalysisCache(env, key, cachePayload(data))
  mark('writeCache', 'cache', false)
  return data
  } catch (err) {
    const analysisTrace = trace.finish('error', err.message || err)
    console.log('[analysis_trace]', JSON.stringify(analysisTrace))
    err._trace = analysisTrace
    throw err
  }
}

/**
 * 只读查询事件分析缓存：命中返回结果，未命中不会触发分析（供点击事件源时直接展示历史结果）
 * @param {Request} request
 * @param {object} env
 */
export async function handleAnalyzeCache(request, env) {
  if (request.method !== 'POST') return json({ ok: false, error: '仅支持 POST' }, 405)
  let body
  try { body = await request.json() } catch { return json({ ok: false, error: '请求体不是合法 JSON' }, 400) }
  const event = body && body.event
  if (!event || !(event.title || event.content)) {
    return json({ ok: false, error: '缺少 event.title / event.content' }, 400)
  }
  const key = eventKey(event)
  const hit = await readAnalysisCache(env, key)
  // 未命中缓存时带上同消息进行中的任务，便于前端在分析完成后自动展示结果
  let active = null
  if (!hit) {
    try { active = await findActiveTaskByEvent(env, key) } catch (err) {
      console.warn('[analyze-cache] 查询进行中任务失败: ' + String(err.message || err).slice(0, 200))
    }
  }
  return json({
    ok: true,
    cached: !!hit,
    result: hit ? { ...hit.payload, cached: true, cachedAt: hit.cachedAt } : null,
    cachedAt: hit ? hit.cachedAt : '',
    active: active ? { id: active.id, status: active.status } : null,
  })
}

export async function handleAnalyze(request, env, ctx) {
  if (request.method !== 'GET' && request.method !== 'POST') {
    return json({ ok: false, error: '仅支持 POST' }, 405)
  }

  let event, refresh, providers
  try {
    const body = await request.json()
    event = body && body.event
    refresh = !!(body && (body.refresh === true || body.force === true))
    // 浏览器手动配置的模型优先级（localStorage，随请求下发；服务端链自动兑底）
    providers = body && Array.isArray(body.providers) ? body.providers.slice(0, 6) : null
  } catch {
    return json({ ok: false, error: '请求体不是合法 JSON' }, 400)
  }
  if (!event || !(event.title || event.content)) {
    return json({ ok: false, error: '缺少 event.title / event.content' }, 400)
  }
  const key = eventKey(event)
  // 同步分析没有 taskId，也要给本次调用一个会话标识，便于在请求记录里按链路归组
  const sessionId = crypto.randomUUID()

  try {
    if (!refresh) {
      const hit = await readAnalysisCache(env, key)
      if (hit) return json({ ok: true, ...hit.payload, cached: true, cachedAt: hit.cachedAt })
    }
    const data = await runPipeline(event, env, providers, undefined, undefined, { sessionId })
    const codes = collectCodes(data.candidates, [...data.mentionedStocks, ...data.coreTargets])
    if (codes.length) {
      console.log('[analyze] 异步补拉日K', codes.join(','))
      const task = backfillDaily(env, codes)
      if (ctx && ctx.waitUntil) ctx.waitUntil(task)
    }
    return json({ ok: true, ...data, cached: false })
  } catch (err) {
    // 从 trace 中提取 LLM 调用信息，让前端展示失败时用了哪个模型
    const llmCalls = (err._trace && Array.isArray(err._trace.llmCalls)) ? err._trace.llmCalls : []
    const failedCalls = llmCalls.filter((c) => c.status === 'error')
    // 同步分析失败同样写入「模型请求记录」，保证任何失败都有日志可查
    const errMsg = String((err && err.message) || err).slice(0, 500)
    const lastFailed = failedCalls.length ? failedCalls[failedCalls.length - 1] : null
    const lastCall = llmCalls.length ? llmCalls[llmCalls.length - 1] : null
    await insertLlmLog(env, {
      eventKey: key,
      sessionId,
      stage: 'analyze',
      status: 'error',
      model: (lastFailed && lastFailed.model) || (lastCall && lastCall.model) || '',
      endpoint: (lastFailed && lastFailed.endpoint) || '',
      finish: err && err.code ? 'analyze-' + err.code : 'analyze-failed',
      error: (err && err.code ? '[' + err.code + '] ' : '') + errMsg,
      request: JSON.stringify({ event: event ? { title: event.title, content: String(event.content || '').slice(0, 300) } : null }),
    })
    return json({
      ok: false,
      error: String(err.message || err).slice(0, 400),
      model: failedCalls.length ? (failedCalls[failedCalls.length - 1].model || '') : '',
      llmFailures: failedCalls.map((c) => ({
        model: c.model || '',
        endpoint: c.endpoint || '',
        stage: c.stage || '',
        channelIndex: c.channelIndex || 0,
        attempt: c.attempt || 0,
        round: c.round || 0,
        error: c.error || '',
        durationMs: c.durationMs || 0,
      })),
    }, 500)
  }
}
