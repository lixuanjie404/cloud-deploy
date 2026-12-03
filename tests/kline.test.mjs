import test from 'node:test'
import assert from 'node:assert/strict'
import { handleKlineRequest } from '../workers/kline.js'

function request (path) {
  return handleKlineRequest(new Request('https://example.test' + path), {}, new URL('https://example.test' + path))
}

test('数据库未配置时回退东方财富日线', async () => {
  const originalFetch = globalThis.fetch
  let target = ''
  globalThis.fetch = async (url) => {
    target = String(url)
    return Response.json({ data: { name: '中航光电', klines: [
      '2026-12-02,35.5,36,36.2,35.2,1000,3580000',
      '2026-12-03,36,36.5,37,35.9,1200,4380000',
    ] } })
  }
  try {
    const response = await request('/api/kline/002179?days=120&adjust=raw')
    const body = await response.json()
    assert.equal(response.status, 200)
    assert.equal(body.ok, true)
    assert.equal(body.source, 'eastmoney')
    assert.equal(body.count, 2)
    assert.equal(body.latest.close, 36.5)
    assert.equal(body.latest.changePct, 1.39)
    assert.match(target, /secid=0\.002179/)
    assert.match(target, /fqt=0/)
    assert.match(target, /lmt=120/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('前复权回退使用 fqt=2', async () => {
  const originalFetch = globalThis.fetch
  let target = ''
  globalThis.fetch = async (url) => {
    target = String(url)
    return Response.json({ data: { klines: ['2026-12-03,36,37,35.9,36.5,1200,4380000'] } })
  }
  try {
    const response = await request('/api/kline/002179?adjust=hfq')
    assert.equal(response.status, 200)
    assert.match(target, /fqt=2/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('上游失败重试后返回 502，不伪装成无数据 404', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    throw new Error('Network connection lost')
  }
  try {
    const response = await request('/api/kline/002179')
    const body = await response.json()
    assert.equal(response.status, 502)
    assert.equal(calls, 3)
    assert.equal(body.ok, false)
    assert.match(body.error, /稍后重试/)
  } finally {
    globalThis.fetch = originalFetch
  }
})
