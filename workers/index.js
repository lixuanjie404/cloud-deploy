/**
 * Cloudflare Worker 入口：仅保留 scheduled / queue / fetch 三个运行时钩子。
 * 路由分发见 routes.mjs（声明式路由表），业务 handler 保持在各自模块中。
 */
import { matchRoute, proxyFallback } from './routes.mjs'
import { runTaskFromQueue } from './analyze/queue.mjs'
import { scheduled as cronScheduled } from './cron.js'

export default {
  // 定时批量拉取日线落表；读接口只读，催化分析异步补拉除外
  async scheduled (controller, env, ctx) {
    return cronScheduled(controller, env, ctx)
  },

  // Queue consumer: 执行催化分析任务（不受 ctx.waitUntil 时间限制）
  async queue (batch, env) {
    return runTaskFromQueue(batch, env)
  },

  async fetch (request, env, ctx) {
    const url = new URL(request.url)
    const hit = matchRoute(url.pathname, request.method)
    if (!hit) {
      return proxyFallback({ request, env, ctx, url })
    }
    return hit.handle({ request, env, ctx, url }, hit.params)
  },
}
