/**
 * 钉钉群消息手动同步脚本（开发者主动触发）
 *
 *   npm run sync:dingtalk            # 同步最近 1 天
 *   npm run sync:dingtalk -- --days 7 # 同步最近 7 天
 *
 * 流程：dws CLI 拉群消息 → 解析为结构化记录 → upsert 到 dingtalk_message 表。
 * 按 message_id 去重（幂等，重复跑不重复写）。
 *
 * 配置来自 .dev.vars（数据库 / DWS），见 scripts/config.mjs。
 * 注意：dws CLI 依赖本机钉钉 OAuth，故本脚本只能在本机跑，不能搬上 Workers。
 */
import fs from 'node:fs'
import { createConnection } from 'mysql2/promise'
import { dbConfig, dwsSettings } from './config.mjs'
import { fetchDingTalk } from './catalyst/sources.mjs'

// 单图 5MB 上限，避免异常大文件塞爆库；超限跳过并告警
const MAX_IMAGE_BYTES = 5 * 1024 * 1024

const IMAGE_DDL =
  'CREATE TABLE IF NOT EXISTS dingtalk_message_image (' +
  'id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,' +
  'message_id VARCHAR(64) NOT NULL,' +
  'media_id VARCHAR(128) NOT NULL,' +
  'mime_type VARCHAR(64) NOT NULL DEFAULT \'image/jpeg\',' +
  'size_bytes INT UNSIGNED NOT NULL DEFAULT 0,' +
  'image LONGBLOB NOT NULL,' +
  'created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,' +
  'PRIMARY KEY (id),' +
  'UNIQUE KEY uk_dingtalk_image_msg_media (message_id, media_id)' +
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4'

// dingtalk_message 此前缺失建表语句，迁到新库（空库）时 INSERT 会因表不存在报错，现补齐。
// create_time 带索引：events.js 按 create_time 倒序 + 区间过滤，无索引会全表扫。
const MESSAGE_DDL =
  'CREATE TABLE IF NOT EXISTS dingtalk_message (' +
  'message_id VARCHAR(64) NOT NULL PRIMARY KEY,' +
  'create_time DATETIME NULL,' +
  'sender VARCHAR(128) NULL,' +
  'group_name VARCHAR(128) NULL,' +
  'content TEXT NULL,' +
  'synced_at DATETIME NULL,' +
  'KEY ix_dingtalk_create_time (create_time)' +
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4'

const IMAGE_UPSERT_SQL =
  'INSERT IGNORE INTO dingtalk_message_image (message_id, media_id, mime_type, size_bytes, image) VALUES ?'

// 解析命令行 --days N
function parseDays() {
  const i = process.argv.indexOf('--days')
  if (i >= 0 && process.argv[i + 1]) {
    const n = Number(process.argv[i + 1])
    if (Number.isFinite(n) && n >= 1 && n <= 365) return n
  }
  return 1
}

/** ISO/任意时间字符串 → 'YYYY-MM-DD HH:MM:SS'（北京时间 UTC+8） */
function toBeijingSqlTime(value) {
  if (!value) return ''
  let d = new Date(value)
  if (isNaN(d.getTime())) {
    // dws 有时给 'YYYY-MM-DD HH:MM:SS'（无时区），按北京时间解析
    d = new Date(value.replace(' ', 'T') + '+08:00')
  }
  if (isNaN(d.getTime())) return ''
  const bj = new Date(d.getTime() + 8 * 3600 * 1000)
  const p = (n) => String(n).padStart(2, '0')
  return bj.getUTCFullYear() + '-' + p(bj.getUTCMonth() + 1) + '-' + p(bj.getUTCDate()) +
    ' ' + p(bj.getUTCHours()) + ':' + p(bj.getUTCMinutes()) + ':' + p(bj.getUTCSeconds())
}

function nowSqlTime() {
  const d = new Date(Date.now() + 8 * 3600 * 1000)
  const p = (n) => String(n).padStart(2, '0')
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) +
    ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds())
}

const UPSERT_SQL =
  'INSERT INTO dingtalk_message (message_id, create_time, sender, group_name, content, synced_at) ' +
  'VALUES ? ON DUPLICATE KEY UPDATE ' +
  'create_time=VALUES(create_time), sender=VALUES(sender), group_name=VALUES(group_name), ' +
  'content=VALUES(content), synced_at=VALUES(synced_at)'

