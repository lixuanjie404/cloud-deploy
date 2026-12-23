/**
 * 事件源只读接口（Cloudflare Workers）
 * GET /api/catalyst/events?source=dingtalk|xinhua&limit=20&days=3&offset=0&q=关键词
 *
 * - dingtalk：从 dingtalk_message 表读（本机 sync:dingtalk 脚本落库），q 用 LOCATE 下推到 SQL
 * - xinhua：Worker 实时直连新华财经 MCP（env.XINHUA_KEY），q 在返回后过滤
 *
 * 安全：仅 GET、limit 上限、Cache-Control，沿用 db.js 只读模式。
 */
import { createConnection } from 'mysql2/promise'
import { connectionOptions } from './kline.js'
import { fetchXinhua } from './fetch/xinhua.mjs'
import { eventKey, findCachedEventKeys } from './analyze/cache.mjs'
import { findDoneTaskEventKeys } from './analyze/taskstore.mjs'

// dingtalk_message / dingtalk_message_image 建表 DDL：
// 此前建表只在 scripts/sync-dingtalk.mjs（本地脚本），Worker 端读表时表不存在会报错，
// 新库（空库）首次访问催化推演事件列表即 500。现补齐，首次读取自动建表。
const DINGTALK_DDL = [
  'CREATE TABLE IF NOT EXISTS dingtalk_message (' +
  'message_id VARCHAR(64) NOT NULL PRIMARY KEY,' +
  'create_time DATETIME NULL,' +
  'sender VARCHAR(128) NULL,' +
  'group_name VARCHAR(128) NULL,' +
  'content TEXT NULL,' +
  'synced_at DATETIME NULL,' +
  'KEY ix_dingtalk_create_time (create_time)' +
  ') DEFAULT CHARSET=utf8mb4',
  'CREATE TABLE IF NOT EXISTS dingtalk_message_image (' +
  'id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,' +
  'message_id VARCHAR(64) NOT NULL,' +
  'media_id VARCHAR(128) NOT NULL,' +
  "mime_type VARCHAR(64) NOT NULL DEFAULT 'image/jpeg'," +
  'size_bytes INT UNSIGNED NOT NULL DEFAULT 0,' +
  'image LONGBLOB NOT NULL,' +
  'created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,' +
  'PRIMARY KEY (id),' +
  'UNIQUE KEY uk_dingtalk_image_msg_media (message_id, media_id)' +
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4',
]

let dingtalkTablesReady = null

/** 建表只做一次；失败后清空 promise，下次请求可重试 */
function ensureDingtalkTables(conn) {
  if (!dingtalkTablesReady) {
    dingtalkTablesReady = Promise.all(DINGTALK_DDL.map((sql) => conn.query(sql))).catch((err) => {
      dingtalkTablesReady = null
      throw err
    })
  }
  return dingtalkTablesReady
}

/** 建立连接：直连模式返回 { uri, ssl, ... }，uri 必须作为 createConnection 首参传入，
 *  否则 mysql2 不认 uri 键（会连到默认 localhost 且不走 TLS）。与 store.js / sector.js 同口径。 */
async function connect(env) {
  const opts = connectionOptions(env)
  if (!opts) throw new Error('未配置数据库连接')
  if (opts && typeof opts.uri === 'string') {
    const { uri, ...rest } = opts
    return createConnection(uri, rest)
  }
  return createConnection(opts)
}

function json(body, status = 200, cache = 'no-store') {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cache,
      'Access-Control-Allow-Origin': '*',
    },
  })
}

/** 给事件标注「已有 AI 分析」：命中分析缓存或已有成功任务均视为已分析；查询失败一律降级为未分析 */
async function markAnalyzed(env, events) {
  if (!events || !events.length) return events || []
  const keys = events.map((e) => eventKey(e))
  const [cached, done] = await Promise.all([
    findCachedEventKeys(env, keys),
    findDoneTaskEventKeys(env, keys),
  ])
  return events.map((e, i) => ({ ...e, analyzed: cached.has(keys[i]) || done.has(keys[i]) }))
}

