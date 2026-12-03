/**
 * LLM 请求 / 响应落库（MySQL via Hyperdrive）
 *
 * 每次 chatOnce 调用都会写入一条 catalyst_llm_log：
 * - request  完整请求体（messages / tools / 采样参数，不含鉴权头与密钥）
 * - response 正文、思考过程、工具调用、finish、usage
 * - 失败请求同样记录，error 截断到 500 字符
 *
 * 写库失败只记日志，绝不影响分析主流程。
 */
import { createConnection } from 'mysql2/promise'
import { connectionOptions } from '../kline.js'

const CREATE_SQL =
  'CREATE TABLE IF NOT EXISTS catalyst_llm_log (' +
  'id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,' +
  'task_id VARCHAR(36) NULL,' +
  'event_key VARCHAR(96) NULL,' +
  'stage VARCHAR(64) NULL,' +
  'channel_index SMALLINT NOT NULL DEFAULT 0,' +
  'attempt SMALLINT NOT NULL DEFAULT 0,' +
  'round SMALLINT NOT NULL DEFAULT 0,' +
  'model VARCHAR(120) NULL,' +
  'endpoint VARCHAR(255) NULL,' +
  'status VARCHAR(16) NOT NULL,' +
  'http_status INT NULL,' +
  'finish VARCHAR(32) NULL,' +
  'duration_ms INT NULL,' +
  'prompt_tokens INT NULL,' +
  'completion_tokens INT NULL,' +
  'request LONGTEXT NULL,' +
  'response LONGTEXT NULL,' +
  'reasoning LONGTEXT NULL,' +
  'error VARCHAR(500) NULL,' +
  'created_at DATETIME NOT NULL,' +
  'KEY ix_llm_log_event (event_key, created_at),' +
  'KEY ix_llm_log_task (task_id),' +
  'KEY ix_llm_log_created (created_at)' +
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci'

const MAX_TEXT = 200000
let tableReady = null

function bjNow() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ')
}

function clip(value, max = MAX_TEXT) {
  if (value == null) return null
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  if (text == null) return null
  return text.length > max ? text.slice(0, max) + '…[truncated]' : text
}

function ensureTable(conn) {
  if (!tableReady) {
    tableReady = conn.query(CREATE_SQL).catch((err) => {
      tableReady = null
      throw err
    })
  }
  return tableReady
}

async function withLogDb(env, fn) {
  const opts = connectionOptions(env)
  if (!opts) throw new Error('未配置数据库连接')
  const conn = await createConnection(opts)
  try {
    await ensureTable(conn)
    return await fn(conn)
  } finally {
    try { await conn.end() } catch { /* 忽略 */ }
  }
}

/**
 * 写入一条 LLM 调用记录。
 * @param {object} env
 * @param {object} entry { taskId,eventKey,stage,channelIndex,attempt,round,model,endpoint,status,httpStatus,finish,durationMs,usage,request,response,reasoning,error }
 * @returns {Promise<boolean>} 未配置数据库或写入失败返回 false
 */
export async function insertLlmLog(env, entry) {
  try {
    await withLogDb(env, async (conn) => {
      const usage = entry.usage || {}
      await conn.query(
        'INSERT INTO catalyst_llm_log (task_id, event_key, stage, channel_index, attempt, round, model, endpoint, status, http_status, finish, duration_ms, prompt_tokens, completion_tokens, request, response, reasoning, error, created_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          String(entry.taskId || '').slice(0, 36) || null,
          String(entry.eventKey || '').slice(0, 96) || null,
          String(entry.stage || '').slice(0, 64) || null,
          Number(entry.channelIndex) || 0,
          Number(entry.attempt) || 0,
          Number(entry.round) || 0,
          String(entry.model || '').slice(0, 120) || null,
          String(entry.endpoint || '').slice(0, 255) || null,
          String(entry.status || 'unknown').slice(0, 16),
          entry.httpStatus != null && Number.isFinite(Number(entry.httpStatus)) ? Number(entry.httpStatus) : null,
          String(entry.finish || '').slice(0, 32) || null,
          Number.isFinite(Number(entry.durationMs)) ? Math.round(Number(entry.durationMs)) : null,
          Number.isFinite(Number(usage.promptTokens)) ? Number(usage.promptTokens) : null,
          Number.isFinite(Number(usage.completionTokens)) ? Number(usage.completionTokens) : null,
          clip(entry.request),
          clip(entry.response),
          clip(entry.reasoning),
          String(entry.error || '').slice(0, 500) || null,
          bjNow(),
        ],
      )
    })
    return true
  } catch (err) {
    console.warn('[llm-log] 写入失败: ' + String((err && err.message) || err).slice(0, 200))
    return false
  }
}

