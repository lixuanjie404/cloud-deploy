/**
 * 把本地 .dev.vars 的环境变量推送到线上 Cloudflare Worker。
 *
 *   node scripts/push-vars.mjs                 # 预览：只分类打印，不上传（默认）
 *   node scripts/push-vars.mjs --push          # 真正上传
 *   node scripts/push-vars.mjs --push --include-other    # 连「未声明的配置键」一起当 secret 推
 *   node scripts/push-vars.mjs --push --only GROQ_API_KEY,DXX_USERNAME
 *
 * 为什么要分类（不能无脑全推）：
 *   1. Cloudflare 同一个 Worker 不允许同名 secret 与 var 共存。wrangler.jsonc 的 vars 里
 *      已经声明过的键（LLM_CHAIN / LLM_*_BASE / LLM_*_MODELS / ANALYSIS_TASK_TIMEOUT 等）再去
 *      `secret put` 会直接失败：Binding name 'XXX' already in use [code: 10053]。
 *      → 这类键部署时由配置文件下发，脚本只提示、不推送。
 *   2. MYSQL_* / DB_* 是本地 wrangler dev 的直连回退参数，线上走 Hyperdrive 绑定，
 *      把库口令推成线上 secret 属于无谓扩散。→ 默认跳过，--include-local 可强制推。
 *   3. 空值一律跳过（线上不需要空 secret）。
 *
 * 只推送非敏感配置也没意义：wrangler 的 vars 只能来自配置文件，`deploy --var` 是单次注入，
 * 所以未声明的普通配置键（LLM_TIMEOUT 等）默认跳过并提示「建议写进 wrangler.jsonc 的 vars」。
 * 例外：名字形态像凭证的键（*_KEY / *_TOKEN / *_SECRET / *_WEBHOOK）默认按 secret 推送 ——
 * 它们本来就不该进 wrangler.jsonc。
 *
 * 安全：脚本不打印任何值，只打印键名与长度；密钥经 stdin / 临时文件传给 wrangler。
 * 注意：`wrangler secret bulk` 会立即创建新版本并部署。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const execFileAsync = promisify(execFile)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEV_VARS = path.join(ROOT, '.dev.vars')
const CONFIG = path.join(ROOT, 'wrangler.jsonc')

/** 本地专用前缀：线上不需要（Hyperdrive 绑定 / wrangler 自身行为） */
const LOCAL_PREFIXES = ['MYSQL_', 'DB_', 'WRANGLER_', 'CLOUDFLARE_', 'DEV_VARS_']
const LOCAL_SCRIPT_KEYS = new Set(['DWS_ENTRY', 'DWS_GROUP', 'LLM_SAMPLES', 'LLM_TEMPERATURE', 'LLM_DEV_PROXY', 'LLM_DEV_BRIDGE', 'XINHUA_TIMEOUT'])

/** 凭证名后缀：这类键本就不该出现在 wrangler.jsonc（线上走 secret），默认推送 */
const SECRET_SUFFIX = /(KEY|TOKEN|SECRET|WEBHOOK|PASSWORD)$/
/** 指向「密钥变量名」的配置键（如 LLM_GROQ_KEY_ENV），值是变量名而非密钥，不推 */
const KEY_ENV = /_KEY_ENV$/

/** 解析 .dev.vars：支持 export 前缀、引号包裹、行内注释 */
function parseDevVars(text) {
  const out = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (!m) continue
    let v = m[2].trim()
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
      v = v.slice(1, -1)
    }
    out.push({ key: m[1], value: v })
  }
  return out
}

/** 去掉 JSONC 的注释（字符串内的 // 与 /* 不处理），保留字符串原样 */
function stripJsonc(text) {
  let out = ''
  let i = 0
  const n = text.length
  while (i < n) {
    const ch = text[i]
    if (ch === '"') {
      out += ch
      i++
      while (i < n) {
        if (text[i] === '\\') {
          out += text[i] + (text[i + 1] ?? '')
          i += 2
          continue
        }
        out += text[i]
        if (text[i] === '"') {
          i++
          break
        }
        i++
      }
      continue
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i++
      i += 2
      continue
    }
    out += ch
    i++
  }
  return out
}

/** 读 wrangler.jsonc 里声明的 vars（键 → 值），解析失败返回空对象 */
function readConfigVars() {
  try {
    const cfg = JSON.parse(stripJsonc(fs.readFileSync(CONFIG, 'utf8')))
    return cfg && typeof cfg.vars === 'object' && cfg.vars ? cfg.vars : {}
  } catch (err) {
    console.log('[warn] 解析 wrangler.jsonc 失败，按「未声明」处理：' + String(err.message || err).slice(0, 120))
    return {}
  }
}

function classify(key, cfgVars) {
  if (LOCAL_PREFIXES.some((p) => key.startsWith(p)) || LOCAL_SCRIPT_KEYS.has(key)) return 'local'
  // 配置里已声明的键：线上以配置文件为准，再推同名 secret 会 10053 冲突
  if (Object.prototype.hasOwnProperty.call(cfgVars, key)) return 'var'
  // 账号名也按凭证处理（与 DXX_PASSWORD 配套，线上走 secret，不进 wrangler.jsonc）
  if (key === 'DXX_USERNAME') return 'secret'
  // 名字形态像凭证（*_KEY / *_TOKEN / *_SECRET / *_WEBHOOK / *_PASSWORD）→ 默认推送
  if (!KEY_ENV.test(key) && SECRET_SUFFIX.test(key)) return 'secret'
  return 'other'
}

const BUCKET_LABEL = {
  secret: 'secret',
  var: 'var(配置)',
  local: 'local(本地)',
  other: 'other(未声明)',
}

