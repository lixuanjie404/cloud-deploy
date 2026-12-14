/**
 * 催化推演 · 异步任务队列
 *
 * POST /api/analyze/tasks      提交任务（立即返回 taskId，后台 ctx.waitUntil 执行）
 * GET  /api/analyze/tasks      任务列表（?status=running&limit=50）
 * GET  /api/analyze/tasks/:id  单个任务（含结果）
 *
 * 规则：
 * - 不同消息（eventKey）的任务互不取消，各自排队执行；
 * - 非强制提交优先返回缓存/已完成结果，或复用同消息进行中的任务；
 * - 强制提交（refresh=true）取消同消息旧任务并重新分析；
 * - 浏览器下发的 providers 含密钥，不落库；任务执行走服务端默认通道链。
 */
import { eventKey, readAnalysisCache } from './cache.mjs'
import { runPipeline } from './index.mjs'
import { insertLlmLog } from './llmlog.mjs'
import { RETRYABLE_TASK_CODES } from './llm.mjs'
import { insertTask, cancelByEvent, claimTask, reclaimRunningTask, setTaskStatus, setTaskProgress, touchTask, getTask, listTasks, deleteTask, findActiveTaskByEvent, findLatestDoneTaskByEvent } from './taskstore.mjs'
import { analysisTaskTimeoutMs } from './budget.mjs'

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

export { analysisTaskTimeoutMs } from './budget.mjs'
const PROGRESS_PERSIST_MS = 1500
/** 心跳间隔：长 LLM 调用期间没有进度事件，靠它刷新 updated_at，避免任务被「30 分钟未更新」判死 */
export const HEARTBEAT_MS = 30000
// 非流式下每轮思考是整块返回，单段上限放宽到 8000 字，避免长思考被截得只剩尾巴
export const REASONING_LIMITS = { segmentChars: 8000, totalChars: 24000, segments: 12 }

export function createAnalysisProgress() {
  return { steps: [], thinking: '', reasoningSegments: [], tools: [], llmFailures: [], retries: [], updatedAt: Date.now() }
}

function reasoningMeta(payload) {
  const meta = payload && payload.meta && typeof payload.meta === 'object' ? payload.meta : payload
  return {
    stage: String((meta && meta.stage) || 'analysis'),
    channelIndex: Number((meta && meta.channelIndex) || 0),
    attempt: Number((meta && meta.attempt) || 0),
    round: Number((meta && meta.round) || 0),
    model: String((meta && meta.model) || ''),
  }
}

function markAttemptFailed(progress, stage, channelIndex, attempt) {
  for (const segment of progress.reasoningSegments) {
    if (segment.stage === stage && segment.channelIndex === channelIndex && segment.attempt === attempt) segment.status = 'failed'
  }
}

function trimReasoning(progress, activeKey) {
  const segments = progress.reasoningSegments
  while (segments.length > REASONING_LIMITS.segments) {
    const index = segments.findIndex((segment) => segment.key !== activeKey)
    segments.splice(index < 0 ? 0 : index, 1)
  }
  let total = segments.reduce((sum, segment) => sum + segment.text.length, 0)
  while (total > REASONING_LIMITS.totalChars && segments.length > 1) {
    const index = segments.findIndex((segment) => segment.key !== activeKey)
    if (index < 0) break
    total -= segments[index].text.length
    segments.splice(index, 1)
  }
}