function numOrNull(value) {
  return value == null ? null : Number(value)
}

function rowToLog(r) {
  const out = {
    id: Number(r.id),
    taskId: r.task_id || '',
    eventKey: r.event_key || '',
    stage: r.stage || '',
    channelIndex: Number(r.channel_index) || 0,
    attempt: Number(r.attempt) || 0,
    round: Number(r.round) || 0,
    model: r.model || '',
    endpoint: r.endpoint || '',
    status: r.status || '',
    httpStatus: numOrNull(r.http_status),
    finish: r.finish || '',
    durationMs: numOrNull(r.duration_ms),
    promptTokens: numOrNull(r.prompt_tokens),
    completionTokens: numOrNull(r.completion_tokens),
    error: r.error || '',
    createdAt: String(r.created_at || ''),
    requestChars: numOrNull(r.request_chars),
    responseChars: numOrNull(r.response_chars),
  }
  if (r.request != null) out.request = String(r.request)
  if (r.response != null) out.response = String(r.response)
  if (r.reasoning != null) out.reasoning = String(r.reasoning)
  return out
}

const LOG_STATUSES = new Set(['done', 'error'])

/** 请求记录列表（不含完整请求/响应正文，只带字符数），按 id 倒序 */
export async function listLlmLogs(env, options = {}) {
  const limit = Math.min(200, Math.max(1, Number(options.limit) || 50))
  const offset = Math.max(0, Number(options.offset) || 0)
  const where = []
  const params = []
  const status = String(options.status || '')
  if (LOG_STATUSES.has(status)) { where.push('status=?'); params.push(status) }
  if (options.taskId) { where.push('task_id=?'); params.push(String(options.taskId).slice(0, 36)) }
  if (options.eventKey) { where.push('event_key=?'); params.push(String(options.eventKey).slice(0, 96)) }
  const q = String(options.q || '').trim()
  if (q) {
    const like = '%' + q.slice(0, 60) + '%'
    where.push('(event_key LIKE ? OR task_id LIKE ? OR model LIKE ?)')
    params.push(like, like, like)
  }
  const clause = where.length ? ' WHERE ' + where.join(' AND ') : ''
  params.push(limit + 1, offset)
  return withLogDb(env, async (conn) => {
    const [rows] = await conn.query(
      'SELECT id, task_id, event_key, stage, channel_index, attempt, round, model, endpoint, status, http_status, finish, duration_ms, prompt_tokens, completion_tokens, error, created_at, ' +
      'CHAR_LENGTH(request) AS request_chars, CHAR_LENGTH(response) AS response_chars ' +
      'FROM catalyst_llm_log' + clause + ' ORDER BY id DESC LIMIT ? OFFSET ?',
      params,
    )
    const hasMore = rows.length > limit
    return { logs: rows.slice(0, limit).map(rowToLog), hasMore, limit, offset }
  })
}

/** 单条请求记录（含完整 request / response / reasoning） */
export async function getLlmLog(env, id) {
  return withLogDb(env, async (conn) => {
    const [rows] = await conn.query('SELECT * FROM catalyst_llm_log WHERE id=? LIMIT 1', [Number(id)])
    return rows.length ? rowToLog(rows[0]) : null
  })
}
