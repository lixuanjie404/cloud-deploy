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

export const CREATE_SQL =
  'CREATE TABLE IF NOT EXISTS catalyst_llm_log (' +
  'id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,' +
  'task_id VARCHAR(36) NULL,' +
  'session_id VARCHAR(36) NULL,' +
  'event_key VARCHAR(96) NULL,' +
  'event_title VARCHAR(200) NULL,' +
  'session_name VARCHAR(120) NULL,' +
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
  'KEY ix_llm_log_session (session_id, created_at),' +
  'KEY ix_llm_log_name (session_name),' +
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
    tableReady = (async () => {
      await conn.query(CREATE_SQL)
      // 已存在的表补列/补索引；重复视为成功，保证线上平滑升级
      try {
        await conn.query('ALTER TABLE catalyst_llm_log ADD COLUMN session_id VARCHAR(36) NULL')
      } catch (err) {
        if (!/duplicate column/i.test(String((err && err.message) || err))) throw err
      }
      try {
        await conn.query('ALTER TABLE catalyst_llm_log ADD COLUMN event_title VARCHAR(200) NULL')
      } catch (err) {
        if (!/duplicate column/i.test(String((err && err.message) || err))) throw err
      }
      // 会话简称（logContext.name）：列表第一列直接展示，无需从请求体回读
      try {
        await conn.query('ALTER TABLE catalyst_llm_log ADD COLUMN session_name VARCHAR(120) NULL')
      } catch (err) {
        if (!/duplicate column/i.test(String((err && err.message) || err))) throw err
      }
      try {
        await conn.query('ALTER TABLE catalyst_llm_log ADD INDEX ix_llm_log_session (session_id, created_at)')
      } catch (err) {
        if (!/duplicate key name|already exists/i.test(String((err && err.message) || err))) throw err
      }
      try {
        await conn.query('ALTER TABLE catalyst_llm_log ADD INDEX ix_llm_log_name (session_name)')
      } catch (err) {
        if (!/duplicate key name|already exists/i.test(String((err && err.message) || err))) throw err
      }
    })().catch((err) => {
      tableReady = null
      throw err
    })
  }
  return tableReady
}

