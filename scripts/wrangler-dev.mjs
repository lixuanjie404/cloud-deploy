import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { Agent, EnvHttpProxyAgent, fetch as proxyFetch } from 'undici'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from './config-files.mjs'
import { dbConfig } from './config.mjs'
import { kick as kickDingtalkSync } from './sync-launcher.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BINDING = 'HYPERDRIVE'
const ENV_KEY = `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${BINDING}`
const FALLBACK = 'mysql://dev:dev@127.0.0.1:3306/dev'

function buildMysqlUri(db) {
  if (!db.host || !db.user || !db.password || !db.database) return null
  return `mysql://${encodeURIComponent(db.user)}:${encodeURIComponent(db.password)}@${db.host}:${db.port}/${db.database}`
}

function hasWranglerVar(args, key) {
  return args.some((arg, index) => {
    const value = arg === '--var' ? String(args[index + 1] || '') : arg.startsWith('--var=') ? arg.slice(6) : ''
    return value.startsWith(`${key}:`) || value.startsWith(`${key}=`)
  })
}

function proxyUrl() {
  return process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || ''
}

// 单次 LLM 请求可达 LLM_TIMEOUT（600s），桥自身不能提前掐连接
const BRIDGE_AGENT_OPTS = { headersTimeout: 0, bodyTimeout: 0, connect: { timeout: 30000 } }

/** 起一个仅监听 127.0.0.1 的转发桥；mode=proxy 走 HTTP(S)_PROXY，mode=direct 显式直连（不受代理环境变量影响） */
async function startBridge(id, mode, upstreamBase) {
  const dispatcher = mode === 'proxy' ? new EnvHttpProxyAgent(BRIDGE_AGENT_OPTS) : new Agent(BRIDGE_AGENT_OPTS)
  const server = createServer(async (req, res) => {
    const controller = new AbortController()
    req.on('aborted', () => controller.abort())
    res.on('close', () => {
      if (!res.writableEnded) controller.abort()
    })

    try {
      const headers = Object.fromEntries(
        Object.entries(req.headers).filter(([name]) => !['host', 'connection'].includes(name.toLowerCase())),
      )
      const upstream = await proxyFetch(new URL(req.url || '/', upstreamBase), {
        method: req.method,
        headers,
        body: ['GET', 'HEAD'].includes(req.method || '') ? undefined : Readable.toWeb(req),
        duplex: 'half',
        signal: controller.signal,
        dispatcher,
      })
      const responseHeaders = Object.fromEntries(
        [...upstream.headers].filter(([name]) => !['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(name)),
      )
      res.writeHead(upstream.status, upstream.statusText, responseHeaders)
      if (upstream.body) Readable.fromWeb(upstream.body).pipe(res)
      else res.end()
    } catch (error) {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' })
      const causeParts = [error.cause && error.cause.code, error.cause && error.cause.message].filter(Boolean)
      const cause = causeParts.length ? ` (${causeParts.join(': ')})` : ''
      res.end(JSON.stringify({ error: { message: `Local dev bridge (${id}/${mode}) failed: ${error.message}${cause}` } }))
    }
  })
  server.requestTimeout = 0
  server.headersTimeout = 0
  server.keepAliveTimeout = 0
  server.timeout = 0

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const basePath = new URL(upstreamBase).pathname.replace(/\/+$/, '')
  return {
    url: `http://127.0.0.1:${address.port}${basePath}`,
    close: async () => {
      await new Promise((resolve) => server.close(resolve))
      await dispatcher.close()
    },
  }
}

let connectionString = process.env[ENV_KEY]
let source = '进程环境变量'

if (!connectionString) {
  const db = dbConfig()
  connectionString = buildMysqlUri(db)
  if (connectionString) source = '.dev.vars / wrangler.jsonc'
}

if (!connectionString) {
  connectionString = FALLBACK
  source = '占位值（未配置数据库，/api/db/* 等接口不可用）'
  console.warn('[dev] 未找到数据库连接信息，使用占位连接串启动；数据库接口会连不上。')
}

console.log(`[dev] ${ENV_KEY} 来源：${source}`)

const wranglerBin = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js')
if (!existsSync(wranglerBin)) {
  console.error('[dev] 找不到 wrangler，请先执行 npm install')
  process.exit(1)
}

const localWrangler = path.join(root, '.wrangler-local')
const registryDir = path.join(localWrangler, 'registry')
const logDir = path.join(localWrangler, 'logs')
mkdirSync(registryDir, { recursive: true })
mkdirSync(logDir, { recursive: true })

const args = [...process.argv.slice(2)]
const env = loadConfig()
const proxy = proxyUrl()
const chainIds = String(env.LLM_CHAIN || '')
  .split(/[,\s]+/)
  .map((s) => s.trim().toLowerCase())
  .filter((s, i, a) => s && a.indexOf(s) === i)
const proxyIds = new Set(
  String(env.LLM_DEV_PROXY || '').split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean),
)
const bridges = []

// workerd 不读取 HTTP(S)_PROXY，本地开发需通过 Node 侧桥接。
// LLM_DEV_PROXY 列出的通道走代理，其余直连；LLM_DEV_BRIDGE=0 关闭桥接（回到 workerd 直连）。
if (!args.includes('--remote') && String(env.LLM_DEV_BRIDGE || '') !== '0') {
  for (const id of chainIds) {
    const varKey = `LLM_${id.toUpperCase()}_BASE`
    const base = String(env[varKey] || '').replace(/\/+$/, '')
    if (!/^https?:\/\//.test(base)) continue
    let host = ''
    try { host = new URL(base).hostname.toLowerCase() } catch { continue }
    if (host === '127.0.0.1' || host === 'localhost') continue
    if (hasWranglerVar(args, varKey)) continue

    let mode = 'direct'
    if (proxyIds.has(id)) {
      if (proxy) mode = 'proxy'
      else console.warn(`[dev] 通道 ${id} 需代理但未检测到 HTTP(S)_PROXY，已回退直连`)
    }
    const bridge = await startBridge(id, mode, base)
    bridges.push(bridge)
    args.push('--var', `${varKey}:${bridge.url}`)
    console.log(`[dev] 通道 ${id} → ${mode === 'proxy' ? '代理' : '直连'}桥 ${bridge.url} (upstream ${base})`)
  }
}

// 后台检查钉钉同步（非阻塞，失败只告警；仅本地 dev 生效，不影响 deploy）
kickDingtalkSync()

const child = spawn(process.execPath, [wranglerBin, 'dev', ...args], {
  cwd: root,
  env: {
    ...process.env,
    [ENV_KEY]: connectionString,
    WRANGLER_REGISTRY_PATH: registryDir,
    WRANGLER_LOG_PATH: logDir,
  },
  stdio: 'inherit',
})

for (const signal of ['SIGINT', 'SIGTERM', 'HUP']) {
  process.on(signal, () => child.kill(signal))
}
child.on('error', async (error) => {
  console.error('[dev] Wrangler 启动失败：', error)
  await Promise.all(bridges.map((b) => b.close()))
  process.exit(1)
})
child.on('exit', async (code, signal) => {
  await Promise.all(bridges.map((b) => b.close()))
  if (signal) process.exit(1)
  else process.exit(code ?? 0)
})