export function applyProgressEvent(progress, type, payload) {
  if (type === 'step') {
    const runningStage = progress.steps.find((step) => step.status === 'running')
    if (runningStage && runningStage.key !== payload.key) {
      for (const segment of progress.reasoningSegments) {
        if (segment.status === 'running' && segment.stage !== payload.key) segment.status = 'done'
      }
    }
    const index = progress.steps.findIndex((step) => step.key === payload.key)
    if (index >= 0) progress.steps[index] = { ...payload }
    else progress.steps.push({ ...payload })
    return true
  }
  if (type === 'thinking') {
    const meta = reasoningMeta(payload)
    for (const segment of progress.reasoningSegments) {
      if (segment.stage === meta.stage && (segment.channelIndex !== meta.channelIndex || segment.attempt !== meta.attempt)) segment.status = 'failed'
    }
    const key = [meta.stage, meta.channelIndex, meta.attempt, meta.round, meta.model].join(':')
    let segment = progress.reasoningSegments.find((item) => item.key === key)
    if (!segment) {
      segment = { key, ...meta, text: '', truncated: false, status: 'running' }
      progress.reasoningSegments.push(segment)
    }
    const delta = String((payload && payload.delta) || '')
    const nextText = segment.text + delta
    segment.truncated = segment.truncated || nextText.length > REASONING_LIMITS.segmentChars
    segment.text = nextText.slice(-REASONING_LIMITS.segmentChars)
    segment.status = 'running'
    progress.thinking = segment.text
    trimReasoning(progress, key)
    return true
  }
  if (type === 'trace_llm') {
    const meta = reasoningMeta(payload)
    for (const segment of progress.reasoningSegments) {
      if (segment.stage !== meta.stage || segment.channelIndex !== meta.channelIndex || segment.attempt !== meta.attempt) continue
      if (payload.status === 'error') segment.status = 'failed'
      else if (payload.status === 'done' && Number(segment.round) === meta.round) segment.status = 'done'
    }
    return true
  }
  if (type === 'llm_failure_request') {
    if (!Array.isArray(progress.llmFailures)) progress.llmFailures = []
    progress.llmFailures.push(payload)
    if (progress.llmFailures.length > 3) progress.llmFailures.shift()
    return true
  }
  if (type === 'tool') {
    progress.tools.push({ name: payload.name, at: payload.at, durationMs: payload.durationMs, error: payload.error })
    if (progress.tools.length > 30) progress.tools.shift()
    return true
  }
  if (type === 'trace') {
    progress.trace = payload.trace
    return true
  }
  return false
}

export function finishAnalysisProgress(progress, status) {
  for (const segment of progress.reasoningSegments) {
    if (segment.status !== 'running') continue
    segment.status = status === 'done' ? 'done' : 'failed'
  }
}

export function reusableSubmission(refresh, cache, activeTask, doneTask) {
  if (refresh) return null
  if (cache) return { kind: 'cache', result: cache.payload, cachedAt: cache.cachedAt }
  if (activeTask) return { kind: 'active', task: activeTask }
  if (doneTask && doneTask.result) return { kind: 'done', result: doneTask.result, cachedAt: doneTask.cachedAt }
  return null
}

/** 任务级重投上限（0 关闭）：默认 3 次，防止毒丸任务无限烧额度 */
export function taskMaxRetries(env) {
  const raw = Number(env && env.TASK_MAX_RETRIES)
  if (!Number.isFinite(raw)) return 3
  return Math.min(10, Math.max(0, Math.floor(raw)))
}

/** 指数退避：60s、120s、240s… 上限 15 分钟 */
export function retryDelaySeconds(attempt) {
  const n = Math.max(1, Math.floor(Number(attempt) || 1))
  return Math.min(900, 60 * 2 ** (n - 1))
}

/** 只有上游 5xx / 断连 / 超时 / 限流类失败值得换时间重跑，其余（取消、输出截断、请求非法）直接落失败 */
export function isRetryableTaskError(err) {
  return !!err && RETRYABLE_TASK_CODES.has(String(err.code || ''))
}

/** 重投记录里的失败摘要：只留线索，不重复存请求报文（完整报文在 catalyst_llm_log） */
function retryDetail(progress) {
  const failures = Array.isArray(progress && progress.llmFailures) ? progress.llmFailures : []
  const last = failures.length ? failures[failures.length - 1] : null
  return {
    llmFailures: failures.length,
    hasCheckpoint: !!(progress && progress.checkpoint),
    last: last ? {
      stage: String(last.stage || ''),
      model: String(last.model || ''),
      endpoint: String(last.endpoint || ''),
      code: String(last.code || ''),
      error: String(last.error || '').slice(0, 300),
    } : null,
  }
}

