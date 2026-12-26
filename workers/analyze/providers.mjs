/**
 * LLM 通道「能力特性」模板库
 *
 * 服务端链由 env.LLM_CHAIN 定义（逗号分隔的通道 ID，顺序即优先级）。
 * 每个通道的 base / keyEnv / models **全部来自配置**（LLM_<ID>_BASE / _KEY_ENV / _MODELS），
 * 本文件只提供无法用简单字符串表达的能力特性：
 *   extraBody    通道专有请求体（如 thinking / max_tokens），原样合并进 body
 *   headers      自定义请求头，值里的 {timestamp} 每次请求替换为秒级 Unix 时间戳
 *   serverTools  通道服务端内置工具（如 GPT-OSS 的 browser_search），随 tools 一起下发
 *   minimalBody  只发 model/messages/stream
 *   noTools      跳过工具循环，按纯推演处理
 *   restRun      模型写在 URL 路径（<BASE>/<MODEL>），请求体不带 model，响应取 result 字段
 *
 * 未定义的 ID 使用空能力特性（纯 OpenAI 兼容通道）。
 */

/**
 * 按 base host + model 定义的限额（不按模板 ID 匹配）：
 * 浏览器下发的 providers 只有 base/key/models，也能被限额约束；单测用 unit.test 则不受影响。
 */
export const HOST_LIMITS = {
  'api.groq.com': {
    tpm: 8000,
    rpm: 30,
    rpd: 1000,
    tpd: 200000,
    maxCompletionTokens: 16384,
    // gpt-oss 会为每个核心标的补检索，1 轮不够；收尾轮强行调工具会被 Groq 400
    maxToolRounds: 2,
    toolResultChars: 1200,
    compact: true,
  },
}
export const MODEL_LIMITS = {
  'openai/gpt-oss-safeguard-20b': { tpm: 2000, rpm: 3 },
}

/** host 默认 → model 覆盖 → env 覆盖（env 仅当通道来自模板 id 时生效） */
export function resolveLimits(base, model, env, id) {
  const host = String(base || '').replace(/^https?:\/\//i, '').split('/')[0].toLowerCase()
  const merged = { ...(HOST_LIMITS[host] || {}), ...(MODEL_LIMITS[String(model || '').toLowerCase()] || {}) }
  if (id) {
    const prefix = 'LLM_' + String(id).toUpperCase() + '_'
    const overrides = [
      ['tpm', 'TPM'],
      ['maxCompletionTokens', 'MAX_COMPLETION_TOKENS'],
      ['maxToolRounds', 'MAX_TOOL_ROUNDS'],
      ['toolResultChars', 'TOOL_RESULT_CHARS'],
    ]
    for (const [field, suffix] of overrides) {
      const raw = env && env[prefix + suffix]
      if (raw === undefined || raw === null || raw === '') continue
      const value = Number(raw)
      if (Number.isFinite(value)) merged[field] = value
    }
  }
  return merged
}

export const PROVIDER_TEMPLATES = {
  // Cloudflare Workers AI：REST 端点 /ai/run/<model>（模型在路径里，响应包在 result 下，结构与 OpenAI 兼容）。
  // BASE = https://api.cloudflare.com/client/v4/accounts/<id>/ai/run
  // KEY_ENV 指向 API token（cf 为该端点所需的 Bearer token）。
  cf: { restRun: true },

  // Groq：GPT-OSS 通道。reasoning_effort 用 low/medium/high（default 仅 Qwen 支持）；
  // reasoning_format 是 Qwen 专属字段，不能与 include_reasoning 同用。
  // browser_search 为服务端内置工具，openai/gpt-oss-20b/120b 支持。
  groq: {
    extraBody: { reasoning_effort: 'medium', include_reasoning: true },
    serverTools: [{ type: 'browser_search' }],
  },

  // OpenRouter：兜底免费路由；关闭推理，避免 reasoning tokens 耗尽额度后正文为空
  openrouter: {
    extraBody: { reasoning: { effort: 'none' } },
  },
}

/** 解析 LLM_CHAIN：逗号/空格分隔的通道 ID，去空去重，只保留已定义的模板 */
export function parseChain(raw) {
  if (!raw) return []
  return String(raw)
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s, i, a) => s && Object.prototype.hasOwnProperty.call(PROVIDER_TEMPLATES, s) && a.indexOf(s) === i)
}

/**
 * 取通道密钥。`*_KEY_ENV` 有两种写法，两种都认：
 *   1. 变量名（推荐）：KEY_ENV=GROQ_API_KEY，真实密钥放在同名变量里（线上 secret / 本地 .dev.vars）
 *   2. 直接写密钥：KEY_ENV=sk-xxx，本地 .dev.vars 图省事时常见
 * 判定：env 里存在该名字就用 env 的值（存在但为空 → 返回空，按未配置处理）；
 * env 里没有这个名字，就把值本身当密钥用。
 */
export function resolveKey(env, keyEnv) {
  const name = String(keyEnv || '').trim()
  if (!name) return ''
  const v = env ? env[name] : undefined
  if (v !== undefined && v !== null) return String(v).trim()
  return name
}
