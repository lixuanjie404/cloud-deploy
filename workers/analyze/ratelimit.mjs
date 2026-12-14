/**
 * 通道级限流账本（单 isolate 内存，纯函数可单测）
 *
 * key = base|model。账本只记录「已知余量 / 冷却 / 本地滚动窗口」，不帮调用方重试：
 * - planRequest 决定本请求是否放行；等待由调用方在 createRequestSignal 之前执行。
 * - observeResponse 读响应头 + usage 实测值记账；无响应头时退回本地 60s 窗口。
 * - observeRateLimit 记录 429 冷却（分钟窗口短 / 按天长）与 413 对话不可用。
 *
 * 单 isolate 内存意味着多消费者/多 isolate 之间不共享；队列已设 max_concurrency=1，
 * 同步接口与 cron 不共享账本，靠响应头 + 本地窗口兜底。
 */

const LEDGERS = new Map()
const WINDOW_MS = 60000

function ledgerFor(key) {
  let l = LEDGERS.get(key)
  if (!l) {
    l = {
      cooldownUntil: 0,
      remainingTokens: null,
      resetAt: 0,
      remainingRequests: null,
      resetRequestsAt: 0,
      conversationBlocked: false,
      local: [],
    }
    LEDGERS.set(key, l)
  }
  return l
}

function headerValue(headers, name) {
  if (!headers) return null
  if (typeof headers.get === 'function') return headers.get(name)
  if (typeof headers === 'object') {
    const direct = headers[name] !== undefined ? headers[name] : headers[name.toLowerCase()]
    return direct == null ? null : String(direct)
  }
  return null
}

/** 解析 `1.5s` / `250ms` / `2m3s` / `90`（纯数字按秒），返回毫秒 */
export function parseDelay(raw) {
  if (raw == null) return null
  const s = String(raw).trim()
  if (!s) return null
  if (/^\d+(?:\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000)
  let total = 0
  let matched = false
  const re = /(\d+(?:\.\d+)?)\s*(ms|s|m|h)/gi
  let m
  while ((m = re.exec(s))) {
    const n = Number(m[1])
    const unit = m[2].toLowerCase()
    total += n * (unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60000 : 3600000)
    matched = true
  }
  return matched ? Math.round(total) : null
}

/** 请求前预估 token：字符数 × 0.55（保守取整） */
export function estimateTokens(text) {
  return Math.ceil(String(text == null ? '' : text).length * 0.55)
}

function trimLocal(l, now) {
  const cutoff = now - WINDOW_MS
  l.local = l.local.filter((e) => e.t > cutoff)
}

/**
 * 请求前判定：冷却中 / 已知余量不足 → 返回需等待毫秒；无响应头时用本地 60s 窗口兜底。
 * @returns {{allowed: boolean, waitMs: number, reason: string}}
 */
export function planRequest(key, neededTokens, limits, now = Date.now()) {
  const l = ledgerFor(key)
  const need = Math.max(0, Number(neededTokens) || 0)
  const tpm = Math.max(1, Number(limits && limits.tpm) || 1)

  if (l.cooldownUntil > now) {
    return { allowed: false, waitMs: Math.ceil(l.cooldownUntil - now), reason: 'cooldown' }
  }
  if (l.remainingTokens != null) {
    if (l.remainingTokens >= need) return { allowed: true, waitMs: 0, reason: '' }
    const waitMs = Math.ceil(l.resetAt - now)
    if (waitMs > 0) return { allowed: false, waitMs, reason: 'tokens' }
    l.remainingTokens = null // reset 已过，余量作废，回落本地窗口判定
  }

  trimLocal(l, now)
  let used = l.local.reduce((sum, e) => sum + e.tokens, 0)
  if (used + need > tpm) {
    let temp = used
    let waitMs = 0
    for (const e of l.local) {
      if (temp + need <= tpm) break
      temp -= e.tokens
      waitMs = Math.max(waitMs, e.t + WINDOW_MS - now)
    }
    if (temp + need > tpm) waitMs = WINDOW_MS
    return { allowed: false, waitMs: Math.ceil(Math.max(1, waitMs)), reason: 'local-window' }
  }
  return { allowed: true, waitMs: 0, reason: '' }
}

/** 成功响应后记账：响应头余量 + usage 实测 token（prompt + completion） */
export function observeResponse(key, res, usage) {
  const l = ledgerFor(key)
  const now = Date.now()
  const h = res && res.headers ? res.headers : null

  const remaining = headerValue(h, 'x-ratelimit-remaining-tokens')
  if (remaining != null && /^\d+$/.test(remaining.trim())) l.remainingTokens = Number(remaining)
  const resetTokens = parseDelay(headerValue(h, 'x-ratelimit-reset-tokens'))
  if (resetTokens != null) l.resetAt = now + resetTokens
  const remainingReq = headerValue(h, 'x-ratelimit-remaining-requests')
  if (remainingReq != null && /^\d+$/.test(remainingReq.trim())) l.remainingRequests = Number(remainingReq)
  const resetReq = parseDelay(headerValue(h, 'x-ratelimit-reset-requests'))
  if (resetReq != null) l.resetRequestsAt = now + resetReq
  const retry = parseDelay(headerValue(h, 'retry-after'))
  if (retry != null) l.cooldownUntil = Math.max(l.cooldownUntil, now + retry)

  const prompt = Number(usage && usage.prompt_tokens) || 0
  const completion = Number(usage && usage.completion_tokens) || 0
  const tokens = prompt + completion
  if (tokens > 0) {
    trimLocal(l, now)
    l.local.push({ t: now, tokens })
  }
  l.conversationBlocked = false
  return l
}

/** 失败响应：429 按 body 判定分钟/天窗口；413 记为本通道当前对话不可用 */
export function observeRateLimit(key, status, headers, bodyText) {
  const l = ledgerFor(key)
  const now = Date.now()
  const body = String(bodyText || '')

  if (status === 413) {
    l.conversationBlocked = true
    return l
  }
  if (status !== 429) return l

  if (/\bper\s+day\b|\bdaily\b/i.test(body)) {
    const reset = parseDelay(headerValue(headers, 'x-ratelimit-reset-requests'))
      || parseDelay(headerValue(headers, 'x-ratelimit-reset-tokens'))
      || 6 * 3600000
    l.cooldownUntil = Math.max(l.cooldownUntil, now + reset)
    l.remainingTokens = 0
    l.remainingRequests = 0
  } else {
    let delay = parseDelay(headerValue(headers, 'retry-after'))
    if (delay == null) {
      const m = body.match(/try again in\s+(\d+(?:\.\d+)?)\s*(ms|s|m|h)?/i)
      if (m) delay = parseDelay(m[1] + (m[2] || 's'))
    }
    if (delay == null) delay = WINDOW_MS
    l.cooldownUntil = Math.max(l.cooldownUntil, now + delay)
  }
  return l
}

/** 测试用：导出账本快照（浅拷贝，local 为副本） */
export function ledgerState(key) {
  const l = ledgerFor(key)
  return { ...l, local: l.local.slice() }
}

export function resetLedger() {
  LEDGERS.clear()
}