/**
 * 追加一条重投记录到 progress.retries（随任务行一起落库，不另建表）；已达上限返回 null。
 * @returns {object|null} 新记录 { attempt, at, errorCode, error, detail, delaySeconds, nextRunAt }
 */
export function appendTaskRetry(progress, err, errorMessage, max) {
  const retries = Array.isArray(progress && progress.retries) ? progress.retries : []
  if (retries.length >= max) return null
  const attempt = retries.length + 1
  const delaySeconds = retryDelaySeconds(attempt)
  const now = Date.now()
  const record = {
    attempt,
    at: now,
    errorCode: String((err && err.code) || ''),
    error: String(errorMessage || '').slice(0, 500),
    detail: retryDetail(progress),
    delaySeconds,
    nextRunAt: now + delaySeconds * 1000,
  }
  progress.retries = retries.concat(record)
  return record
}

/**
 * 可重试失败放回队列：把这次重投追加到任务行的 progress.retries（每次重投一条，随 setTaskStatus 落库），
 * 再把任务置回 queued 并延迟重投。没有 Queue 绑定（本地 waitUntil 路径）无法延迟重投，
 * 直接返回 false 由调用方按失败落库。
 * @returns {Promise<boolean>} 是否已成功重投
 */
async function requeueForRetry(env, id, err, errorMessage, progress) {
  if (!env.catalyst_analysis_queue) return false
  try {
    const max = taskMaxRetries(env)
    if (max <= 0) return false
    const record = appendTaskRetry(progress, err, errorMessage, max)
    if (!record) return false
    await setTaskStatus(env, id, 'queued', { error: errorMessage, progress })
    await env.catalyst_analysis_queue.send(id, { delaySeconds: record.delaySeconds })
    console.log('[task] 重投 ' + id + ' 第 ' + record.attempt + '/' + max + ' 次，延迟 ' + record.delaySeconds + 's：' + errorMessage.slice(0, 120))
    return true
  } catch (e) {
    console.warn('[task] 重投失败，按失败落库 ' + id + ': ' + String((e && e.message) || e).slice(0, 160))
    return false
  }
}

