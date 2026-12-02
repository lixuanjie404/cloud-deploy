import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dbConfig } from './config.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BINDING = 'HYPERDRIVE'
const ENV_KEY = `WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_${BINDING}`
const FALLBACK = 'mysql://dev:dev@127.0.0.1:3306/dev'

function buildMysqlUri(db) {
  if (!db.host || !db.user || !db.password || !db.database) return null
  return `mysql://${encodeURIComponent(db.user)}:${encodeURIComponent(db.password)}@${db.host}:${db.port}/${db.database}`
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

const child = spawn(process.execPath, [wranglerBin, 'dev', ...process.argv.slice(2)], {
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
child.on('exit', (code, signal) => {
  if (signal) process.exit(1)
  else process.exit(code ?? 0)
})
