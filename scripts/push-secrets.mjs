/**
 * 把 .dev.vars 里的敏感凭证推送到线上 Cloudflare Worker（wrangler secret）。
 *
 *   node scripts/push-secrets.mjs           # 推送全部可用 secret
 *   node scripts/push-secrets.mjs GROQ_API_KEY OPENROUTER_API_KEY   # 只推送指定项
 *
 * 说明：
 * - vars（LLM_CHAIN / LLM_*_BASE / LLM_*_MODELS / LLM_TIMEOUT 等非敏感配置）在 wrangler.jsonc，
 *   部署即生效，不在此脚本范围。
 * - 密钥从 .dev.vars 读取，脚本不打印任何密钥值。
 * - 需在自己终端运行（CodeBuddy 沙箱下 wrangler 访问 ~/.wrangler 会被拦截）。
 *   若必须在本环境运行，需 dangerouslyDisableSandbox + 设置代理与日志路径，见 README。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const execFileAsync = promisify(execFile)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEV_VARS = path.join(ROOT, '.dev.vars')

// 需要推送到线上的 secret 键（vars 不在此列）
const SECRET_KEYS = [
  'GROQ_API_KEY',
  'OPENROUTER_API_KEY',
  'MOVACLOUD_KEY',
  'XINHUA_KEY',
  'DINGTALK_WEBHOOK',
  'DINGTALK_SECRET',
  'DXX_TOKEN',
  'ZHIHU_ACCESS_SECRET',
]

function readDevVars() {
  const out = {}
  if (!fs.existsSync(DEV_VARS)) return out
  for (const line of fs.readFileSync(DEV_VARS, 'utf8').split(/\r?\n/)) {
    const i = line.indexOf('=')
    if (i > 0 && !line.startsWith('#')) out[line.slice(0, i).trim()] = line.slice(i + 1)
  }
  return out
}

async function main() {
  const requested = process.argv.slice(2)
  const keys = requested.length
    ? SECRET_KEYS.filter((k) => requested.includes(k))
    : SECRET_KEYS

  if (requested.length && !keys.length) {
    console.error('没有匹配的 secret 键。可选：' + SECRET_KEYS.join(', '))
    process.exitCode = 1
    return
  }

  const vars = readDevVars()
  let ok = 0, skipped = 0, failed = 0

  for (const key of keys) {
    const value = String(vars[key] || '').trim()
    if (!value) {
      console.log(`[skip] ${key}（.dev.vars 中未配置或为空）`)
      skipped++
      continue
    }
    try {
      // 通过 stdin 传给 wrangler，避免密钥出现在命令行/进程列表
      await execFileAsync('npx', ['wrangler', 'secret', 'put', key], {
        cwd: ROOT,
        input: value + '\n',
        env: process.env,
        timeout: 60000,
        windowsHide: true,
      })
      console.log(`[ok] ${key} 已推送`)
      ok++
    } catch (err) {
      const detail = String(err.stderr || err.message || err).trim()
      console.error(`[fail] ${key}: ${detail.slice(0, 400)}`)
      failed++
    }
  }
  console.log(`完成：推送 ${ok} 项，跳过 ${skipped} 项，失败 ${failed} 项`)
  if (failed) process.exitCode = 1
}

main().catch((err) => {
  console.error('[push-secrets] 失败:', String(err.message || err))
  process.exitCode = 1
})
