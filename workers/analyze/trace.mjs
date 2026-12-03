const MAX_STRING = 160
const MAX_JSON_CHARS = 800

function clip(value, max = MAX_STRING) {
  return String(value == null ? '' : value).slice(0, max)
}

function redact(value, max = MAX_STRING) {
  return clip(value, max)
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|key|token|secret)[-_A-Za-z0-9]{12,}\b/gi, '[REDACTED]')
}

function compact(value, depth = 0) {
  if (depth > 3) return '[nested]'
  if (value == null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.slice(0, 12).map((item) => compact(item, depth + 1))
  if (typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value).slice(0, 16)) {
      if (/key|secret|token|authorization|password/i.test(key)) out[key] = '[REDACTED]'
      else out[key] = compact(item, depth + 1)
    }
    return out
  }
  return String(value)
}

function jsonSummary(value) {
  const text = JSON.stringify(compact(value))
  return text.length <= MAX_JSON_CHARS ? text : text.slice(0, MAX_JSON_CHARS) + '…'
}

export function safeEndpoint(base) {
  try {
    const url = new URL(base)
    return url.origin + url.pathname.replace(/\/+$/, '')
  } catch {
    return '[invalid-endpoint]'
  }
}

export function summarizeArgs(argsJson) {
  try { return jsonSummary(JSON.parse(argsJson || '{}')) }
  catch { return { error: '参数不是合法 JSON' } }
}

export function summarizeResult(result) {
  const refs = new Set()
  let items = 0
  const walk = (value, depth = 0) => {
    if (!value || depth > 4) return
    if (Array.isArray(value)) { items += value.length; value.forEach((item) => walk(item, depth + 1)); return }
    if (typeof value !== 'object') return
    if (value.ref) refs.add(clip(value.ref, 24))
    for (const [key, item] of Object.entries(value)) {
      if (key === 'ref') continue
      walk(item, depth + 1)
    }
  }
  walk(result)
  let chars = 0
  try { chars = JSON.stringify(result || {}).length } catch { /* 观测失败不影响主流程 */ }
  return {
    error: result && result.error ? redact(result.error) : undefined,
    truncated: !!(result && result.truncated),
    itemCount: items,
    resultChars: chars,
    refs: [...refs],
  }
}

export function createAnalysisTrace(eventKey) {
  const startedAt = Date.now()
  const state = {
    schemaVersion: 1,
    eventKey: clip(eventKey, 96),
    status: 'running',
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: '',
    durationMs: 0,
    steps: [],
    llmCalls: [],
    tools: [],
    totals: { llmCalls: 0, toolCalls: 0, toolErrors: 0, promptTokens: 0, completionTokens: 0 },
  }
  const limit = (list, max) => { if (list.length > max) list.shift() }
  const emit = (type, payload) => {
    if (typeof state.onEvent !== 'function') return
    try { state.onEvent(type, payload) } catch { /* 观测失败不影响分析 */ }
  }
  return {
    setObserver(onEvent) { state.onEvent = onEvent },
    step(key, label, status, durationMs) {
      const item = { key: clip(key, 40), label: clip(label, 80), status, at: Date.now() - startedAt }
      if (durationMs !== undefined) item.durationMs = durationMs
      const index = state.steps.findIndex((s) => s.key === item.key)
      if (index >= 0) state.steps[index] = { ...state.steps[index], ...item }
      else { state.steps.push(item); limit(state.steps, 30) }
      emit('trace_step', item)
    },
    llm(payload) {
      const item = { at: Date.now() - startedAt, ...payload }
      delete item.key
      delete item.base
      if (item.endpoint) item.endpoint = safeEndpoint(item.endpoint)
      if (item.error) item.error = redact(item.error)
      state.llmCalls.push(item)
      limit(state.llmCalls, 40)
      state.totals.llmCalls++
      if (item.usage) {
        state.totals.promptTokens += Number(item.usage.promptTokens) || 0
        state.totals.completionTokens += Number(item.usage.completionTokens) || 0
      }
      emit('trace_llm', item)
    },
    tool(name, args, result, durationMs) {
      const summary = summarizeResult(result)
      const item = {
        at: Date.now() - startedAt,
        name: clip(name, 60),
        durationMs,
        args: summarizeArgs(args),
        ...summary,
      }
      state.tools.push(item)
      limit(state.tools, 30)
      state.totals.toolCalls++
      if (summary.error) state.totals.toolErrors++
      emit('trace_tool', item)
    },
    finish(status = 'done', error) {
      state.status = status
      if (error) state.error = redact(error, 200)
      state.finishedAt = new Date().toISOString()
      state.durationMs = Date.now() - startedAt
      const trace = JSON.parse(JSON.stringify(state))
      delete trace.onEvent
      emit('trace', { trace })
      return trace
    },
  }
}
