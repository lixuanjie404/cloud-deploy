/**
 * Worker 入口路由表
 *
 * 把原先 workers/index.js 中 18 段 if/else 分发抽成声明式表。
 * 表项顺序即匹配优先级；method 为 null 表示不限方法（放在具体 method 之后兜底）。
 * handle 统一签名 (ctx, match) => Response，ctx = { request, env, ctx, url }。
 */
import { handleDbRequest } from './db.js'
import { handleKlineRequest } from './kline.js'
import { handleIntradayRequest } from './intraday.js'
import { handleSuggestRequest } from './suggest.js'
import { handleChatRequest } from './chat.js'
import { handleFeatRequest } from './feat.js'
import { handleSectorShare, handleSectorRefresh } from './sector.js'
import { handleAnalyze, handleAnalyzeCache } from './analyze/index.mjs'
import { handleSubmitTask, handleListTasks, handleGetTask, handleDeleteTask } from './analyze/queue.mjs'
import { handleLlmLogs, handleLlmLogDetail } from './analyze/logs.mjs'
import { handlePush } from './push.js'
import { handleGetReport, handlePushReport } from './report/index.mjs'
import { handleEvents, handleImage } from './events.js'

// 适配器：把统一上下文还原成各 handler 原有的入参顺序，业务 handler 无需改动
const withUrl = (fn) => (c) => fn(c.request, c.env, c.url)
const withEnv = (fn) => (c) => fn(c.request, c.env)
const withCtx = (fn) => (c) => fn(c.request, c.env, c.ctx)
const withUrlOnly = (fn) => (c) => fn(c.request, c.url)
export const decodeParam = (s) => decodeURIComponent(s)
const withId = (fn) => (c, m) => fn(c.request, c.env, decodeParam(m[1]))

/**
 * 路由表。顺序即优先级：精确 / 前缀 / 动态段按原 if/else 的先后排列。
 * method 为 null 时匹配任意方法，需排在同路径的具体 method 之后。
 */