/** 钉钉正文首行多为模板（#### 每日调研 / > 发布人），跳过取首个实质行作标题 */
function pickDingtalkTitle(content) {
  const lines = String(content || '').split(/\r?\n/)
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (/^#{1,6}\s/.test(line) || /^>\s?/.test(line)) continue
    if (/^[\s\-—_=·*#`]+$/.test(line) || line === '每日调研') continue
    return line.slice(0, 120)
  }
  return '钉钉群消息'
}

/** 钉钉消息从库读（按 create_time 倒序，支持分页、天数与关键词过滤） */
async function readDingtalk(env, limit, offset, days, q) {
  let conn
  try {
    conn = await connect(env)
  } catch (err) {
    return { error: '数据库连接失败：' + String(err.message || err).slice(0, 200) }
  }
  try {
    await ensureDingtalkTables(conn)
    // create_time 存的是北京时间字符串，用同样口径算起点（days 过滤此前解析未用，现补上）
    const since = new Date(Date.now() - days * 86400000 + 8 * 3600000)
      .toISOString().slice(0, 19).replace('T', ' ')
    const hasQuery = !!q
    // 用 LOCATE 做子串匹配，避免 LIKE 的 %/_ 通配符语义干扰；关键词直接作参数传入
    const cond = hasQuery ? ' AND (LOCATE(?, content) > 0 OR LOCATE(?, sender) > 0)' : ''
    const params = hasQuery ? [since, q, q, limit + 1, offset] : [since, limit + 1, offset]
    const [rows] = await conn.query(
      'SELECT message_id, create_time, sender, group_name, content FROM dingtalk_message ' +
      'WHERE content IS NOT NULL AND content <> \'\' AND create_time >= ?' + cond +
      ' ORDER BY create_time DESC LIMIT ? OFFSET ?',
      params,
    )
    const hasMore = rows.length > limit
    if (hasMore) rows.pop()

    // 图片只取元数据与访问路径，不把 BLOB 塞进事件列表
    const imagesByMessage = {}
    const ids = rows.map((r) => r.message_id).filter(Boolean)
    if (ids.length) {
      const [imgRows] = await conn.query(
        'SELECT message_id, media_id, mime_type, size_bytes FROM dingtalk_message_image WHERE message_id IN (?)',
        [ids],
      )
      for (const r of imgRows) {
        const list = imagesByMessage[r.message_id] || (imagesByMessage[r.message_id] = [])
        list.push({
          mediaId: String(r.media_id || ''),
          mimeType: String(r.mime_type || ''),
          sizeBytes: Number(r.size_bytes) || 0,
          url: '/api/catalyst/image?message_id=' + encodeURIComponent(r.message_id) +
            '&media_id=' + encodeURIComponent(r.media_id),
        })
      }
    }

    const events = rows.map((r, i) => ({
      id: r.message_id || ('dt-' + i),
      source: '钉钉群',
      title: pickDingtalkTitle(r.content),
      content: String(r.content || ''),
      time: String(r.create_time || ''),
      sender: String(r.sender || ''),
      url: '',
      images: imagesByMessage[r.message_id] || [],
    }))
    return { events, hasMore, nextOffset: offset + events.length }
  } finally {
    try { await conn.end() } catch { /* 忽略 */ }
  }
}

/** 钉钉图片：GET /api/catalyst/image?message_id=<>&media_id=<>，从 MySQL BLOB 出图 */
export async function handleImage(request, env, url) {
  if (request.method !== 'GET') return json({ ok: false, error: '仅支持 GET' }, 405)
  const messageId = (url.searchParams.get('message_id') || '').trim().slice(0, 64)
  const mediaId = (url.searchParams.get('media_id') || '').trim().slice(0, 128)
  if (!messageId || !mediaId) return json({ ok: false, error: '缺少 message_id 或 media_id' }, 400)

  let conn
  try {
    conn = await connect(env)
  } catch {
    return json({ ok: false, error: '未配置数据库连接' }, 503)
  }
  try {
    await ensureDingtalkTables(conn)
    const [rows] = await conn.query(
      'SELECT image, mime_type, size_bytes FROM dingtalk_message_image WHERE message_id=? AND media_id=? LIMIT 1',
      [messageId, mediaId],
    )
    if (!rows.length) return json({ ok: false, error: '图片不存在' }, 404)
    const row = rows[0]
    const bytes = row.image instanceof Uint8Array ? row.image : new Uint8Array(row.image || [])
    if (!bytes.length || bytes.length > 5 * 1024 * 1024) return json({ ok: false, error: '图片数据异常' }, 500)
    return new Response(bytes, {
      status: 200,
      headers: {
        'Content-Type': String(row.mime_type || 'image/jpeg'),
        'Content-Length': String(bytes.length),
        'Cache-Control': 'public, max-age=86400',
        'Access-Control-Allow-Origin': '*',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  } catch (err) {
    return json({ ok: false, error: String(err.message || err).slice(0, 300) }, 500)
  } finally {
    if (conn) { try { await conn.end() } catch { /* 忽略 */ } }
  }
}

export async function handleEvents(request, env, url) {
  if (request.method !== 'GET') return json({ ok: false, error: '仅支持 GET' }, 405)

  const source = ['dingtalk', 'xinhua'].includes(url.searchParams.get('source'))
    ? url.searchParams.get('source') : 'dingtalk'
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 20))
  const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0)
  const days = Math.min(30, Math.max(1, Number(url.searchParams.get('days')) || 3))
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80)

  try {
    if (source === 'xinhua') {
      let events = await fetchXinhua(env, { days, limit })
      if (q) {
        const needle = q.toLowerCase()
        events = events.filter((e) =>
          [e.title, e.content, e.summary].some((v) => String(v || '').toLowerCase().includes(needle)))
      }
      events = await markAnalyzed(env, events)
      return json({ ok: true, source, q, count: events.length, events, hasMore: false, nextOffset: 0 }, 200, 'no-store')
    }

    const result = await readDingtalk(env, limit, offset, days, q)
    if (result.error) return json({ ok: false, error: result.error }, 503)
    const events = await markAnalyzed(env, result.events)
    return json({ ok: true, source, q, count: events.length, events, hasMore: result.hasMore, nextOffset: result.nextOffset }, 200, 'no-store')
  } catch (err) {
    return json({ ok: false, error: String(err.message || err).slice(0, 300) }, 500)
  }
}
