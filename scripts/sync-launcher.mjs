/**
 * 本地 dev 启动时的钉钉同步调度器（非阻塞）
 *
 * - 距上次成功同步 THROTTLE_HOURS 小时内跳过
 * - 后台 spawn sync-dingtalk.mjs，失败只告警，不阻断启动
 * - 状态 / 锁 / 日志落在 .tmp/（已 gitignore，不入库）
 */
import { spawn } from 'node:child_process'
import { mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { PROJECT_ROOT } from './config-files.mjs'

const TMP_DIR = path.join(PROJECT_ROOT, '.tmp')
const STATE_FILE = path.join(TMP_DIR, 'sync-dingtalk.state.json')
const LOCK_FILE = path.join(TMP_DIR, 'sync-dingtalk.lock')
const LOG_FILE = path.join(TMP_DIR, 'sync-dingtalk.log')
const SYNC_SCRIPT = path.join(PROJECT_ROOT, 'scripts', 'sync-dingtalk.mjs')

export const THROTTLE_HOURS = 6
export const SYNC_DAYS = 1
const LOCK_MAX_AGE_MS = 10 * 60 * 1000

/** 是否应该触发同步：无成功记录、时间无效或已超过节流窗口 */
export function shouldSync(state, now = Date.now(), hours = THROTTLE_HOURS) {
  if (!state || !state.lastSuccessAt) return true
  const last = Date.parse(state.lastSuccessAt)
  if (!Number.isFinite(last)) return true
  return now - last >= hours * 3600 * 1000
}

/** 判断锁是否失效（可安全覆盖） */
export function isStaleLock(lock, now = Date.now()) {
  if (!lock || !Number.isInteger(lock.pid) || lock.pid <= 0) return true
  const startedAt = Date.parse(lock.startedAt)
  if (!Number.isFinite(startedAt) || now - startedAt > LOCK_MAX_AGE_MS) return true
  try {
    process.kill(lock.pid, 0)
    return false
  } catch (err) {
    // EPERM 表示进程存在但无权限探测，仍视为有效锁
    return err && err.code === 'EPERM' ? false : true
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function writeJson(file, value) {
  writeFileSync(file, JSON.stringify(value) + '\n')
}

function releaseLock() {
  try { unlinkSync(LOCK_FILE) } catch { /* 忽略 */ }
}

/** 启动后台同步，不等待结果；失败只告警 */
export function kick() {
  mkdirSync(TMP_DIR, { recursive: true })

  if (!shouldSync(readJson(STATE_FILE))) return

  const lock = readJson(LOCK_FILE)
  if (!isStaleLock(lock)) return
  writeJson(LOCK_FILE, { pid: process.pid, startedAt: new Date().toISOString() })

  const logFd = openSync(LOG_FILE, 'a')
  let child
  try {
    child = spawn(process.execPath, [SYNC_SCRIPT, '--days', String(SYNC_DAYS)], {
      cwd: PROJECT_ROOT,
      env: process.env,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    })
  } catch (err) {
    releaseLock()
    console.warn('[dev] 钉钉同步启动失败（不影响启动）：', String(err.message || err))
    return
  }

  child.unref()
  child.on('error', (err) => {
    releaseLock()
    console.warn('[dev] 钉钉同步启动失败（不影响启动）：', String(err.message || err))
  })
  child.on('exit', (code) => {
    releaseLock()
    if (code === 0) {
      writeJson(STATE_FILE, { lastSuccessAt: new Date().toISOString() })
    } else {
      console.warn(`[dev] 钉钉同步失败（不影响启动，exit=${code}），详见 .tmp/sync-dingtalk.log`)
    }
  })
}
