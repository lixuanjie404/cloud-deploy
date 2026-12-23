import test from 'node:test'
import assert from 'node:assert/strict'
import { routes, matchRoute, proxyFallback, decodeParam, PROXY_PREFIX, PROXY_TARGET } from '../workers/routes.mjs'

function routeBy(patternSource, method = null) {
  return routes.find((r) => r.pattern.source === patternSource && r.method === method)
}

test('精确路由命中', () => {
  const hit = matchRoute('/api/analyze', 'GET')
  assert.ok(hit)
  assert.equal(hit.handle, routeBy(/^\/api\/analyze$/.source).handle)
})

test('前缀路由命中', () => {
  const hit = matchRoute('/api/db/query', 'POST')
  assert.ok(hit)
  assert.equal(hit.handle, routeBy(/^\/api\/db\//.source).handle)
})

test('方法区分：/api/analyze/tasks 的 POST 与 GET 走不同 handler', () => {
  const post = matchRoute('/api/analyze/tasks', 'POST')
  const get = matchRoute('/api/analyze/tasks', 'GET')
  assert.equal(post.handle, routeBy(/^\/api\/analyze\/tasks$/.source, 'POST').handle)
  assert.equal(get.handle, routeBy(/^\/api\/analyze\/tasks$/.source, null).handle)
  assert.notEqual(post.handle, get.handle)
})

test('方法区分：tasks/:id 的 DELETE 优先于读取', () => {
  const del = matchRoute('/api/analyze/tasks/t1', 'DELETE')
  const get = matchRoute('/api/analyze/tasks/t1', 'GET')
  assert.equal(del.handle, routeBy(/^\/api\/analyze\/tasks\/(.+)$/.source, 'DELETE').handle)
  assert.equal(get.handle, routeBy(/^\/api\/analyze\/tasks\/(.+)$/.source, null).handle)
})

test('动态段捕获原文，decodeParam 负责解码', () => {
  const hit = matchRoute('/api/analyze/tasks/abc%20def', 'DELETE')
  assert.equal(hit.params[1], 'abc%20def')
  assert.equal(decodeParam(hit.params[1]), 'abc def')
})

test('路由优先级：子路径不被 /api/analyze 精确路由吞掉', () => {
  for (const path of ['/api/analyze/tasks', '/api/analyze/cache', '/api/analyze/logs']) {
    const hit = matchRoute(path, 'GET')
    assert.notEqual(hit.handle, routeBy(/^\/api\/analyze$/.source).handle, path)
  }
})

test('路由优先级：sector-share/refresh 不被 sector-share 通配命中', () => {
  const hit = matchRoute('/api/sector-share/refresh', 'GET')
  assert.equal(hit.handle, routeBy(/^\/api\/sector-share\/refresh$/.source).handle)
})

test('静态调试路由', () => {
  for (const path of ['/random', '/message', '/test', '/uuid']) {
    assert.equal(matchRoute(path, 'GET').handle().status, 200, path)
  }
})

test('未命中：非 /api/ 路径返回 404', async () => {
  const res = await proxyFallback({
    request: new Request('https://x.test/nope'),
    url: new URL('https://x.test/nope'),
  })
  assert.equal(res.status, 404)
})

test('代理兜底：转发 /api/ 前缀并透传 headers，设置缓存头', async () => {
  const originalFetch = globalThis.fetch
  let captured
  globalThis.fetch = async (target, init) => {
    captured = { target, init }
    return Response.json({ ok: true })
  }
  try {
    const request = new Request('https://x.test/api/foo', { headers: { 'X-Token': 'abc' } })
    const res = await proxyFallback({ request, url: new URL('https://x.test/api/foo') })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })
    assert.equal(res.headers.get('Cache-Control'), 'public, max-age=1800, s-maxage=1800')
    assert.equal(captured.target, PROXY_TARGET + '/api/foo')
    // 验证原 index.js 的 request.header 拼写 bug 已修复
    assert.equal(captured.init.headers.get('X-Token'), 'abc')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('PROXY_PREFIX 常量正确', () => {
  assert.equal(PROXY_PREFIX, '/api/')
})

test('代理兜底：POST 表单转发 body 与 method，剥掉本站 Host/Origin/Referer，且不缓存', async () => {
  const originalFetch = globalThis.fetch
  let captured
  globalThis.fetch = async (target, init) => {
    captured = { target, init }
    return Response.json({ result: 'success' })
  }
  try {
    const request = new Request('https://stock.leesamjay.workers.dev/api/getLiveByStrong', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Origin: 'https://stock.leesamjay.workers.dev',
        Referer: 'https://stock.leesamjay.workers.dev/',
        Host: 'stock.leesamjay.workers.dev',
      },
      body: 'platetype=strong&platelist=',
    })
    const res = await proxyFallback({ request, url: new URL(request.url) })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { result: 'success' })
    assert.equal(res.headers.get('Cache-Control'), 'no-store')
    assert.equal(captured.target, PROXY_TARGET + '/api/getLiveByStrong')
    assert.equal(captured.init.method, 'POST')
    assert.equal(await new Response(captured.init.body).text(), 'platetype=strong&platelist=')
    assert.equal(captured.init.headers.get('Content-Type'), 'application/x-www-form-urlencoded; charset=UTF-8')
    assert.equal(captured.init.headers.get('Origin'), null)
    assert.equal(captured.init.headers.get('Referer'), null)
    assert.equal(captured.init.headers.get('Host'), null)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('代理兜底：上游非 JSON 响应原样透传状态码与正文', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('<html>error</html>', { status: 502, headers: { 'Content-Type': 'text/html' } })
  try {
    const request = new Request('https://x.test/api/foo')
    const res = await proxyFallback({ request, url: new URL(request.url) })
    assert.equal(res.status, 502)
    assert.equal(await res.text(), '<html>error</html>')
  } finally {
    globalThis.fetch = originalFetch
  }
})
