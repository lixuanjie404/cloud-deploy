/**
 * 配置同步检查：比对 .dev.vars 明文哈希与 .dev.vars.enc 中的 hash。
 *
 * 由 pre-commit hook 自动调用，无需解密口令：seal 时把明文 SHA256 写进
 * .dev.vars.enc 的 hash 字段，这里只比对哈希，避免「改了 .dev.vars 却忘记 seal」。
 *
 * 边界：新机器尚未 setup、或旧版加密文件没有 hash 字段时不阻塞提交。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLAIN = path.join(ROOT, '.dev.vars')
const SEALED = path.join(ROOT, '.dev.vars.enc')

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function main() {
  // 新机器还没 setup：跳过，不阻塞提交其他文件
  if (!existsSync(PLAIN)) {
    console.log('[vars:check] 未发现 .dev.vars（新机器尚未 setup），跳过')
    return
  }
  if (!existsSync(SEALED)) {
    console.log('[vars:check] 未发现 .dev.vars.enc，跳过')
    return
  }

  let p
  try {
    p = JSON.parse(readFileSync(SEALED, 'utf8'))
  } catch (err) {
    console.error('[vars:check] .dev.vars.enc 解析失败，请重新 seal:', String(err.message || err))
    process.exit(1)
  }

  // 旧版加密文件没有 hash 字段：给建议但不阻塞
  if (!p.hash) {
    console.warn('[vars:check] .dev.vars.enc 缺少 hash 字段（旧版加密文件），无法校验同步；建议执行一次 npm run vars:seal')
    return
  }

  const current = sha256(readFileSync(PLAIN))
  if (current === p.hash) {
    console.log('[vars:check] .dev.vars 与 .dev.vars.enc 同步')
    return
  }

  console.error('')
  console.error('[vars:check] 配置不同步：.dev.vars 与 .dev.vars.enc 内容不一致！')
  console.error('')
  console.error('  - 若你刚修改了本地配置：执行 npm run vars:seal 重新加密')
  console.error('  - 若你刚拉取了他人更新的 .dev.vars.enc：执行 npm run setup 重新解密')
  console.error('')
  process.exit(1)
}

main()
