import test from 'node:test'
import assert from 'node:assert/strict'
import {
  estimateTokens, parseDelay, planRequest, observeResponse, observeRateLimit, ledgerState, resetLedger,
} from '../workers/analyze/ratelimit.mjs'

const LIMITS = { tpm: 8000, rpm: 30 }

test('estimateTokens 按字符数×0.55 保守折算', () => {
  assert.equal(estimateTokens('一二三四五六七八九十'), 6)
  assert.equal(estimateTokens(''), 0)
  assert.equal(estimateTokens(null), 0)
  assert.equal(estimateTokens('abc'), 2)
})

test('parseDelay 支持 s/ms/m/h 与纯数字（秒）', () => {
  assert.equal(parseDelay('1.5s'), 1500)
  assert.equal(parseDelay('250ms'), 250)
  assert.equal(parseDelay('2m3s'), 123000)
  assert.equal(parseDelay('90'), 90000)
  assert.equal(parseDelay(''), null)
  assert.equal(parseDelay('unknown'), null)
})

test('分钟窗口 429 走短冷却，冷却期内不允许请求', () => {
  resetLedger()
  const key = 'https://api.groq.com/openai/v1|minute'
  observeRateLimit(key, 429, {}, 'Rate limit reached on tokens per minute (TPM). Please try again in 1.5s.')
  // now 必须取在观测之后：冷却截止时刻从观测时刻起算，先取 now 会让 waitMs 多出观测耗时，
  // 上限断言在机器繁忙、观测耗时不为 0 时被顶穿（本用例偶发失败的成因）
  const now = Date.now()
  const blocked = planRequest(key, 100, LIMITS, now)
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.reason, 'cooldown')
  assert.ok(blocked.waitMs >= 1400 && blocked.waitMs <= 1600)
  const allowed = planRequest(key, 100, LIMITS, now + 2000)
  assert.equal(allowed.allowed, true)
})

test('按天 429 走长冷却（reset 头优先，缺省 6 小时）', () => {
  resetLedger()
  const now = Date.now()
  const keyA = 'daily|with-header'
  observeRateLimit(keyA, 429, { 'x-ratelimit-reset-requests': '2h' }, 'Rate limit reached on requests per day (RPD)')
  assert.ok(ledgerState(keyA).cooldownUntil >= now + 2 * 3600000 - 1000)
  assert.equal(ledgerState(keyA).remainingTokens, 0)

  const keyB = 'daily|default'
  observeRateLimit(keyB, 429, {}, 'Rate limit reached on tokens per day (TPD)')
  assert.ok(ledgerState(keyB).cooldownUntil >= now + 6 * 3600000 - 1000)
})

test('已知余量不足时等待到 resetAt，而不是立即发请求', () => {
  resetLedger()
  const now = Date.now()
  const key = 'tokens|model'
  observeResponse(key, {
    headers: { 'x-ratelimit-remaining-tokens': '100', 'x-ratelimit-reset-tokens': '30s' },
  }, { prompt_tokens: 10, completion_tokens: 10 })
  const plan = planRequest(key, 200, LIMITS, now)
  assert.equal(plan.allowed, false)
  assert.equal(plan.reason, 'tokens')
  assert.ok(plan.waitMs > 29000)
  assert.equal(planRequest(key, 50, LIMITS, now).allowed, true)
})

test('无响应头时用本地 60s 窗口兜底', () => {
  resetLedger()
  const key = 'local|model'
  const limits = { tpm: 1000 }
  observeResponse(key, { headers: {} }, { prompt_tokens: 900, completion_tokens: 0 })
  // now 必须取在观测之后：60s 本地窗口的截止时刻从观测时刻起算，先取 now 会让 waitMs 超出 60000，
  // 上限断言在机器繁忙、观测耗时不为 0 时被顶穿（本用例偶发失败的成因）
  const now = Date.now()
  const blocked = planRequest(key, 200, limits, now)
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.reason, 'local-window')
  assert.ok(blocked.waitMs > 59000 && blocked.waitMs <= 60000)
  assert.equal(planRequest(key, 50, limits, now).allowed, true)
})

test('usage 实测值（prompt+completion）计入本地窗口，不按 max_completion_tokens 估算', () => {
  resetLedger()
  const key = 'usage|model'
  observeResponse(key, { headers: {} }, { prompt_tokens: 300, completion_tokens: 200 })
  assert.equal(ledgerState(key).local[0].tokens, 500)
  observeResponse(key, { headers: {} }, { prompt_tokens: 400, completion_tokens: 100 })
  assert.equal(ledgerState(key).local.length, 2)
  assert.equal(ledgerState(key).local[1].tokens, 500)
})

test('413 标记本通道当前对话不可用，成功响应后清除', () => {
  resetLedger()
  const key = 'too-large|model'
  observeRateLimit(key, 413, {}, 'Request too large')
  assert.equal(ledgerState(key).conversationBlocked, true)
  observeResponse(key, { headers: {} }, { prompt_tokens: 1, completion_tokens: 1 })
  assert.equal(ledgerState(key).conversationBlocked, false)
})