async function main() {
  const days = parseDays()
  const group = dwsSettings().group
  console.log('[sync] 开始拉取钉钉群消息：群=' + group + '，最近 ' + days + ' 天')

  // 1. 拉取（fetchDingTalk 执行失败会抛错，由 main().catch 报告真实原因）
  let messages
  try {
    messages = await fetchDingTalk({ days, maxItems: 5000, downloadResources: true })
  } catch (err) {
    console.error('[sync] 钉钉群消息拉取失败，未写入任何数据。常见原因：dws CLI 认证失效，或在受限环境（如 CodeBuddy 沙箱）中无法访问用户主目录的 .dws。')
    throw err
  }
  if (!messages.length) {
    console.log('[sync] dws 正常返回但无消息（可能休市/无新消息），结束')
    return
  }
  console.log('[sync] 拉到 ' + messages.length + ' 条消息')

  // 2. 组装入库行
  const syncedAt = nowSqlTime()
  const rows = []
  for (const m of messages) {
    if (!m.id) continue
    rows.push([
      String(m.id).slice(0, 64),
      toBeijingSqlTime(m.time),
      String(m.sender || '').slice(0, 128),
      group.slice(0, 128),
      String(m.content || ''),
      syncedAt,
    ])
  }
  if (!rows.length) { console.log('[sync] 无有效消息，结束'); return }

  // 3. 写库（分批，幂等 upsert）
  const db = dbConfig()
  if (!db.host || !db.user || !db.database) {
    console.error('[sync] 未配置数据库：请在 .dev.vars 配置 MYSQL_* 或 DB_*')
    process.exitCode = 1
    return
  }
  const connOpts = {
    host: db.host, port: db.port, user: db.user,
    password: db.password, database: db.database,
    disableEval: true, connectTimeout: 10000,
  }
  // TiDB Cloud 等强制 TLS 的库需要 SSL；sslMode 控制是否校验证书
  if (db.sslMode && db.sslMode !== 'off' && db.sslMode !== 'disable') {
    connOpts.ssl = { rejectUnauthorized: false }
    if (db.sslMode === 'verify-ca' || db.sslMode === 'verify-identity') {
      connOpts.ssl.rejectUnauthorized = true
      if (db.sslCa) connOpts.ssl.ca = db.sslCa
    }
  }
  const conn = await createConnection(connOpts)
  try {
    await conn.query(MESSAGE_DDL)
    await conn.query(IMAGE_DDL)
    let written = 0
    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500)
      await conn.query(UPSERT_SQL, [chunk])
      written += chunk.length
    }
    console.log('[sync] 完成：写入/更新 ' + written + ' 条（按 message_id 去重）')

    // 图片：本地文件读成 BLOB 入库，按 (message_id, media_id) 幂等，重复跑不重写
    const imageRows = []
    const localFiles = []
    let skipped = 0
    for (const m of messages) {
      if (!m.id || !Array.isArray(m.images)) continue
      const mid = String(m.id).slice(0, 64)
      for (const img of m.images) {
        if (!img.mediaId || !img.localPath) continue
        if (!String(img.mimeType || '').startsWith('image/')) { skipped++; continue }
        let buf
        try {
          buf = await fs.promises.readFile(img.localPath)
        } catch (err) {
          console.warn(`[sync] 图片读取失败，跳过：${img.localPath}（${String(err.message || err).slice(0, 120)}）`)
          skipped++
          continue
        }
        if (buf.length > MAX_IMAGE_BYTES) {
          console.warn(`[sync] 图片超过 ${MAX_IMAGE_BYTES / 1024 / 1024}MB，跳过：${img.localPath}`)
          skipped++
          continue
        }
        imageRows.push([mid, String(img.mediaId).slice(0, 128), img.mimeType, buf.length, buf])
        localFiles.push(img.localPath)
      }
    }
    // BLOB 经 mysql2 转义后体积约翻倍，按累计字节 + 行数双限分批，
    // 避免单条 INSERT 超过 MySQL max_allowed_packet 导致连接重置（ECONNRESET）
    const MAX_BATCH_BYTES = 4 * 1024 * 1024
    const MAX_BATCH_ROWS = 20
    let writtenImages = 0
    let batch = []
    let batchBytes = 0
    const flush = async () => {
      if (!batch.length) return
      const [res] = await conn.query(IMAGE_UPSERT_SQL, [batch])
      writtenImages += Number(res?.affectedRows) || 0
      batch = []
      batchBytes = 0
    }
    for (const row of imageRows) {
      batch.push(row)
      batchBytes += Number(row[3]) || 0
      if (batchBytes >= MAX_BATCH_BYTES || batch.length >= MAX_BATCH_ROWS) await flush()
    }
    await flush()
    // 入库成功后清理临时文件，避免 .tmp 堆积；清理失败不影响同步结果
    for (const f of localFiles) {
      try { await fs.promises.unlink(f) } catch { /* 忽略 */ }
    }
    console.log(`[sync] 图片：新增 ${writtenImages} 张，跳过 ${skipped} 张`)
  } finally {
    try { await conn.end() } catch { /* 忽略关闭异常 */ }
  }
}

main().catch((err) => {
  const detail = String(err.stderr || err.message || err).trim()
  console.error('[sync] 失败：', detail.slice(0, 2000))
  process.exitCode = 1
})
