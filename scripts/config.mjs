import { loadConfig, PROJECT_ROOT } from './config-files.mjs'

let cache = null

function config() {
  if (!cache) cache = loadConfig()
  return cache
}

export function dbConfig() {
  const env = config()
  return {
    host: env.MYSQL_HOST || '',
    port: Number(env.MYSQL_PORT || 3306),
    user: env.MYSQL_USERNAME || '',
    password: env.MYSQL_PASSWORD ?? '',
    database: env.MYSQL_DATABASE || '',
    sslMode: String(env.MYSQL_SSL_MODE || '').trim().toLowerCase(),
    sslCa: env.MYSQL_SSL_CA || '',
  }
}

function firstLlmProvider(env) {
  const ids = String(env.LLM_CHAIN || '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
  for (const id of ids) {
    const prefix = 'LLM_' + id.toUpperCase() + '_'
    const base = String(env[prefix + 'BASE'] || '').replace(/\/+$/, '')
    const keyRef = String(env[prefix + 'KEY_ENV'] || '').trim()
    const key = keyRef && env[keyRef] != null ? String(env[keyRef]).trim() : keyRef
    const models = String(env[prefix + 'MODELS'] || '').split(',').map((s) => s.trim()).filter(Boolean)
    if (base && key && models.length) return { base, key, models }
  }
  return null
}

export function llmSettings() {
  const env = config()
  const provider = firstLlmProvider(env)
  if (!provider) {
    throw new Error('未找到可用 LLM 通道：请在 wrangler.jsonc 配置 LLM_CHAIN / LLM_<ID>_BASE / LLM_<ID>_KEY_ENV / LLM_<ID>_MODELS，并在 .dev.vars 配置对应密钥')
  }
  const samples = Number(env.LLM_SAMPLES || 1)
  const temperature = Number(env.LLM_TEMPERATURE || 0.2)
  return {
    ...provider,
    timeout: Number(env.LLM_TIMEOUT || 120000),
    samples: Number.isFinite(samples) && samples >= 1 ? Math.floor(samples) : 1,
    temperature: Number.isFinite(temperature) ? temperature : 0.2,
  }
}

export function xinhuaSettings() {
  const env = config()
  const key = env.XINHUA_KEY || ''
  if (!key) throw new Error('未找到新华财经 Key：请在 .dev.vars 配置 XINHUA_KEY')
  return {
    key,
    url: 'https://mcp.cnfic.com.cn/mcp-servers/xhcj-mcp-announcements-news-policy',
    protocol: '2025-03-26',
    timeout: Number(env.XINHUA_TIMEOUT || 60000),
  }
}

export function dwsSettings() {
  const env = config()
  return {
    entry: env.DWS_ENTRY || '',
    group: env.DWS_GROUP || '每日调研──破晓📈',
  }
}

export { PROJECT_ROOT }