export const routes = [
  // MySQL 只读接口
  { method: null, pattern: /^\/api\/db\//, handle: withUrl(handleDbRequest) },
  // 个股 K 线
  { method: null, pattern: /^\/api\/kline\//, handle: withUrl(handleKlineRequest) },
  // 分时量能
  { method: null, pattern: /^\/api\/intraday\//, handle: withUrl(handleIntradayRequest) },
  // 标的检索
  { method: null, pattern: /^\/api\/suggest/, handle: withUrlOnly(handleSuggestRequest) },
  // AI 搜索问答（流式透传 Cloudflare AI Search chat/completions）
  { method: null, pattern: /^\/api\/chat$/, handle: (c) => handleChatRequest(c.request, c.env) },
  // 辨识度因子
  { method: null, pattern: /^\/api\/feat\//, handle: (c) => handleFeatRequest(c.request, c.env, c.url, c.ctx) },

  // 行业/概念板块成交额占比（精确 + /dates 共用同一 handler；/refresh 不在此列）
  { method: null, pattern: /^\/api\/sector-share(?:\/dates)?$/, handle: withUrl(handleSectorShare) },
  { method: null, pattern: /^\/api\/sector-share\/refresh$/, handle: withUrl(handleSectorRefresh) },

  // 催化推演：事件源 / 钉钉图片
  { method: null, pattern: /^\/api\/catalyst\/events$/, handle: withUrl(handleEvents) },
  { method: null, pattern: /^\/api\/catalyst\/image$/, handle: withUrl(handleImage) },

  // 催化推演：模型请求记录（列表在精确路径，详情在动态段）
  { method: null, pattern: /^\/api\/analyze\/logs$/, handle: withUrl(handleLlmLogs) },
  { method: null, pattern: /^\/api\/analyze\/logs\/(.+)$/, handle: withId(handleLlmLogDetail) },

  // 催化推演：异步任务队列（POST 提交优先；/tasks/:id 的 DELETE 优先于读取）
  { method: 'POST', pattern: /^\/api\/analyze\/tasks$/, handle: withCtx(handleSubmitTask) },
  { method: null, pattern: /^\/api\/analyze\/tasks$/, handle: withUrl(handleListTasks) },
  { method: 'DELETE', pattern: /^\/api\/analyze\/tasks\/(.+)$/, handle: withId(handleDeleteTask) },
  { method: null, pattern: /^\/api\/analyze\/tasks\/(.+)$/, handle: withId(handleGetTask) },

  // 调试：检查 Queue binding 与数据库变量注入状态
  { method: null, pattern: /^\/api\/debug\/bindings$/, handle: (c) => {
    const env = c.env
    return Response.json({
      hasQueue: !!env.catalyst_analysis_queue,
      queueType: typeof env.catalyst_analysis_queue,
      hasHyperdrive: !!env.HYPERDRIVE,
      mysql: {
        host: env.MYSQL_HOST != null ? 'set' : 'MISSING',
        port: env.MYSQL_PORT || '',
        user: env.MYSQL_USERNAME != null ? 'set' : 'MISSING',
        database: env.MYSQL_DATABASE || '',
        sslMode: env.MYSQL_SSL_MODE || '',
        password: env.MYSQL_PASSWORD != null ? 'set' : 'MISSING',
      },
      dbKeys: Object.keys(env).filter((k) => k.startsWith('MYSQL_') || k.startsWith('DB_')),
    })
  } },

  // 催化推演：缓存查询 / 同步分析（精确，避免吞掉上面的子路径）
  { method: null, pattern: /^\/api\/analyze\/cache$/, handle: withEnv(handleAnalyzeCache) },
  { method: null, pattern: /^\/api\/analyze$/, handle: withCtx(handleAnalyze) },

  // 收盘日报 / 钉钉群机器人推送
  { method: null, pattern: /^\/api\/report$/, handle: withUrl(handleGetReport) },
  { method: null, pattern: /^\/api\/report\/push$/, handle: withUrl(handlePushReport) },
  { method: null, pattern: /^\/api\/push$/, handle: withEnv(handlePush) },

  // 调试静态路由
  { method: null, pattern: /^\/message$/, handle: () => new Response('Hello, World!') },
  { method: null, pattern: /^\/random$/, handle: () => new Response(crypto.randomUUID()) },
  { method: null, pattern: /^(?:\/test|\/uuid)$/, handle: () => new Response(crypto.randomUUID()) },
]

/**
 * 按路径 + 方法匹配路由。
 * @returns {{handle:Function, params:RegExpMatchArray}|null}
 */
export function matchRoute(path, method) {
  for (const route of routes) {
    if (route.method && route.method !== method) continue
    const match = route.pattern.exec(path)
    if (match) return { handle: route.handle, params: match }
  }
  return null
}

export const PROXY_PREFIX = '/api/'
// 上游已由 duanxianxia.cn 迁移到 api.duanxianxia.com（.cn 全域 403，含根路径）
export const PROXY_TARGET = 'https://api.duanxianxia.com'

/** 不转发给上游的请求头：Host/Content-Length 由运行时按目标地址与 body 重算；
 *  Origin/Referer 是本站（workers.dev）的，传给上游会带着跨源身份，可能被上游拒绝 */
const PROXY_DROP_HEADERS = ['host', 'content-length', 'connection', 'origin', 'referer']

/** 未命中路由时：/api/ 前缀转发到上游，其余 404 */
export async function proxyFallback(c) {
  if (!c.url.pathname.startsWith(PROXY_PREFIX)) {
    return new Response('Not Found', { status: 404 })
  }
  const method = c.request.method
  const headers = new Headers(c.request.headers)
  for (const name of PROXY_DROP_HEADERS) headers.delete(name)
  const upstream = await fetch(PROXY_TARGET + c.url.pathname + c.url.search, {
    method,
    body: method === 'GET' || method === 'HEAD' ? undefined : c.request.body,
    headers,
  })
  const text = await upstream.text()
  let data
  try { data = JSON.parse(text) } catch { data = undefined }
  const resp = data !== undefined
    ? Response.json(data, { status: upstream.status })
    : new Response(text, {
      status: upstream.status,
      headers: { 'Content-Type': upstream.headers.get('content-type') || 'text/plain; charset=utf-8' },
    })
  // 只给 GET 加长缓存：上游行情/榜单接口多为 POST，实时数据不能被浏览器或中间层缓存
  resp.headers.set('Cache-Control', method === 'GET' ? 'public, max-age=1800, s-maxage=1800' : 'no-store')
  return resp
}