async function withLogDb(env, fn) {
  const opts = connectionOptions(env)
  if (!opts) throw new Error('未配置数据库连接')
  // 直连模式返回 { uri, ssl, ... }：uri 必须作为 createConnection 首参，否则 mysql2 不认 uri 键（连到默认 localhost）
  const { uri, ...rest } = opts
  const conn = await (uri ? createConnection(uri, rest) : createConnection(opts))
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
 * @param {object} entry { taskId,sessionId,eventKey,eventTitle,sessionName,name,stage,channelIndex,attempt,round,model,endpoint,status,httpStatus,finish,durationMs,usage,request,response,reasoning,error }
 * @returns {Promise<number|false>} 新记录 id（供预写后 update）；未配置数据库或写入失败返回 false
 */
export async function insertLlmLog(env, entry) {
  try {
    return await withLogDb(env, async (conn) => {
      const usage = entry.usage || {}
      const [result] = await conn.query(
        INSERT_SQL,
        [
          String(entry.taskId || '').slice(0, 36) || null,
          String(entry.sessionId || '').slice(0, 36) || null,
          String(entry.eventKey || '').slice(0, 96) || null,
          String(entry.eventTitle || '').slice(0, 200) || null,
          resolveSessionName(entry),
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
      return result.insertId
    })
  } catch (err) {
    console.warn('[llm-log] 写入失败: ' + String((err && err.message) || err).slice(0, 200))
    return false
  }
}

/**
 * 更新一条已预写的 pending 记录为最终状态（done / error）。
 * 请求发出前先 insert 完整请求体，拿到响应后再 update，保证长请求被运行时掐断时仍有报文可复现。
 * @param {number|false} id insertLlmLog 返回的 id；无效值直接跳过
 * @returns {Promise<boolean>} 是否更新成功
 */
export async function updateLlmLog(env, id, patch) {
  if (!id) return false
  try {
    await withLogDb(env, async (conn) => {
      const fields = []
      const values = []
      const set = (column, value) => { fields.push(column + '=?'); values.push(value) }
      if (patch.status !== undefined) set('status', String(patch.status).slice(0, 16))
      if (patch.httpStatus !== undefined) {
        set('http_status', patch.httpStatus != null && Number.isFinite(Number(patch.httpStatus)) ? Number(patch.httpStatus) : null)
      }
      if (patch.finish !== undefined) set('finish', String(patch.finish || '').slice(0, 32) || null)
      if (patch.durationMs !== undefined) {
        set('duration_ms', Number.isFinite(Number(patch.durationMs)) ? Math.round(Number(patch.durationMs)) : null)
      }
      const usage = patch.usage || {}
      if (usage.promptTokens !== undefined) set('prompt_tokens', Number.isFinite(Number(usage.promptTokens)) ? Number(usage.promptTokens) : null)
      if (usage.completionTokens !== undefined) set('completion_tokens', Number.isFinite(Number(usage.completionTokens)) ? Number(usage.completionTokens) : null)
      if (patch.response !== undefined) set('response', clip(patch.response))
      if (patch.reasoning !== undefined) set('reasoning', clip(patch.reasoning))
      if (patch.error !== undefined) set('error', String(patch.error || '').slice(0, 500) || null)
      if (!fields.length) return
      values.push(Number(id))
      await conn.query('UPDATE catalyst_llm_log SET ' + fields.join(',') + ' WHERE id=?', values)
    })
    return true
  } catch (err) {
    console.warn('[llm-log] 更新失败: ' + String((err && err.message) || err).slice(0, 200))
    return false
  }
}

export const INSERT_COLUMNS = [
  'task_id', 'session_id', 'event_key', 'event_title', 'session_name', 'stage',
  'channel_index', 'attempt', 'round', 'model', 'endpoint', 'status', 'http_status',
  'finish', 'duration_ms', 'prompt_tokens', 'completion_tokens', 'request',
  'response', 'reasoning', 'error', 'created_at',
]
// 占位符由列清单生成，加列时不必另改 VALUES，避免列数与占位符数不一致
export const INSERT_SQL =
  'INSERT INTO catalyst_llm_log (' + INSERT_COLUMNS.join(', ') + ') ' +
  'VALUES (' + INSERT_COLUMNS.map(() => '?').join(', ') + ')'

/** 会话简称的入库长度上限（与建表 VARCHAR(120) 一致） */
export const SESSION_NAME_MAX = 120

/** 从一条记录里取会话简称：优先 sessionName，为空时回退 name 简写，都没有返回 null */
export function resolveSessionName(entry) {
  const candidates = [entry && entry.sessionName, entry && entry.name]
  for (const item of candidates) {
    const text = String(item == null ? '' : item).trim().slice(0, SESSION_NAME_MAX)
    if (text) return text
  }
  return null
}

function numOrNull(value) {
  return value == null ? null : Number(value)
}

export function rowToLog(r) {
  const out = {
    id: Number(r.id),
    taskId: r.task_id || '',
    sessionId: r.session_id || '',
    eventKey: r.event_key || '',
    eventTitle: r.event_title || '',
    sessionName: r.session_name || '',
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

const LOG_STATUSES = new Set(['done', 'error', 'pending'])

/** 请求记录列表（不含完整请求/响应正文，只带字符数），按 id 倒序 */
export async function listLlmLogs(env, options = {}) {
  const limit = Math.min(200, Math.max(1, Number(options.limit) || 50))
  const offset = Math.max(0, Number(options.offset) || 0)
  const where = []
  const params = []
  const status = String(options.status || '')
  if (LOG_STATUSES.has(status)) { where.push('status=?'); params.push(status) }
  if (options.taskId) { where.push('task_id=?'); params.push(String(options.taskId).slice(0, 36)) }
  if (options.sessionId) { where.push('session_id=?'); params.push(String(options.sessionId).slice(0, 36)) }
  if (options.eventKey) { where.push('event_key=?'); params.push(String(options.eventKey).slice(0, 96)) }
  const q = String(options.q || '').trim()
  if (q) {
    const like = '%' + q.slice(0, 60) + '%'
    where.push('(event_key LIKE ? OR task_id LIKE ? OR session_id LIKE ? OR session_name LIKE ? OR model LIKE ?)')
    params.push(like, like, like, like, like)
  }
  const clause = where.length ? ' WHERE ' + where.join(' AND ') : ''
  params.push(limit + 1, offset)
  return withLogDb(env, async (conn) => {
    const [rows] = await conn.query(
      'SELECT id, task_id, session_id, event_key, event_title, session_name, stage, channel_index, attempt, round, model, endpoint, status, http_status, finish, duration_ms, prompt_tokens, completion_tokens, error, created_at, ' +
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
