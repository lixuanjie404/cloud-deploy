/**
 * AI 搜索问答接口（参考 Cloudflare AI Search Snippets 的 chat-bubble 形态）
 *
 *   POST /api/chat
 *   请求体：{ messages: [{role:'user'|'assistant', content:'...'}], stream?: bool }
 *   - messages 为完整对话（含历史），前端每轮把当前会话历史一起提交，保持多轮上下文；
 *     也兼容简写 { prompt:'...' } 单轮。
 *   - stream 默认 true：以 SSE（OpenAI chat.completion.chunk）透传上游，前端逐字渲染。
 *
 * 上游：Cloudflare AI Search 的 chat/completions 端点（OpenAI 兼容），RAG 检索 + 生成，
 * 响应里的 chunks 字段承载来源引用（无命中索引时为空数组）。
 *
 * 配置（env）：
 *   AI_SEARCH_BASE   chat/completions 完整地址（默认指向用户给定端点）
 *   AI_SEARCH_KEY    可选，非空时以 x-ai-search-api-key 头透传上游（该端点无 key 亦可通）
 *   AI_SEARCH_MODEL  可选，非空时写入请求体 model（端点会按自身路由策略自动选择模型）
 */

const DEFAULT_BASE = 'https://02d7a6df-3ca6-43f9-9509-5255e85656e3.search.ai.cloudflare.com/chat/completions'

// 单次请求的对话轮次上限与单条内容长度上限，防止上游超长
const MAX_MESSAGES = 16
const MAX_CONTENT = 4000

function json (body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    },
  })
}

/** 解析并规整请求体里的 messages：只保留合法 role/content，截断超长内容，限制轮次 */
function normalizeMessages (body) {
  const raw = Array.isArray(body && body.messages) ? body.messages : null
  let msgs
  if (raw) {
    msgs = raw
      .filter((m) => m && typeof m.content === 'string' && (m.role === 'user' || m.role === 'assistant' || m.role === 'system'))
      .slice(-MAX_MESSAGES)
      .map((m) => ({ role: m.role, content: String(m.content).slice(0, MAX_CONTENT) }))
  } else if (body && typeof body.prompt === 'string') {
    msgs = [{ role: 'user', content: body.prompt.slice(0, MAX_CONTENT) }]
  }
  // 至少要有一条用户消息，否则无意义
  return msgs && msgs.some((m) => m.role === 'user') ? msgs : null
}

export async function handleChatRequest (request, env) {
  if (request.method !== 'POST') {
    return json({ ok: false, error: '仅支持 POST' }, 405)
  }

  let body
  try {
    body = await request.json()
  } catch {
    return json({ ok: false, error: '请求体不是合法 JSON' }, 400)
  }

  const messages = normalizeMessages(body)
  if (!messages) {
    return json({ ok: false, error: 'messages 缺失或无有效用户消息' }, 400)
  }

  const base = (env && env.AI_SEARCH_BASE) || DEFAULT_BASE
  const stream = body.stream !== false // 默认流式
  const payload = { messages, stream }
  if (env && env.AI_SEARCH_MODEL) payload.model = env.AI_SEARCH_MODEL

  const headers = { 'Content-Type': 'application/json' }
  const key = env && env.AI_SEARCH_KEY
  if (key) headers['x-ai-search-api-key'] = key

  let upstream
  try {
    upstream = await fetch(base, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    })
  } catch (err) {
    return json({ ok: false, error: `上游请求失败：${err.message}` }, 502)
  }

  // 上游非 2xx：读出错误文本，以 JSON 回给前端（前端 fetch 收到非 ok 时解析）
  if (!upstream.ok || !upstream.body) {
    const text = await upstream.text().catch(() => '')
    let detail = text
    try { detail = JSON.parse(text).error || text } catch { /* 保留原始文本 */ }
    return json({ ok: false, error: `上游返回 ${upstream.status}：${String(detail).slice(0, 200)}` }, upstream.status)
  }

  // 流式：直接透传上游 SSE 响应体，仅覆写缓存与缓冲相关头
  const respHeaders = new Headers()
  const ct = upstream.headers.get('content-type')
  respHeaders.set('Content-Type', ct || 'text/event-stream; charset=utf-8')
  respHeaders.set('Cache-Control', 'no-store')
  respHeaders.set('X-Accel-Buffering', 'no')
  return new Response(upstream.body, { status: 200, headers: respHeaders })
}