/** 执行单个任务：抢占 → 流水线（阶段边界检查取消）→ 写结果/失败 */
export async function runTask(id, env) {
  let task
  try {
    task = await getTask(env, id)
  } catch (err) {
    // DB 抖动导致的读取失败必须向上抛，让 Queue 重投消息；静默 return 会让消息被 ACK、任务永久停在 queued。
    const wrapped = new Error('[task] 读取任务失败 ' + id + ': ' + String(err.message || err).slice(0, 160))
    wrapped.cause = err
    console.warn(wrapped.message)
    throw wrapped
  }
  if (!task || (task.status !== 'queued' && task.status !== 'running')) return

  try {
    // queued 正常抢占；running 是消息重投（消费者被掐断），重新抢占后从断点续跑，
    // 否则任务会一直挂在 running 直到被 sweepStale 判死。
    const claimed = task.status === 'queued'
      ? await claimTask(env, id)
      : await reclaimRunningTask(env, id)
    if (!claimed) return
  } catch (err) {
    // 同上：抢占阶段的 DB 异常必须冒泡触发重试；若只是状态已被抢占/取消（claimed=false），仍按幂等跳过。
    const wrapped = new Error('[task] 抢占失败 ' + id + ': ' + String(err.message || err).slice(0, 160))
    wrapped.cause = err
    console.warn(wrapped.message)
    throw wrapped
  }

  let timer = null
  let timedOut = false
  const timeoutMs = analysisTaskTimeoutMs(env)
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0
  const controller = new AbortController()
  let pipelinePromise = null
  const timeout = timeoutMs > 0
    ? new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        const err = new Error('任务执行超时（' + Math.round(timeoutMs / 1000) + 's）')
        err.code = 'TASK_TIMEOUT'
        reject(err)
      }, timeoutMs)
    })
    : new Promise(() => {})
  const checkCancelled = async () => {
    const t = await getTask(env, id)
    // Hyperdrive 读写可能存在延迟：claimTask 成功后 SELECT 可能仍读到 queued。
    // 只有 cancelled 才是真正的取消信号；queued/running 均视为任务仍在进行。
    if (t && (t.status === 'running' || t.status === 'queued')) return
    const err = new Error(t ? (t.status === 'cancelled' ? '任务已取消' : '任务已结束（' + t.status + '）') : '任务不存在')
    err.code = t && t.status === 'cancelled' ? 'TASK_CANCELLED' : 'TASK_GONE'
    throw err
  }

  // 进度快照：步骤 / 分组思考 / 工具调用；写库节流避免逐 token 写
  const progress = createAnalysisProgress()
  // 重投续跑：保留上一轮的步骤、思考与断点，避免第一次写库就把它们冲掉
  if (task.progress && typeof task.progress === 'object') Object.assign(progress, task.progress)
  let flushTimer = null
  let writing = false
  let pendingPersist = false
  const persist = async () => {
    if (writing) { pendingPersist = true; return }
    writing = true
    progress.updatedAt = Date.now()
    try { await setTaskProgress(env, id, progress) }
    catch (err) { console.warn('[task] 进度写入失败:', String(err.message || err).slice(0, 120)) }
    finally {
      writing = false
      // 写入期间到达的事件不能丢：补一次节流写入
      if (pendingPersist) { pendingPersist = false; schedulePersist() }
    }
  }
  const schedulePersist = () => {
    if (flushTimer) return
    flushTimer = setTimeout(() => { flushTimer = null; persist() }, PROGRESS_PERSIST_MS)
  }
  const onEvent = (type, payload) => {
    if (!applyProgressEvent(progress, type, payload)) return
    if (type === 'step' || type === 'trace' || type === 'llm_failure_request') persist()
    else schedulePersist()
  }
  // 断点：宏观七步可能超过 Queue 消费者 15 分钟墙钟上限被掐断，重投后从已完成的步骤续跑
  const onCheckpoint = async (checkpoint) => {
    progress.checkpoint = checkpoint
    await persist()
  }

  // 心跳：单次 LLM 调用最长 10 分钟且期间没有进度事件，不刷新 updated_at 会被 sweepStale 判死
  let heartbeatTimer = setInterval(() => {
    touchTask(env, id).catch((err) => {
      console.warn('[task] 心跳写入失败 ' + id + ': ' + String(err.message || err).slice(0, 120))
    })
  }, HEARTBEAT_MS)

  try {
    if (!(task.request && task.request.refresh)) {
      const hit = await readAnalysisCache(env, eventKey(task.request && task.request.event))
      if (hit) {
        await checkCancelled()
        const result = { ...hit.payload, cached: true, cachedAt: hit.cachedAt }
        await setTaskStatus(env, id, 'done', { result })
        console.log('[task] 命中分析缓存', id)
        return
      }
    }
    pipelinePromise = runPipeline(task.request.event, env, null, checkCancelled, onEvent, {
      signal: controller.signal,
      deadline,
      taskId: id,
      sessionId: id,
      resume: task.progress && task.progress.checkpoint ? task.progress.checkpoint : null,
      onCheckpoint,
    })
    const result = await Promise.race([
      pipelinePromise,
      timeout,
    ])
    finishAnalysisProgress(progress, 'done')
    await setTaskStatus(env, id, 'done', { result, progress })
    console.log('[task] 完成', id)
  } catch (err) {
    if (timedOut || controller.signal.aborted) controller.abort(err)
    if (pipelinePromise && controller.signal.aborted) {
      await Promise.race([
        pipelinePromise.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ])
    }
    let finalStatus = err && err.code === 'TASK_CANCELLED' ? 'cancelled' : 'failed'
    if (finalStatus === 'failed') {
      try {
        const t = await getTask(env, id)
        if (t && t.status === 'cancelled') finalStatus = 'cancelled'
      } catch { /* 保留 failed */ }
    }
    finishAnalysisProgress(progress, finalStatus)
    const errorMessage = String((err && err.message) || err).slice(0, 500)
    // 上游 5xx / 断连 / 超时 / 限流导致的失败不落 failed：写重投记录后放回队列延迟重跑（宏观步骤从断点续跑）
    const requeued = finalStatus === 'failed' && isRetryableTaskError(err)
      ? await requeueForRetry(env, id, err, errorMessage, progress)
      : false
    if (!requeued) {
      try {
        await setTaskStatus(env, id, finalStatus, { error: errorMessage, progress })
      } catch (e) {
        console.warn('[task] 写失败状态出错 ' + id + ': ' + String(e.message || e).slice(0, 160))
      }
    }
    // 任务级失败（超时 / 取消检查中断 / 非 LLM 阶段异常）也要在「模型请求记录」中可见。
    // 这些失败不经过 chatOnce，原本不会写 catalyst_llm_log，补一条 error 记录带齐原因与模型线索。
    try {
      const failures = Array.isArray(progress.llmFailures) ? progress.llmFailures : []
      const lastFailure = failures.length ? failures[failures.length - 1] : null
      const segments = Array.isArray(progress.reasoningSegments) ? progress.reasoningSegments : []
      const lastSegment = segments.length ? segments[segments.length - 1] : null
      const evt = task && task.request && task.request.event
      await insertLlmLog(env, {
        taskId: id,
        sessionId: id,
        eventKey: eventKey(evt || {}),
        stage: 'task',
        status: 'error',
        model: (lastFailure && lastFailure.model) || (lastSegment && lastSegment.model) || '',
        endpoint: (lastFailure && lastFailure.endpoint) || '',
        finish: err && err.code ? 'task-' + err.code : 'task-failed',
        durationMs: timeoutMs > 0 && timedOut ? timeoutMs : undefined,
        error: (err && err.code ? '[' + err.code + '] ' : '') + errorMessage,
        request: JSON.stringify({ event: evt ? { title: evt.title, content: String(evt.content || '').slice(0, 300) } : null, timeoutMs }),
      })
    } catch (e) {
      console.warn('[task] 写失败模型请求记录出错 ' + id + ': ' + String(e.message || e).slice(0, 160))
    }
    console.log('[task] ' + (requeued ? 'requeued' : finalStatus), id, errorMessage.slice(0, 160))
  } finally {
    if (timer) clearTimeout(timer)
    if (flushTimer) clearTimeout(flushTimer)
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
  }
}