const argv = process.argv.slice(2)
const hasFlag = (name) => argv.includes(name)
const doPush = hasFlag('--push')
const includeOther = hasFlag('--include-other')
const includeLocal = hasFlag('--include-local')
const onlyArg = argv.find((a) => a.startsWith('--only='))
const only = onlyArg ? new Set(onlyArg.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean)) : null

function wranglerCommand() {
  const localBin = path.join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js')
  return fs.existsSync(localBin)
    ? [process.execPath, [localBin]]
    : [process.platform === 'win32' ? 'npx.cmd' : 'npx', ['wrangler']]
}

async function runWrangler(args, opts = {}) {
  const [cmd, prefix] = wranglerCommand()
  return execFileAsync(cmd, [...prefix, ...args], {
    cwd: ROOT,
    env: process.env,
    timeout: opts.timeout ?? 120000,
    windowsHide: true,
    ...opts,
  })
}

function runWranglerWithInput(args, input) {
  const [cmd, prefix] = wranglerCommand()
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, [...prefix, ...args], {
      cwd: ROOT,
      env: process.env,
      timeout: 120000,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr })
      else reject(Object.assign(new Error(`wrangler 退出码 ${code}`), { stdout, stderr, code }))
    })
    child.stdin.end(input)
  })
}

async function main() {
  if (!fs.existsSync(DEV_VARS)) throw new Error('找不到 .dev.vars（新机器先 npm run setup 解密）')
  const cfgVars = readConfigVars()
  const rows = parseDevVars(fs.readFileSync(DEV_VARS, 'utf8'))
  if (!rows.length) throw new Error('.dev.vars 里没有解析到任何 KEY=VALUE')

  const selected = only ? rows.filter((r) => only.has(r.key)) : rows
  if (only && !selected.length) throw new Error('--only 没有匹配到任何键。可选：' + rows.map((r) => r.key).join(', '))

  const items = selected.map((r) => {
    const bucket = classify(r.key, cfgVars)
    const empty = r.value === ''
    let note = ''
    let action = ''
    if (empty) {
      action = '跳过'
      note = '空值'
    } else if (bucket === 'var') {
      action = '跳过'
      const cv = cfgVars[r.key]
      note = cv !== r.value ? '⚠ 与 wrangler.jsonc 不同，线上以配置文件为准' : '与 wrangler.jsonc 一致'
    } else if (bucket === 'local') {
      action = includeLocal ? '推送' : '跳过'
      note = includeLocal ? '本地参数，强制推送' : '本地专用（线上走 Hyperdrive 绑定）'
    } else if (bucket === 'other') {
      action = includeOther ? '推送' : '跳过'
      note = includeOther ? '未声明，强制当 secret 推' : '未声明；建议写进 wrangler.jsonc 的 vars'
    } else {
      action = '推送'
      note = '凭证'
    }
    return { key: r.key, value: r.value, bucket, action, note }
  })

  const w = Math.max(20, ...items.map((it) => it.key.length))
  console.log('键'.padEnd(w) + '  类型           处理   说明')
  for (const it of items) {
    const len = it.value ? String(it.value.length) + ' 字符' : '0'
    console.log(it.key.padEnd(w) + '  ' + BUCKET_LABEL[it.bucket].padEnd(14) + '  ' + it.action.padEnd(5) + '  ' + it.note + '（' + len + '）')
  }

  const targets = items.filter((it) => it.action === '推送')
  const skipped = items.length - targets.length
  console.log(`\n合计 ${items.length} 项：待推送 ${targets.length} 项，跳过 ${skipped} 项`)

  if (!targets.length) {
    console.log('没有需要推送的项。若确认要推未声明/本地键，加 --include-other / --include-local。')
    return
  }
  if (!doPush) {
    console.log('这是预览。确认无误后加 --push 真正上传（会立即部署一个新版本）。')
    return
  }

  // 登录态预检：失败只提示，不阻断（真正错误由上传阶段给出）
  try {
    const { stdout } = await runWrangler(['whoami'], { timeout: 30000 })
    const line = String(stdout).split(/\r?\n/).find((l) => /account|email|logged in/i.test(l))
    console.log('登录态：' + (line || '已登录').trim())
  } catch {
    console.log('[warn] 未能确认登录态，继续尝试上传')
  }

  const payload = {}
  for (const it of targets) payload[it.key] = it.value

  const tmp = path.join(os.tmpdir(), `devvars-secrets-${process.pid}.json`)
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 })
  try {
    console.log('上传中（wrangler secret bulk）…')
    await runWrangler(['secret', 'bulk', tmp])
    console.log(`[ok] 已推送 ${targets.length} 项 secret`)
  } catch (err) {
    const detail = String(err.stderr || err.message || err).trim()
    // 兜底：老版本 / 单键失败时逐个重试，便于定位
    if (/unknown|not found|unsupported/i.test(detail)) {
      console.log('[warn] bulk 不可用，改为逐个推送：' + detail.slice(0, 200))
      let ok = 0
      let failed = 0
      for (const it of targets) {
        try {
          await runWranglerWithInput(['secret', 'put', it.key], it.value + '\n')
          console.log(`[ok] ${it.key}`)
          ok++
        } catch (e2) {
          console.error(`[fail] ${it.key}: ${String(e2.stderr || e2.message || e2).trim().slice(0, 300)}`)
          failed++
        }
      }
      console.log(`完成：成功 ${ok} 项，失败 ${failed} 项`)
      if (failed) process.exitCode = 1
      return
    }
    console.error('[fail] 上传失败：' + detail.slice(0, 600))
    process.exitCode = 1
  } finally {
    try { fs.unlinkSync(tmp) } catch { /* 忽略 */ }
  }
}

main().catch((err) => {
  console.error('[push-vars] 失败:', String(err.message || err))
  process.exitCode = 1
})