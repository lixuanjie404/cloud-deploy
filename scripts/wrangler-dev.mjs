import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { EnvHttpProxyAgent, fetch as proxyFetch } from 'undici'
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

async function startGroqProxy(upstreamBase) {
  const dispatcher = new EnvHttpProxyAgent()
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
      res.end(JSON.stringify({ error: { message: `Local Groq proxy failed: ${error.message}` } }))
    }
  })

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
const groqBase = String(env.LLM_GROQ_BASE || '').replace(/\/+$/, '')
const proxy = proxyUrl()
const hasGroq = String(env.LLM_CHAIN || '').split(/[,\s]+/).includes('groq')
const groqOverride = hasWranglerVar(args, 'LLM_GROQ_BASE')
let groqProxy = null

// workerd 不读取 HTTP(S)_PROXY，本地开发需通过 Node 侧桥接。
if (!args.includes('--remote') && proxy && hasGroq && groqBase.startsWith('https://') && !groqOverride) {
  groqProxy = await startGroqProxy(groqBase)
  args.push('--var', `LLM_GROQ_BASE:${groqProxy.url}`)
  console.log(`[dev] 检测到 HTTP(S)_PROXY，Groq 请求将通过本地代理桥接：${groqProxy.url}`)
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
  if (groqProxy) await groqProxy.close()
  process.exit(1)
})
child.on('exit', async (code, signal) => {
  if (groqProxy) await groqProxy.close()
  if (signal) process.exit(1)
  else process.exit(code ?? 0)
})