/** 提交任务：同消息旧任务取消，新任务入队后立即返回 */
export async function handleSubmitTask(request, env, ctx) {
  if (request.method !== 'POST') return json({ ok: false, error: '仅支持 POST' }, 405)

  let body
  try {
    body = await request.json()
  } catch {
    return json({ ok: false, error: '请求体不是合法 JSON' }, 400)
  }
  const event = body && body.event
  if (!event || !(event.title || event.content)) {
    return json({ ok: false, error: '缺少 event.title / event.content' }, 400)
  }

  const key = eventKey(event)
  const refresh = !!(body && (body.refresh || body.force))
  const id = crypto.randomUUID()
  const snapshot = { event, refresh }

  if (!refresh) {
    try {
      const cache = await readAnalysisCache(env, key)
      const activeTask = cache ? null : await findActiveTaskByEvent(env, key)
      const doneTask = cache || activeTask ? null : await findLatestDoneTaskByEvent(env, key)
      const reusable = reusableSubmission(refresh, cache, activeTask, doneTask)
      if (reusable) {
        if (reusable.kind === 'active') {
          return json({ ok: true, taskId: reusable.task.id, status: reusable.task.status, reused: true })
        }
        return json({
          ok: true,
          status: 'done',
          result: { ...reusable.result, cached: true, cachedAt: reusable.cachedAt },
          cached: true,
          cachedAt: reusable.cachedAt,
        })
      }
    } catch (err) {
      console.warn('[task] 缓存/任务复用查询失败，继续新建任务: ' + String(err.message || err).slice(0, 160))
    }
  }

  try {
    await cancelByEvent(env, key)
    await insertTask(env, {
      id,
      eventKey: key,
      title: String(event.title || event.content || '').slice(0, 255),
      request: snapshot,
    })
  } catch (err) {
    return json({ ok: false, error: '任务入库失败: ' + String(err.message || err).slice(0, 200) }, 500)
  }

  // 通过 Cloudflare Queue 投递任务，consumer 中执行（不受 waitUntil 时间限制）
  console.log('[task] env.catalyst_analysis_queue =', typeof env.catalyst_analysis_queue, env.catalyst_analysis_queue ? 'exists' : 'MISSING')
  if (env.catalyst_analysis_queue) {
    console.log('[task] 投递到 Queue', id)
    try {
      await env.catalyst_analysis_queue.send(id)
      console.log('[task] Queue send 成功', id)
      return json({ ok: true, taskId: id, status: 'queued' })
    } catch (err) {
      console.warn('[task] Queue send 失败，回退 waitUntil: ' + String(err.message || err).slice(0, 160))
    }
  }
  console.log('[task] 回退到 waitUntil 路径', id)
  // 本地开发无 Queue binding：回退到 ctx.waitUntil。
  // runTask 抢占阶段的 DB 异常会抛出，这里统一 catch 记录，避免 unhandled rejection
  // （waitUntil 路径没有 Queue 重投能力，只能靠日志 + sweepStale 兜底）。
  const run = runTask(id, env).catch((err) => console.warn('[task] 后台执行出错: ' + String(err.message || err)))
  if (ctx && ctx.waitUntil) {
    ctx.waitUntil(run)
  }
  return json({ ok: true, taskId: id, status: 'queued' })
}

