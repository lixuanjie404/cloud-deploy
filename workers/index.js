/**
 * Welcome to Cloudflare Workers! This is your first worker.
 *
 * - Run `npm run dev` in your terminal to start a development server
 * - Open a browser tab at http://localhost:8787/ to see your worker in action
 * - Run `npm run deploy` to publish your worker
 *
 * Learn more at https://developers.cloudflare.com/workers/
 */

import { handleDbRequest } from './db.js'
import { handleKlineRequest } from './kline.js'
import { handleIntradayRequest } from './intraday.js'
import { handleSuggestRequest } from './suggest.js'
import { handleFeatRequest } from './feat.js'
import { handleSectorShare, handleSectorRefresh } from './sector.js'
import { handleAnalyze, handleAnalyzeCache } from './analyze/index.mjs'
import { handleSubmitTask, handleListTasks, handleGetTask, handleDeleteTask, runTaskFromQueue } from './analyze/queue.mjs'
import { handleLlmLogs, handleLlmLogDetail } from './analyze/logs.mjs'
import { handlePush } from './push.js'
import { handleGetReport, handlePushReport } from './report/index.mjs'
import { handleEvents, handleImage } from './events.js'
import { scheduled as cronScheduled } from './cron.js'

const dxxHost = 'https://duanxianxia.cn'

// 更新路由定义
const routes = [
  { path: '/api/', target: dxxHost },
]

export default {
  // 定时批量拉取日线落表；读接口只读，催化分析异步补拉除外
  async scheduled (controller, env, ctx) {
    return cronScheduled(controller, env, ctx)
  },

  /** Queue consumer: 执行催化分析任务（不受 ctx.waitUntil 时间限制） */
  async queue (batch, env) {
    return runTaskFromQueue(batch, env)
  },

  async fetch (request, env, ctx) {
    const url = new URL(request.url)

    // MySQL 只读接口独立处理，不进入下面的代理逻辑
    if (url.pathname.startsWith('/api/db/')) {
      return handleDbRequest(request, env, url)
    }

    // 个股 K 线（仅 index 页面的单入口使用）
    if (url.pathname.startsWith('/api/kline/')) {
      return handleKlineRequest(request, env, url)
    }

    // 分时量能（今日进度 · 量）
    if (url.pathname.startsWith('/api/intraday/')) {
      return handleIntradayRequest(request, env, url)
    }

    // 标的检索（名称首字母 / 中文 / 代码前缀，仅 A 股；走势弹窗选标的用）
    if (url.pathname.startsWith('/api/suggest')) {
      return handleSuggestRequest(request, url)
    }

    // 辨识度因子（K 线类现拉现算，只读）
    if (url.pathname.startsWith('/api/feat/')) {
      return handleFeatRequest(request, env, url, ctx)
    }

    // 行业/概念板块成交额占比（每日 17:30 Cron 回补落表，只读）
    if (url.pathname === '/api/sector-share' || url.pathname === '/api/sector-share/dates') {
      return handleSectorShare(request, env, url)
    }
    // 手动触发回补（登录 token 鉴权，运维用）
    if (url.pathname === '/api/sector-share/refresh') {
      return handleSectorRefresh(request, env, url)
    }

    // 催化推演：事件源（钉钉从库/新华实时）
    if (url.pathname === '/api/catalyst/events') {
      return handleEvents(request, env, url)
    }
    // 催化推演：钉钉图片（从 MySQL BLOB 出图）
    if (url.pathname === '/api/catalyst/image') {
      return handleImage(request, env, url)
    }

    // 催化推演：模型请求 / 响应记录（只读）
    if (url.pathname === '/api/analyze/logs') {
      return handleLlmLogs(request, env, url)
    }
    if (url.pathname.startsWith('/api/analyze/logs/')) {
      return handleLlmLogDetail(request, env, decodeURIComponent(url.pathname.slice('/api/analyze/logs/'.length)))
    }

    // 催化推演：异步多阶分析任务队列（提交 / 列表 / 单任务详情）
    if (url.pathname === '/api/analyze/tasks') {
      return request.method === 'POST'
        ? handleSubmitTask(request, env, ctx)
        : handleListTasks(request, env, url)
    }
    if (url.pathname.startsWith('/api/analyze/tasks/')) {
      const taskId = decodeURIComponent(url.pathname.slice('/api/analyze/tasks/'.length))
      return request.method === 'DELETE'
        ? handleDeleteTask(request, env, taskId)
        : handleGetTask(request, env, taskId)
    }

    // 调试：检查 Queue binding
    if (url.pathname === '/api/debug/bindings') {
      return Response.json({
        hasQueue: !!env.catalyst_analysis_queue,
        queueType: typeof env.catalyst_analysis_queue,
        hasHyperdrive: !!env.HYPERDRIVE,
      })
    }

    // 催化推演：只读分析缓存查询（点击事件源时命中即展示历史结果，不触发分析）
    if (url.pathname === '/api/analyze/cache') {
      return handleAnalyzeCache(request, env)
    }

    // 催化推演：AI 多阶分析（同步接口，保留兼容；命中标的后 ctx.waitUntil 异步补拉日K入库）
    if (url.pathname === '/api/analyze') {
      return handleAnalyze(request, env, ctx)
    }

    // 收盘日报：读某日 / 最新日报（只读）；手动生成或重推（登录 token 鉴权，运维用）
    if (url.pathname === '/api/report') {
      return handleGetReport(request, env, url)
    }
    if (url.pathname === '/api/report/push') {
      return handlePushReport(request, env, url)
    }

    // 催化推演：钉钉群机器人推送（上云）
    if (url.pathname === '/api/push') {
      return handlePush(request, env)
    }

    switch (url.pathname) {
      case '/message':
        return new Response('Hello, World!')
      case '/random':
        return new Response(crypto.randomUUID())
      case '/test':
      case '/uuid':
        debugger;
        return new Response(crypto.randomUUID())
      default:
        // 查找匹配的路由
        const matchedRoute = routes.find(route =>
          url.pathname.startsWith(route.path)
        )

        if (matchedRoute) {
          // 转发请求
          const response = await fetch(dxxHost + url.pathname, {
            method: request.method,
            body: request.body,
            headers: request.header
          })
          const data = await response.json()
          // debugger;

          let resp = Response.json(data)

          let cacheDuration = 1800;
          resp.headers.set('Cache-Control', `public, max-age=${cacheDuration}, s-maxage=${cacheDuration}`)
          return resp;
        } else {
          // 没有匹配的路由返回404
          return new Response('Not Found', { status: 404 })
        }
    }
  },
}
