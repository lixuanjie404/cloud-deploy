import test from 'node:test'
import assert from 'node:assert/strict'
import { shouldSync, isStaleLock, THROTTLE_HOURS } from '../scripts/sync-launcher.mjs'

const NOW = Date.parse('2026-12-03T12:00:00.000Z')
const HOUR = 3600 * 1000

test('shouldSync 无成功记录时触发', () => {
  assert.equal(shouldSync(null, NOW), true)
  assert.equal(shouldSync({}, NOW), true)
  assert.equal(shouldSync({ lastSuccessAt: 'bad' }, NOW), true)
})

test('shouldSync 节流窗口内跳过、超窗触发', () => {
  const recent = { lastSuccessAt: new Date(NOW - 5 * HOUR).toISOString() }
  assert.equal(shouldSync(recent, NOW), false)
  const boundary = { lastSuccessAt: new Date(NOW - THROTTLE_HOURS * HOUR).toISOString() }
  assert.equal(shouldSync(boundary, NOW), true)
  const stale = { lastSuccessAt: new Date(NOW - 7 * HOUR).toISOString() }
  assert.equal(shouldSync(stale, NOW), true)
})

test('isStaleLock 识别无效锁', () => {
  assert.equal(isStaleLock(null, NOW), true)
  assert.equal(isStaleLock({ pid: 0, startedAt: new Date(NOW).toISOString() }, NOW), true)
  assert.equal(isStaleLock({ pid: 123, startedAt: 'bad' }, NOW), true)
  const tooOld = { pid: process.pid, startedAt: new Date(NOW - 11 * 60 * 1000).toISOString() }
  assert.equal(isStaleLock(tooOld, NOW), true)
})

test('isStaleLock 活动锁保留', () => {
  const active = { pid: process.pid, startedAt: new Date(NOW).toISOString() }
  assert.equal(isStaleLock(active, NOW), false)
})
