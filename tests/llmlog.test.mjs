import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CREATE_SQL,
  INSERT_COLUMNS,
  INSERT_SQL,
  SESSION_NAME_MAX,
  resolveSessionName,
  rowToLog,
} from '../workers/analyze/llmlog.mjs'

test('resolveSessionName：优先 sessionName，兼容 name 简写', () => {
  assert.equal(resolveSessionName({ sessionName: '半导体国产替代', name: '旧名' }), '半导体国产替代')
  assert.equal(resolveSessionName({ name: '收盘日报 12-20' }), '收盘日报 12-20')
  assert.equal(resolveSessionName({ sessionName: '', name: '兜底名' }), '兜底名')
})

test('resolveSessionName：空值返回 null，超长截断到列宽', () => {
  assert.equal(resolveSessionName({}), null)
  assert.equal(resolveSessionName({ sessionName: '   ' }), null)
  assert.equal(resolveSessionName({ sessionName: undefined }), null)
  const long = '字'.repeat(200)
  const clipped = resolveSessionName({ sessionName: long })
  assert.equal(clipped.length, SESSION_NAME_MAX)
  assert.ok(clipped.startsWith('字'.repeat(10)))
})

test('rowToLog：session_name 映射为 sessionName', () => {
  const log = rowToLog({
    id: '7',
    session_name: '宏观策略 · 降准',
    event_title: '消息标题：某事件',
    stage: 'route',
    status: 'done',
    created_at: '2026-12-20 18:10:00',
  })
  assert.equal(log.sessionName, '宏观策略 · 降准')
  assert.equal(log.eventTitle, '消息标题：某事件')
  // 老记录没有该列时为空串，前端回退到 eventTitle
  assert.equal(rowToLog({ id: '8' }).sessionName, '')
})

test('建表 SQL 含 session_name 列，且索引可按会话简称过滤', () => {
  assert.match(CREATE_SQL, /session_name VARCHAR\(120\) NULL/)
  assert.match(CREATE_SQL, /KEY ix_llm_log_name \(session_name\)/)
})

test('INSERT 语句的列数与占位符数一致（列名漏写会直接抛 SQL 错）', () => {
  const placeholders = (INSERT_SQL.match(/\?/g) || []).length
  assert.equal(INSERT_COLUMNS.length, 22)
  assert.equal(placeholders, INSERT_COLUMNS.length)
  // session_name 必须出现在列清单里，且位置与行值顺序对应
  assert.ok(INSERT_COLUMNS.includes('session_name'))
  assert.equal(INSERT_COLUMNS.indexOf('session_name'), INSERT_COLUMNS.indexOf('event_title') + 1)
})
