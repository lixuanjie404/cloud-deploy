import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import { DWS_ENTRY, GROUP_NAME, xinhuaSettings } from './config.mjs'
import { PROJECT_ROOT } from '../config-files.mjs'

const execFileAsync = promisify(execFile)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const MIME_BY_EXT = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
}

// dws 的 --output-dir 必须是其工作目录内的相对路径；同步脚本从仓库根启动
const RESOURCE_DIR = '.tmp/dingtalk-resources'

function resolveResourcePath(localPath) {
  return path.isAbsolute(localPath) ? localPath : path.resolve(PROJECT_ROOT, localPath)
}

/** dws ledger → 结构化消息；resourceDownloads 的失败只告警，不影响消息正文 */
function messagesFromLedger(data) {
  const messages = Array.isArray(data.messages) ? data.messages : []
  const imagesByMessage = new Map()
  const ledger = data.resourceDownloads || {}
  if (ledger.failedCount > 0) {
    console.warn(`[sources] 钉钉资源下载：${ledger.failedCount} 项失败（不影响文本同步）`)
  }
  for (const dl of Array.isArray(ledger.downloads) ? ledger.downloads : []) {
    if (!dl.messageId || !dl.localPath) continue
    const ext = path.extname(dl.localPath).toLowerCase()
    const item = {
      mediaId: String(dl.resourceId || ''),
      localPath: resolveResourcePath(dl.localPath),
      mimeType: MIME_BY_EXT[ext] || 'application/octet-stream',
      sizeBytes: Number(dl.sizeBytes) || 0,
    }
    const list = imagesByMessage.get(dl.messageId) || []
    list.push(item)
    imagesByMessage.set(dl.messageId, list)
  }
  return messages.map((m, i) => ({
    id: m.messageId || m.id || `dt-${i}`,
    source: '钉钉群',
    title: String(m.subject || m.title || '').trim(),
    content: String(m.content || m.text || m.contentSnippet || '').trim(),
    time: m.createTime || m.createAt || m.createdAt || m.time || '',
    sender: m.senderName || m.sender || '',
    url: '',
    images: imagesByMessage.get(m.messageId) || [],
  })).filter((e) => e.content || e.images.length)
}

// ---------- 钉钉群（dws CLI） ----------

export async function fetchDingTalk({ days = 1, maxItems = 200, downloadResources = false } = {}) {
  const start = new Date(Date.now() - Math.max(1, days) * 86400000).toISOString().slice(0, 10)
  const args = [
    DWS_ENTRY, 'chat', '+chat-messages',
    '--group', GROUP_NAME,
    '--start', start,
    '--order', 'asc',
    '--page-all',
    '--page-limit', '20',
    '--max-items', String(maxItems),
    '--format', 'json',
  ]
  if (downloadResources) {
    const dir = path.resolve(PROJECT_ROOT, RESOURCE_DIR)
    // dws 默认拒绝覆盖已存在文件：上次失败残留的图会让本次资源下载整体失败，
    // 进而 dws 以非零码退出、连文本同步一起丢掉。每次拉取前清空资源目录。
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true })
    args.push('--download-resources', '--output-dir', RESOURCE_DIR)
  }

  let data
  try {
    const { stdout } = await execFileAsync(process.execPath, args, {
      maxBuffer: 12 * 1024 * 1024,
      timeout: 180000,
      windowsHide: true,
    })
    data = JSON.parse(stdout)
  } catch (err) {
    // dws 资源下载部分失败（文件已存在 / 网络错误）时仍会把完整 ledger 写到 stdout，
    // 但退出码非零导致 execFile reject。只要 stdout 是合法 ledger 就继续同步文本，
    // 不能因为个别图片失败丢掉全部消息。
    const stdout = String(err.stdout || '').trim()
    if (stdout) {
      try {
        const parsed = JSON.parse(stdout)
        if (parsed && Array.isArray(parsed.messages)) data = parsed
      } catch { /* 非合法 JSON，按真实错误处理 */ }
    }
    if (!data) {
      // execFile 的 err.message 只有 "Command failed: <命令>"，真实原因在 stderr。
      // 完整打印，避免把「命令执行失败」误当成「无新消息」。
      const stderr = String(err.stderr || '').trim()
      const detail = stderr || String(err.message || err)
      console.error(`[sources] 钉钉群读取失败（dws CLI 执行失败）: ${detail.slice(0, 1500)}`)
      if (/Access is denied|EPERM|EACCES|\.dws/i.test(detail)) {
        console.error('[sources] 提示：dws 需要访问用户主目录的 .dws（token/日志/锁）。在受限环境（如 CodeBuddy 沙箱）中会被拦截，请在本机终端直接运行，或以绕过沙箱的方式执行。')
      }
      throw err
    }
  }
  return messagesFromLedger(data)
}

