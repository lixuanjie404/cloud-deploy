/**
 * 模型请求记录查询接口
 *
 * GET /api/analyze/logs?status=done|error&q=&limit=50&offset=0
 * GET /api/analyze/logs/:id
 *
 * 列表只返回元信息与请求/响应字符数；详情才带完整 request / response / reasoning。
 */
import { listLlmLogs, getLlmLog } from './llmlog.mjs'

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

export async function handleLlmLogs(request, env, url) {
  if (request.method !== 'GET') return json({ ok: false, error: '仅支持 GET' }, 405)
  try {
    const result = await listLlmLogs(env, {
      limit: url.searchParams.get('limit'),
      offset: url.searchParams.get('offset'),
      status: url.searchParams.get('status'),
      taskId: url.searchParams.get('taskId'),
      sessionId: url.searchParams.get('sessionId'),
      eventKey: url.searchParams.get('eventKey'),
      q: url.searchParams.get('q'),
    })
    return json({ ok: true, ...result })
  } catch (err) {
    return json({ ok: false, error: String((err && err.message) || err).slice(0, 300) }, 500)
  }
}

export async function handleLlmLogDetail(request, env, id) {
  if (request.method !== 'GET') return json({ ok: false, error: '仅支持 GET' }, 405)
  if (!/^\d+$/.test(String(id))) return json({ ok: false, error: '非法记录 ID' }, 400)
  try {
    const log = await getLlmLog(env, id)
    if (!log) return json({ ok: false, error: '记录不存在' }, 404)
    return json({ ok: true, log })
  } catch (err) {
    return json({ ok: false, error: String((err && err.message) || err).slice(0, 300) }, 500)
  }
}