/** 任务列表：?status=queued|running|done|failed|cancelled&limit=N */
export async function handleListTasks(request, env, url) {
  if (request.method !== 'GET') return json({ ok: false, error: '仅支持 GET' }, 405)
  try {
    const tasks = await listTasks(env, url.searchParams.get('status'), url.searchParams.get('limit'))
    return json({ ok: true, tasks })
  } catch (err) {
    return json({ ok: false, error: String(err.message || err).slice(0, 300) }, 500)
  }
}

/** 单个任务详情（含 request / result） */
export async function handleGetTask(request, env, id) {
  if (request.method !== 'GET') return json({ ok: false, error: '仅支持 GET' }, 405)
  try {
    const task = await getTask(env, id)
    if (!task) return json({ ok: false, error: '任务不存在' }, 404)
    return json({ ok: true, task })
  } catch (err) {
    return json({ ok: false, error: String(err.message || err).slice(0, 300) }, 500)
  }
}

/** 删除单个任务 */
export async function handleDeleteTask(request, env, id) {
  if (request.method !== 'DELETE') return json({ ok: false, error: '仅支持 DELETE' }, 405)
  try {
    const ok = await deleteTask(env, id)
    if (!ok) return json({ ok: false, error: '任务不存在' }, 404)
    return json({ ok: true, id })
  } catch (err) {
    return json({ ok: false, error: String(err.message || err).slice(0, 300) }, 500)
  }
}

/** Queue consumer: 批量执行 queued 任务（Cloudflare Queue 不受 waitUntil 时间限制） */
export async function runTaskFromQueue(batch, env) {
  for (const msg of batch.messages) {
    const id = String(msg.body || '')
    if (!id) continue
    // 不再吞掉 runTask 抛出的抢占阶段 DB 异常：consumer 失败 → Cloudflare Queue 不 ACK →
    // 消息重投，任务不会永久停在 queued。业务失败（pipeline/超时/取消）由 runTask 内部落库为
    // failed/cancelled 且不抛，不会触发无谓重试。
    await runTask(id, env)
  }
  return batch
}