// ---------- 新华财经 MCP ----------

function looseParse(value) {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

function payloadFromRpc(rpc) {
  const content = rpc?.result?.content
  if (!Array.isArray(content) || !content.length) return null
  let text = content[0]?.text
  if (!text) return null
  text = looseParse(text)
  if (typeof text !== 'object' || text === null) return null
  const env = text
  if (env.success === false || env.success === 'false') {
    throw new Error(`MCP 业务错误: ${env.errorInfo || env.errorCode}`)
  }
  return looseParse(env.data)
}

async function mcpCall(name, args, settings) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${settings.key}`,
  }
  const post = async (body) => {
    const res = await fetch(settings.url, {
      method: 'POST', headers, body: JSON.stringify(body),
      signal: AbortSignal.timeout(settings.timeout),
    })
    if (res.status === 401 || res.status === 403) throw new Error(`新华财经 Key 无效 (${res.status})`)
    if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`)
    const raw = await res.text()
    const ct = res.headers.get('content-type') || ''
    if (ct.includes('text/event-stream')) {
      const line = raw.split('\n').find((l) => l.startsWith('data:'))
      if (!line) throw new Error('SSE 无 data 载荷')
      return JSON.parse(line.slice(5).trim())
    }
    return JSON.parse(raw)
  }
  let lastErr = ''
  for (let attempt = 0; attempt <= 2; attempt++) {
    try {
      await post({
        jsonrpc: '2.0', id: 0, method: 'initialize',
        params: {
          protocolVersion: settings.protocol,
          capabilities: {},
          clientInfo: { name: 'catalyst-mvp', version: '1.0' },
        },
      })
      const rpc = await post({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name, arguments: args || {} },
      })
      if (rpc.error) throw new Error(`MCP error: ${JSON.stringify(rpc.error).slice(0, 150)}`)
      return payloadFromRpc(rpc)
    } catch (err) {
      lastErr = String(err.message || err)
      if (attempt < 2) await sleep(1000 * (attempt + 1))
    }
  }
  throw new Error(`新华财经调用失败（已重试）: ${lastErr}`)
}

const fmt = (d) => {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export async function fetchXinhua({ days = 3, limit = 30 } = {}) {
  try {
    const settings = xinhuaSettings()
    const end = fmt(new Date())
    const beg = fmt(new Date(Date.now() - Math.max(1, days) * 86400000))
    const data = await mcpCall('get_xhcj_hotNews', { begTime: beg, endTime: end }, settings)
    const rows = Array.isArray(data) ? data : (data?.data || [])
    return rows.slice(0, limit).map((r, i) => ({
      id: String(r.id || r.ID || `xh-${i}`),
      source: '新华财经',
      title: String(r.Title || r.title || '').trim(),
      content: String(r.contentTxt || r.content || '').trim(),
      time: String(r.publishTime || r.publish_time || ''),
      sender: String(r.source || '新华财经'),
      url: String(r.sourceUrl || r.url || ''),
    })).filter((e) => e.title || e.content)
  } catch (err) {
    console.error(`[sources] 新华财经读取失败: ${String(err.message || err).slice(0, 200)}`)
    return []
  }
}

// ---------- 合并去重 ----------

export async function collectEvents({ days = 1, limit = 30, sources = 'both' } = {}) {
  const tasks = []
  // fetchDingTalk 失败时抛错；事件源聚合需容错，单源失败不影响另一源
  if (sources === 'both' || sources === 'dingtalk') {
    tasks.push(fetchDingTalk({ days }).catch(() => []))
  }
  if (sources === 'both' || sources === 'xinhua') tasks.push(fetchXinhua({ days, limit }))
  const groups = await Promise.all(tasks)
  const seen = new Set()
  const out = []
  for (const event of groups.flat()) {
    const key = (event.title || event.content).replace(/[\s，。！？、]/g, '').slice(0, 60)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(event)
  }
  return out.slice(0, limit)
}
