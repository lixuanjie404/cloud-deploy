import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { DEV_VARS_FILE, PROJECT_ROOT, readDevVars, readWranglerVars } from './config-files.mjs'
import { PROVIDER_TEMPLATES } from '../workers/analyze/providers.mjs'

const errors = []
const warnings = []
const dev = readDevVars()
const worker = readWranglerVars()
const merged = { ...worker, ...dev }
const localPrefixes = ['MYSQL_', 'DB_', 'WRANGLER_', 'CLOUDFLARE_', 'DEV_VARS_']
const localScriptKeys = new Set(['DWS_ENTRY', 'DWS_GROUP', 'LLM_SAMPLES', 'LLM_TEMPERATURE', 'LLM_DEV_PROXY', 'LLM_DEV_BRIDGE', 'XINHUA_TIMEOUT'])
const secretSuffix = /(KEY|TOKEN|SECRET|WEBHOOK|PASSWORD)$/
const envName = /^[A-Z_][A-Z0-9_]*$/

if (!fs.existsSync(DEV_VARS_FILE)) errors.push('缺少 .dev.vars，请执行 npm run setup 解密恢复，或手动创建并填入密钥')
const sealedFile = path.join(PROJECT_ROOT, '.dev.vars.enc')
if (fs.existsSync(DEV_VARS_FILE) && fs.existsSync(sealedFile)) {
  try {
    const sealed = JSON.parse(fs.readFileSync(sealedFile, 'utf8'))
    const currentHash = createHash('sha256').update(fs.readFileSync(DEV_VARS_FILE)).digest('hex')
    if (sealed.hash && sealed.hash !== currentHash) warnings.push('.dev.vars 与 .dev.vars.enc 不同步；提交前请执行 npm run vars:seal')
  } catch {
    errors.push('.dev.vars.enc 解析失败，请执行 npm run vars:seal 重新生成')
  }
}
if (process.env.CLOUD_DEPLOY_CONFIG) warnings.push('仍设置 CLOUD_DEPLOY_CONFIG，该配置源已移除')
if (fs.existsSync(path.join(path.dirname(PROJECT_ROOT), 'cloud-deploy.config.json'))) {
  warnings.push('检测到旧 cloud-deploy.config.json，请将其配置迁移到 .dev.vars / wrangler.jsonc 后删除')
}

for (const key of Object.keys(dev)) {
  if (Object.prototype.hasOwnProperty.call(worker, key)) {
    const looksSecret = (secretSuffix.test(key) && !key.endsWith('_KEY_ENV')) || key === 'DXX_USERNAME'
    if (looksSecret) {
      errors.push(`${key} 是密钥，不能同时出现在 .dev.vars 和 wrangler.jsonc（线上走 secret，请从 wrangler.jsonc 删除）`)
    } else {
      // 本地覆盖模式：同一普通配置键在两处共存时，本地 wrangler dev / node 脚本用 .dev.vars 值，
      // 线上 deploy 用 wrangler.jsonc 值（如 LLM_CHAIN 本地 openrouter 优先、线上 cf 优先）
      warnings.push(`${key} 在 .dev.vars 中本地覆盖 wrangler.jsonc（线上以 wrangler.jsonc 为准）`)
    }
  }
  if (key.startsWith('CATALYST_')) warnings.push(`${key} 是旧配置名，请迁移到新的 LLM / XINHUA / DWS 配置`)
  const isLocal = localPrefixes.some((prefix) => key.startsWith(prefix)) || localScriptKeys.has(key)
  const isSecret = (secretSuffix.test(key) && !key.endsWith('_KEY_ENV')) || key === 'DXX_USERNAME'
  const overridden = Object.prototype.hasOwnProperty.call(worker, key)
  if (!isLocal && !isSecret && !overridden) errors.push(`${key} 是普通配置，请移到 wrangler.jsonc`)
  if (isSecret && !dev[key]) warnings.push(`${key} 为空；对应功能可能不可用`)
}

for (const [key, value] of Object.entries(merged)) {
  if (key.endsWith('_KEY_ENV') && !envName.test(String(value || ''))) {
    errors.push(`${key} 必须是密钥变量名，不能直接填写密钥`)
  }
}

const chain = String(worker.LLM_CHAIN || '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
for (const id of chain) {
  const prefix = `LLM_${id.toUpperCase()}_`
  // binding 通道（如 cf，经 wrangler ai 绑定调用）不需要 BASE / KEY_ENV，只检查 MODELS
  const isBinding = Boolean(PROVIDER_TEMPLATES[id] && PROVIDER_TEMPLATES[id].binding)
  const required = isBinding ? ['MODELS'] : ['BASE', 'KEY_ENV', 'MODELS']
  for (const suffix of required) {
    if (!worker[prefix + suffix]) errors.push(`LLM_CHAIN 中的 ${id} 缺少 ${prefix}${suffix}`)
  }
  if (isBinding) continue
  const keyRef = worker[prefix + 'KEY_ENV']
  if (keyRef && !merged[keyRef]) errors.push(`${id} 引用的密钥 ${keyRef} 未配置`)
}

if (worker.SEARCH_PROVIDER === 'zhihu' && !merged.SEARCH_API_KEY && !merged.ZHIHU_ACCESS_SECRET) {
  errors.push('SEARCH_PROVIDER=zhihu，但 SEARCH_API_KEY 与 ZHIHU_ACCESS_SECRET 均未配置')
}

if (!dev.DWS_ENTRY) warnings.push('未配置 DWS_ENTRY；如需运行 npm run sync:dingtalk，请在 .dev.vars 填写本机 dws CLI 路径')

console.log(`[config] Worker 普通变量 ${Object.keys(worker).length} 项，本地密钥/参数 ${Object.keys(dev).length} 项`)
for (const warning of warnings) console.log('[warn] ' + warning)
for (const error of errors) console.log('[error] ' + error)
console.log(`[config] 检查完成：错误 ${errors.length}，警告 ${warnings.length}`)
if (errors.length) process.exitCode = 1
