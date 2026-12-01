/**
 * 知乎直答通道 —— 催化推演的「大众关注 / 舆情」视角增强
 *
 * 鉴权：Authorization: Bearer <key> + X-Request-Timestamp: <unix_seconds>
 * 仅保证 model / messages / stream 三字段；reasoning_content 为深度思考过程（不关闭）。
 *
 * 配置驱动（无硬编码 URL / key / model）：
 *   LLM_ZHIDA_ROUND_BASE     直答根地址
 *   LLM_ZHIDA_ROUND_KEY_ENV  密钥变量名（线上 secret / 本地 .dev.vars）
 *   LLM_ZHIDA_ROUND_MODELS   模型列表（逗号分隔，取第一个）
 * 定位：可选增强轮。配置缺失或未开启开关时优雅跳过，不影响主链路。
 */

/** 从模型输出抠出首个 JSON 对象（直答不保证 response_format，靠 prompt 约束） */
function extractJson(text) {
  const s = String(text || '').trim()
  const clean = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  try { return JSON.parse(clean) } catch { /* 继续 */ }
  const start = clean.indexOf('{')
  if (start < 0) return null
  let depth = 0, inStr = false, esc = false
  for (let i = start; i < clean.length; i++) {
    const c = clean[i]
    if (inStr) {
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') inStr = true
    else if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) {
        try { return JSON.parse(clean.slice(start, i + 1)) } catch { return null }
      }
    }
  }
  return null
}

/**
 * 调用知乎直答（非流式，采集 reasoning_content）。
 * @returns {{available:true, content, reasoning, model, finish, ms} | {available:false, reason}}
 */
export async function zhidaChat(env, { model, messages, timeout } = {}) {
  const base = String(env.LLM_ZHIDA_ROUND_BASE || '').replace(/\/+$/, '')
  const keyEnv = String(env.LLM_ZHIDA_ROUND_KEY_ENV || '').trim()
  const secret = String(keyEnv ? (env[keyEnv] || '') : '').trim()
  const models = String(env.LLM_ZHIDA_ROUND_MODELS || '').split(',').map((s) => s.trim()).filter(Boolean)
  const useModel = String(model || models[0] || '').trim()
  if (!base) return { available: false, reason: '未配置 LLM_ZHIDA_ROUND_BASE' }
  if (!secret) return { available: false, reason: '未配置 LLM_ZHIDA_ROUND_KEY_ENV 指向的密钥' }
  if (!useModel) return { available: false, reason: '未配置 LLM_ZHIDA_ROUND_MODELS' }
  if (!Array.isArray(messages) || !messages.length) return { available: false, reason: 'messages 为空' }
  const t0 = Date.now()
  const res = await fetch(base + '/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + secret,
      // 秒级 Unix 时间戳，每次请求生成
      'X-Request-Timestamp': String(Math.floor(Date.now() / 1000)),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ model: useModel, messages, stream: false }),
    signal: AbortSignal.timeout(timeout || Number(env.LLM_TIMEOUT || 300000)),
  })
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 200)
    const err = new Error(`知乎直答 HTTP ${res.status}: ${detail}`)
    err.status = res.status
    throw err
  }
  const data = await res.json()
  const choice = (data && data.choices && data.choices[0]) || {}
  const message = choice.message || {}
  return {
    available: true,
    content: message.content || '',
    reasoning: message.reasoning_content || '',
    model: data.model || model,
    finish: choice.finish_reason || '',
    ms: Date.now() - t0,
  }
}

/** 推演层级摘要，控制 prompt 体积 */
function layerSummary(layers) {
  return (Array.isArray(layers) ? layers : []).slice(0, 6).map((l) => ({
    level: l.level,
    logic: String(l.logic || '').slice(0, 80),
    boards: (Array.isArray(l.boards) ? l.boards : (l.targets || []).map((t) => t.board)).slice(0, 8),
  }))
}

function candidateSummary(candidates) {
  return (Array.isArray(candidates) ? candidates : []).slice(0, 10).map((c) => ({
    name: c.name || '', code: c.code || '', board: c.board || '',
  }))
}

/**
 * 知乎深度视角：从大众关注 / 舆情角度定性评估催化事件。
 * 严格不编造行情数字，只输出舆情判断，供交叉验证与展示。
 */
export async function analyzeZhidaPerspective({ event, layers, candidates, env, onEvent }) {
  if (!env.LLM_ZHIDA_ROUND_BASE || !env.LLM_ZHIDA_ROUND_MODELS) {
    return { enabled: false, reason: '未配置 LLM_ZHIDA_ROUND_BASE / LLM_ZHIDA_ROUND_MODELS' }
  }
  if (String(env.ZHIHU_PERSPECTIVE || 'off') !== 'on') return { enabled: false, reason: '未开启 ZHIHU_PERSPECTIVE' }

  const emit = (type, payload) => {
    if (typeof onEvent !== 'function') return
    try { onEvent(type, payload) } catch { /* 观测失败不阻断 */ }
  }

  const system = [
    '你是知乎财经领域的资深观察者，擅长判断一个事件在大众舆论中的讨论价值与风险。',
    '你不知道实时行情、资金流向和准确涨跌幅，禁止编造任何具体数字、资金数据或股票代码。',
    '只做舆情视角的定性判断，严格输出一个 JSON 对象（不要 markdown 代码块、不要解释文字）。',
  ].join('\n')

  const user = [
    '【催化事件】',
    '标题：' + String(event.title || '').slice(0, 200),
    '内容：' + String(event.content || '').slice(0, 1200),
    '',
    '【已有的推演题材】' + JSON.stringify(layerSummary(layers)),
    '【已匹配的标的】' + JSON.stringify(candidateSummary(candidates)),
    '',
    '请输出 JSON，字段如下：',
    '{',
    '  "publicInterest": "大众最关心的1-2个问题，40字内",',
    '  "sentiment": "舆情倾向：乐观/中性/谨慎/分歧 + 一句理由",',
    '  "keyQuestions": ["知乎上可能出现的3个问题标题"],',
    '  "riskFlags": ["需警惕的舆情风险，1-3条"],',
    '  "summary": "一句话结论，60字内"',
    '}',
  ].join('\n')

  const out = await zhidaChat(env, {
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    timeout: Number(env.ZHIHU_TIMEOUT || env.LLM_TIMEOUT || 300000),
  })
  if (!out.available) return { enabled: false, reason: out.reason }
  emit('thinking', { delta: '', text: out.reasoning.slice(0, 400), stage: 'zhida' })

  const parsed = extractJson(out.content)
  if (!parsed) {
    return {
      enabled: true, error: '输出不是合法 JSON',
      raw: out.content.slice(0, 600), reasoning: out.reasoning.slice(0, 2000),
      model: out.model, ms: out.ms,
    }
  }
  return {
    enabled: true,
    publicInterest: String(parsed.publicInterest || '').slice(0, 160),
    sentiment: String(parsed.sentiment || '').slice(0, 200),
    keyQuestions: (Array.isArray(parsed.keyQuestions) ? parsed.keyQuestions : []).slice(0, 5).map((s) => String(s).slice(0, 160)),
    riskFlags: (Array.isArray(parsed.riskFlags) ? parsed.riskFlags : []).slice(0, 5).map((s) => String(s).slice(0, 160)),
    summary: String(parsed.summary || '').slice(0, 300),
    reasoning: out.reasoning.slice(0, 4000),
    model: out.model,
    ms: out.ms,
  }
}
